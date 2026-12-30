use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::Value;
use std::{path::Path, time::Duration};
use tauri::{utils::config::BundleType, AppHandle, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use super::{Failure, Policy};

pub const METADATA_LIMIT: usize = 256 * 1024;
pub const PACKAGE_LIMIT: usize = 512 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
pub struct Target {
	pub key: String,
	kind: &'static str,
}

impl Target {
	fn new(os: &str, arch: &str, bundle: Option<BundleType>) -> Option<Self> {
		if !matches!(arch, "x86_64" | "aarch64") {
			return None;
		}
		let (platform, kind) = match (os, bundle?) {
			("windows", BundleType::Msi) => ("windows", "msi"),
			("windows", BundleType::Nsis) => ("windows", "nsis"),
			("macos", BundleType::App) => ("darwin", "app"),
			("linux", BundleType::AppImage) => ("linux", "appimage"),
			("linux", BundleType::Deb) => ("linux", "deb"),
			("linux", BundleType::Rpm) => ("linux", "rpm"),
			_ => return None,
		};
		Some(Self { key: format!("{platform}-{arch}-{kind}"), kind })
	}

	fn allowed(mode: &str, managed: bool) -> bool {
		matches!(mode, "test" | "release") && !managed
	}

	pub fn detect(app: &AppHandle) -> Option<Self> {
		Self::packaged().filter(|target| target.in_place(app))
	}

	/// The app could update itself if the user started it from another folder.
	pub fn misplaced(app: &AppHandle) -> bool {
		Self::packaged().is_some_and(|target| !target.in_place(app))
	}

	fn packaged() -> Option<Self> {
		let bundle = std::hint::black_box(tauri::utils::platform::bundle_type());
		let target = Self::new(std::env::consts::OS, std::env::consts::ARCH, bundle)?;
		let managed = std::env::args_os().any(|a| a == "--no-self-update")
			|| (matches!(target.kind, "deb" | "rpm") && Self::read_only_system());
		Self::allowed(env!("LISH_UPDATE_MODE"), managed).then_some(target)
	}

	/// Image-based systems, for example with rpm-ostree, keep the installed apps read-only even for the
	/// administrator. An ordinary system refuses the user for a different reason.
	fn read_only_system() -> bool {
		std::env::current_exe().ok().as_deref().and_then(Path::parent).is_some_and(|dir| {
			tempfile::NamedTempFile::new_in(dir).is_err_and(|error| error.kind() == std::io::ErrorKind::ReadOnlyFilesystem)
		})
	}

	fn in_place(&self, app: &AppHandle) -> bool {
		if !matches!(self.kind, "app" | "appimage") {
			return true;
		}
		#[cfg(target_os = "linux")]
		if app.env().appimage.is_none() {
			return false;
		}
		let Ok(path) = tauri::process::current_binary(&app.env()) else {
			return false;
		};
		if self.kind == "app" {
			return path.ancestors().nth(3).is_some_and(|bundle| replaceable(bundle, Path::new("/Volumes")));
		}
		path.metadata().is_ok_and(|file| !file.permissions().readonly())
			&& path.parent().is_some_and(|dir| tempfile::NamedTempFile::new_in(dir).is_ok())
	}

	/// The app ends before Windows asks for permission to install an MSI, so nobody opens it after a refusal.
	pub fn needs_manual_start(&self) -> bool {
		self.kind == "msi"
	}

	/// Check free space only where the updater of this format writes: Windows installers go to the temporary
	/// folder, DEB and RPM packages to the first of two folders that takes them, the rest next to the app.
	pub fn room(&self, app: &Path, temp: &Path, cache: Option<&Path>, size: u64) -> Result<(), Failure> {
		// An unpacked app takes about three times the size of its package. DEB and RPM put it next to the
		// old one, and an NSIS installer unpacks it into the temporary folder first. Windows keeps the old
		// app and a copy of the MSI until the installation ends.
		let times = |n: u64| size.saturating_mul(n);
		space(app, times(match self.kind { "deb" | "rpm" => 5, "msi" => 4, "app" => 3, _ => 2 }))?;
		match self.kind {
			"nsis" | "msi" => {
				tempfile::NamedTempFile::new_in(temp).map_err(|_| Failure::Storage)?;
				space(temp, times(if self.kind == "nsis" { 5 } else { 2 }))
			}
			"deb" | "rpm" => {
				// The administrator's copy, see INSTALL_COPY.
				if cfg!(target_os = "linux") {
					space(Path::new("/var/tmp"), size)?;
				}
				[Some(temp), cache].into_iter().flatten()
					.any(|dir| tempfile::NamedTempFile::new_in(dir).is_ok() && space(dir, size).is_ok())
					.then_some(()).ok_or(Failure::Storage)
			}
			_ => Ok(()),
		}
	}

	fn filename(&self, version: &str) -> String {
		// Linux lowercases Tauri's productName, but AppImage keeps the release name.
		let product = env!("LISH_PRODUCT_NAME");
		let lower = product.to_lowercase();
		let arch = self.key.split('-').nth(1).expect("target includes architecture");
		match self.kind {
			"nsis" => format!("{product}_{version}_windows_{arch}_setup.exe"),
			"msi" => format!("{product}_{version}_windows_{arch}.msi"),
			"app" => format!("{product}_{version}_macos_universal.app.tar.gz"),
			"appimage" => format!("{product}_{version}_linux_{arch}.AppImage"),
			"deb" => {
				let deb = if arch == "x86_64" { "amd64" } else { "arm64" };
				format!("{lower}_{version}_{deb}.deb")
			}
			"rpm" => format!("{lower}-{version}-1.{arch}.rpm"),
			_ => unreachable!(),
		}
	}
}

// Disk images and other disks are both mounted under /Volumes. The updater unpacks the new app next
// to the old one there, which a disk image refuses.
fn replaceable(bundle: &Path, volumes: &Path) -> bool {
	bundle.extension().is_some_and(|ext| ext == "app")
		&& !bundle.components().any(|part| part.as_os_str() == "AppTranslocation")
		&& (!bundle.starts_with(volumes)
			|| bundle.parent().is_some_and(|dir| tempfile::NamedTempFile::new_in(dir).is_ok()))
}

pub fn stable(value: &str) -> Option<Version> {
	let version = Version::parse(value).ok()?;
	(version.pre.is_empty() && version.build.is_empty() && version.to_string() == value
		&& version > Version::new(0, 0, 0)
		&& version.major <= 255 && version.minor <= 255 && version.patch <= 65535)
		.then_some(version)
}

pub struct Candidate {
	pub version: String,
	pub notes: Option<String>,
	pub package: Option<(Update, String)>,
}

pub async fn check(app: &AppHandle, policy: &Policy) -> Result<Candidate, Failure> {
	let body = bounded_get(&policy.endpoint, METADATA_LIMIT, Some(Duration::from_secs(15)), |_, _| {}).await?;
	select(app, policy, &body)
}

fn select<R: tauri::Runtime>(app: &AppHandle<R>, policy: &Policy, body: &[u8]) -> Result<Candidate, Failure> {
	let doc: Value = serde_json::from_slice(body).map_err(|_| Failure::Invalid)?;
	let version = validate(&doc)?;
	let notes = doc["notes"].as_str().map(|s| s.chars().take(4096).collect());
	let mut candidate = Candidate { version: version.to_string(), notes, package: None };
	if version <= app.package_info().version {
		return Ok(candidate);
	}
	let Some(target) = policy.target.as_ref() else { return Ok(candidate) };
	let Some(entry) = doc["platforms"].get(&target.key) else { return Ok(candidate) };
	let filename = target.filename(&candidate.version);
	let expected = policy.asset_url(&candidate.version, &filename)?;
	if entry["url"].as_str() != Some(expected.as_str()) || entry["signature"].as_str().is_none_or(str::is_empty) {
		return Err(Failure::Invalid);
	}
	let updater = app.updater_builder().target(&target.key).build().map_err(|_| Failure::Invalid)?;
	let update = updater.restore_update(doc).map_err(|_| Failure::Invalid)?.ok_or(Failure::Invalid)?;
	if update.download_url != expected || update.version != candidate.version {
		return Err(Failure::Invalid);
	}
	candidate.package = Some((update, filename));
	Ok(candidate)
}

fn validate(doc: &Value) -> Result<Version, Failure> {
	if doc["platforms"].as_object().is_none_or(|entries| entries.is_empty())
		|| doc.get("url").is_some() || doc.get("signature").is_some()
	{
		return Err(Failure::Invalid);
	}
	doc["version"].as_str().and_then(stable).ok_or(Failure::Invalid)
}

fn client(idle: Duration) -> Result<reqwest::ClientBuilder, Failure> {
	if rustls::crypto::CryptoProvider::get_default().is_none() {
		// Use the updater plugin's provider when it has not built its client yet.
		#[allow(deprecated)]
		let _ = rustls::crypto::ring::default_provider().install_default();
		rustls::crypto::CryptoProvider::get_default().ok_or(Failure::Network)?;
	}
	Ok(reqwest::Client::builder().connect_timeout(CONNECT_TIMEOUT).read_timeout(idle))
}

/// Without a total timeout, the transfer may take as long as data keeps arriving.
pub async fn bounded_get(
	url: &Url,
	limit: usize,
	timeout: Option<Duration>,
	progress: impl FnMut(usize, Option<u64>),
) -> Result<Vec<u8>, Failure> {
	if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
		return Err(Failure::Invalid);
	}
	let client = client(IDLE_TIMEOUT)?
		.https_only(true)
		.redirect(reqwest::redirect::Policy::limited(5))
		.build()
		.map_err(|_| Failure::Network)?;
	let mut request = client.get(url.clone());
	if let Some(timeout) = timeout {
		request = request.timeout(timeout);
	}
	let response = request.send().await.map_err(|_| Failure::Network)?;
	read_body(response, limit, progress).await
}

async fn read_body(
	mut response: reqwest::Response,
	limit: usize,
	mut progress: impl FnMut(usize, Option<u64>),
) -> Result<Vec<u8>, Failure> {
	if response.status() != reqwest::StatusCode::OK {
		return Err(Failure::Network);
	}
	let total = response.content_length();
	if total.is_some_and(|n| n > limit as u64) {
		return Err(Failure::Invalid);
	}
	let mut data = Vec::new();
	while let Some(chunk) = response.chunk().await.map_err(|_| Failure::Network)? {
		append(&mut data, &chunk, limit)?;
		progress(data.len(), total);
	}
	Ok(data)
}

fn append(data: &mut Vec<u8>, chunk: &[u8], limit: usize) -> Result<(), Failure> {
	if chunk.len() > limit.saturating_sub(data.len()) {
		return Err(Failure::Invalid);
	}
	data.try_reserve(chunk.len()).map_err(|_| Failure::Storage)?;
	data.extend_from_slice(chunk);
	Ok(())
}

pub struct Verified {
	update: Update,
	#[cfg(target_os = "linux")]
	filename: String,
	bytes: Vec<u8>,
}

impl Verified {
	pub fn version(&self) -> &str {
		&self.update.version
	}

	/// On success, Windows ends the app in here and the installer starts the new version if `restart` is set.
	#[cfg(not(target_os = "linux"))]
	pub fn install(self, restart: bool, _app: &AppHandle) -> Result<(), String> {
		self.update.restart_after_install(restart).install(self.bytes).map_err(|error| error.to_string())
	}

	/// The cache folder takes a DEB or RPM package when the temporary one cannot.
	#[cfg(target_os = "linux")]
	pub fn install(self, _restart: bool, app: &AppHandle) -> Result<(), String> {
		if let Some(manager) = PackageManager::of(&self.filename) {
			let (temp, cache) = (std::env::temp_dir(), app.path().cache_dir().ok());
			return manager.install(&self.bytes, Path::new("pkexec"), [Some(temp.as_path()), cache.as_deref()].into_iter().flatten());
		}
		let current = tauri::process::current_binary(&app.env()).map_err(|error| error.to_string())?;
		replace_file(&current, &self.bytes).map_err(|error| error.to_string())
	}
}

/// End of the name of the file in which `replace_file` writes a new version, and the number of random
/// characters before it.
#[cfg(target_os = "linux")]
const PARTIAL: (&str, usize) = (".part", 12);

/// The folder in which `replace_file` writes the new version of `path`, and how the name of that file starts.
#[cfg(target_os = "linux")]
fn partial_file(path: &Path) -> Option<(&Path, std::ffi::OsString)> {
	let mut prefix = std::ffi::OsString::from(".");
	prefix.push(path.file_name()?);
	prefix.push(".update-");
	Some((path.parent()?, prefix))
}

#[cfg(target_os = "linux")]
fn new_partial_file(dir: &Path, prefix: &std::ffi::OsStr) -> std::io::Result<tempfile::NamedTempFile> {
	tempfile::Builder::new().prefix(prefix).rand_bytes(PARTIAL.1).suffix(PARTIAL.0).tempfile_in(dir)
}

/// Deletes what an app that was killed in `replace_file` left there. It can be as large as a package, so it
/// has to go before the free space is checked. Only a whole name counts, because the user can have a file of
/// their own there that merely starts the same.
#[cfg(target_os = "linux")]
pub fn remove_partial_files(path: &Path) {
	let Ok(path) = path.canonicalize() else { return };
	let Some((dir, prefix)) = partial_file(&path) else { return };
	for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
		let name = entry.file_name();
		let random = name.as_encoded_bytes().strip_prefix(prefix.as_encoded_bytes()).and_then(|rest| rest.strip_suffix(PARTIAL.0.as_bytes()));
		let ours = random.is_some_and(|random| random.len() == PARTIAL.1 && random.iter().all(u8::is_ascii_alphanumeric));
		if ours && entry.file_type().is_ok_and(|kind| kind.is_file()) {
			let _ = std::fs::remove_file(entry.path());
		}
	}
}

/// Replaces an AppImage in place of the updater plugin, which moves the old file away and writes the new one
/// over its path. An app that ends in the middle would leave nothing to start there.
#[cfg(target_os = "linux")]
fn replace_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
	use std::io::Write;
	let path = path.canonicalize()?;
	let (dir, prefix) = partial_file(&path).ok_or(std::io::ErrorKind::NotFound)?;
	let mut file = new_partial_file(dir, &prefix)?;
	file.write_all(bytes)?;
	file.as_file().set_permissions(path.metadata()?.permissions())?;
	file.as_file().sync_all()?;
	file.persist(&path)?;
	Ok(())
}

/// Any program of the user can replace the package while it waits for the password. The administrator
/// therefore copies it, compares the copy with the verified bytes and installs only that copy.
/// Arguments: package, its SHA-256, file name of the copy, command.
#[cfg(target_os = "linux")]
const INSTALL_COPY: &str = r#"set -eu
package=$1 sum=$2 name=$3
shift 3
dir=$(mktemp -d /var/tmp/update-XXXXXX)
trap 'rm -f "$dir/$name"; rmdir "$dir"' EXIT
trap 'exit 1' HUP INT TERM
cp "$package" "$dir/$name"
echo "$sum  $dir/$name" | sha256sum -c --quiet - >&2
"$@" "$dir/$name""#;

/// Installs DEB and RPM packages in place of the updater plugin. After a refused permission the plugin asks
/// for a password by itself and then runs sudo, and it does not pass on what went wrong.
#[cfg(target_os = "linux")]
struct PackageManager {
	command: &'static [&'static str],
	filename: &'static str,
}

#[cfg(target_os = "linux")]
impl PackageManager {
	fn of(filename: &str) -> Option<Self> {
		match Path::new(filename).extension()?.to_str()? {
			"deb" => Some(Self { command: &["/usr/bin/dpkg", "-i"], filename: "package.deb" }),
			// The package has no signature of its own, which rpm on newer systems refuses. The app has already
			// verified the update signature of these bytes, and rpm still checks the digests inside.
			"rpm" => Some(Self { command: &["/usr/bin/rpm", "-U", "--nosignature"], filename: "package.rpm" }),
			_ => None,
		}
	}

	fn install<'a>(&self, bytes: &[u8], pkexec: &Path, dirs: impl Iterator<Item = &'a Path>) -> Result<(), String> {
		let mut failure = "No folder for the package".to_owned();
		for dir in dirs {
			let stored = tempfile::Builder::new().prefix("update-").tempdir_in(dir).and_then(|folder| {
				let package = folder.path().join(self.filename);
				std::fs::write(&package, bytes)?;
				Ok((folder, package))
			});
			match stored {
				Ok((_folder, package)) => return self.run(pkexec, &package, bytes),
				Err(error) => failure = error.to_string(),
			}
		}
		Err(failure)
	}

	fn run(&self, pkexec: &Path, package: &Path, bytes: &[u8]) -> Result<(), String> {
		use sha2::Digest;
		use std::io::{Read, Seek};

		// Files instead of pipes: dpkg gives up in the middle when it cannot write after the app has ended,
		// and a program that a package leaves running would keep a pipe open for ever.
		let mut errors = package.parent().ok_or("No folder for the package".to_owned())
			.and_then(|dir| tempfile::tempfile_in(dir).map_err(|error| error.to_string()))?;
		let stderr = errors.try_clone().map_err(|error| error.to_string())?;
		let sum: String = sha2::Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect();
		// Without its own agent, pkexec cannot wait for a password in a terminal the user does not watch.
		let status = std::process::Command::new(pkexec).arg("--disable-internal-agent")
			.args(["/bin/sh", "-c", INSTALL_COPY, "sh"]).arg(package).args([&sum, self.filename]).args(self.command)
			.stdin(std::process::Stdio::null())
			.stdout(std::process::Stdio::null()).stderr(stderr).status().map_err(|error| format!("pkexec: {error}"))?;
		if status.success() {
			return Ok(());
		}
		let mut said = Vec::new();
		let _ = errors.rewind().and_then(|()| errors.read_to_end(&mut said));
		let said = String::from_utf8_lossy(&said).trim().to_owned();
		Err(if said.is_empty() { status.to_string() } else { said })
	}
}

pub fn verify(update: Update, filename: &str, bytes: Vec<u8>) -> Result<Verified, Failure> {
	update.verify(&bytes).map_err(|_| Failure::Invalid)?;
	let decoded = STANDARD.decode(&update.signature).map_err(|_| Failure::Invalid)?;
	let decoded = std::str::from_utf8(&decoded).map_err(|_| Failure::Invalid)?;
	let signature = minisign_verify::Signature::decode(decoded).map_err(|_| Failure::Invalid)?;
	let mut names = signature.trusted_comment().split('\t').filter_map(|s| s.strip_prefix("file:"));
	if names.next() != Some(filename) || names.next().is_some()
		|| update.download_url.path_segments().and_then(|mut s| s.next_back()) != Some(filename)
	{
		return Err(Failure::Invalid);
	}
	Ok(Verified {
		update,
		#[cfg(target_os = "linux")]
		filename: filename.to_owned(),
		bytes,
	})
}

fn space(path: &Path, required: u64) -> Result<(), Failure> {
	match fs2::available_space(path) {
		Ok(bytes) if bytes >= required => Ok(()),
		_ => Err(Failure::Storage),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn strict_static_release_and_target() {
		assert!(!Target::allowed("off", false));
		assert!(!Target::allowed("notify", false));
		assert!(!Target::allowed("release", true));
		assert!(!Target::allowed("test", true));
		assert!(Target::allowed("release", false));
		assert!(Target::allowed("test", false));
		for value in ["1.0", "01.2.3", "vv1.2.3", "1.2.3-rc.1", "1.0.0+build", "256.0.0", "0.0.0"] {
			assert!(stable(value).is_none());
		}
		assert!(stable("1.10.0") > stable("1.9.9"));
		assert!(validate(&json!({"version":"1.0.0","url":"https://example.invalid","signature":"x"})).is_err());
		assert!(validate(&json!({"version":"1.0.0","platforms":{}})).is_err());
		assert!(Target::new("linux", "x86_64", None).is_none());
		assert!(Target::new("windows", "x86_64", Some(BundleType::Deb)).is_none());
		for arch in ["x86_64", "aarch64"] {
			for (os, bundle, key, ext) in [
				("windows", BundleType::Nsis, "windows-ARCH-nsis", "_setup.exe"),
				("windows", BundleType::Msi, "windows-ARCH-msi", ".msi"),
				("linux", BundleType::Deb, "linux-ARCH-deb", ".deb"),
				("linux", BundleType::Rpm, "linux-ARCH-rpm", ".rpm"),
				("linux", BundleType::AppImage, "linux-ARCH-appimage", ".AppImage"),
				("macos", BundleType::App, "darwin-ARCH-app", "_universal.app.tar.gz"),
			] {
				let target = Target::new(os, arch, Some(bundle)).unwrap();
				assert_eq!(target.key, key.replace("ARCH", arch));
				assert!(target.filename("1.10.0").ends_with(ext));
				assert_eq!(target.needs_manual_start(), ext == ".msi");
			}
		}
	}

	#[test]
	fn a_mac_app_on_another_disk_can_be_replaced_but_not_on_a_disk_image() {
		let volumes = tempfile::tempdir().unwrap();
		let volumes = volumes.path();
		let disk = volumes.join("Data");
		std::fs::create_dir(&disk).unwrap();
		assert!(replaceable(&disk.join("Demo.app"), volumes));
		assert!(!replaceable(&volumes.join("Missing/Demo.app"), volumes));
		assert!(!replaceable(&disk.join("Demo"), volumes));
		assert!(replaceable(Path::new("/Applications/Demo.app"), volumes));
		assert!(!replaceable(Path::new("/private/var/AppTranslocation/x/Demo.app"), volumes));
	}

	#[test]
	fn bounded_download_checks_the_scheme_size_and_cancellation() {
		use futures_util::{future::{AbortHandle, Abortable}, stream, StreamExt};
		use tauri::http::Response;

		tauri::async_runtime::block_on(async {
			let url = Url::parse("http://example.invalid/latest.json").unwrap();
			assert_eq!(bounded_get(&url, 16, Some(Duration::from_secs(1)), |_, _| {}).await, Err(Failure::Invalid));

			let response = Response::new("abcd").into();
			assert_eq!(read_body(response, 3, |_, _| panic!("over limit")).await, Err(Failure::Invalid));

			let stream = stream::iter([Ok::<_, std::io::Error>("ab"), Ok("c"), Ok("d")]);
			let response = Response::new(reqwest::Body::wrap_stream(stream)).into();
			let mut sizes = vec![];
			let result = read_body(response, 3, |size, total| sizes.push((size, total))).await;
			assert_eq!(result, Err(Failure::Invalid));
			assert_eq!(sizes, vec![(2, None), (3, None)]);

			let stream = stream::iter([Ok::<_, std::io::Error>("ab")]).chain(stream::pending());
			let response = Response::new(reqwest::Body::wrap_stream(stream)).into();
			let (handle, reg) = AbortHandle::new_pair();
			let read = read_body(response, 3, |_, _| handle.abort());
			assert!(Abortable::new(read, reg).await.is_err());
		});
	}

	#[test]
	fn a_slow_download_finishes_and_a_stalled_one_is_given_up() {
		use std::io::{Read, Write};

		let idle = Duration::from_millis(1500);
		let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let url = format!("http://{}/package", listener.local_addr().unwrap());
		let server = std::thread::spawn(move || {
			for stall in [false, true] {
				let (mut peer, _) = listener.accept().unwrap();
				let _ = peer.read(&mut [0; 4096]).unwrap();
				peer.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\n").unwrap();
				for _ in 0..if stall { 1 } else { 6 } {
					std::thread::sleep(Duration::from_millis(400));
					peer.write_all(b"x").unwrap();
				}
				if stall {
					// Keep the connection open until the client leaves.
					let _ = peer.read(&mut [0; 1]);
				}
			}
		});
		tauri::async_runtime::block_on(async {
			let client = client(idle).unwrap().no_proxy().build().unwrap();
			let started = std::time::Instant::now();
			let response = client.get(&url).send().await.unwrap();
			assert_eq!(read_body(response, 6, |_, _| {}).await, Ok(b"xxxxxx".to_vec()));
			assert!(started.elapsed() > idle);
			let response = client.get(&url).send().await.unwrap();
			assert_eq!(read_body(response, 6, |_, _| {}).await, Err(Failure::Network));
		});
		server.join().unwrap();
	}

	// The manual build supplies two signed feeds. Exercise the real plugin without
	// installing a package on the machine that verifies the release.
	#[test]
	#[ignore = "requires artifacts from both test builds"]
	fn signed_release_pair() {
		use crate::updates::{Inner, Status, recovery};
		let feed = Url::parse(&std::env::var("TEST_FEED").unwrap()).unwrap();
		let public_key = std::env::var("UPDATER_PUBLIC_KEY").unwrap();
		let read = |key: &str| {
			let dir = std::path::PathBuf::from(std::env::var(format!("FILES_{key}")).unwrap());
			let tag = std::env::var(format!("TAG_{key}")).unwrap();
			let body = std::fs::read(dir.join("latest.json")).unwrap();
			assert!(body.len() <= METADATA_LIMIT);
			let doc = serde_json::from_slice::<Value>(&body).unwrap();
			let version = validate(&doc).unwrap();
			assert_eq!(format!("v{version}"), tag);
			assert_eq!(doc["platforms"].as_object().unwrap().len(), 12);
			(dir, body, version)
		};
		let (_, a, old) = read("A");
		let (dir, b, new) = read("B");
		assert!(old < new);
		let mut context = tauri::test::mock_context(tauri::test::noop_assets());
		context.package_info_mut().version = old;
		context.config_mut().plugins.0.insert("updater".into(), json!({
			"pubkey": public_key.trim(),
			"endpoints": [feed.as_str()],
			"requireSignedVersion": true,
		}));
		let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
		let mut policy = Policy { target: None, endpoint: feed.clone(), test_feed: true };
		let tmp = tempfile::tempdir().unwrap();
		let mut inner = Inner::default();
		inner.status.mode = "notify";
		inner.checked(select(app.handle(), &policy, &b).unwrap(), tmp.path());
		assert_eq!(inner.status.latest_version, Some(new.to_string()));
		assert!(inner.status.offer_id.is_none());
		inner.status.mode = "install";
		for arch in ["x86_64", "aarch64"] {
			for (os, bundle) in [
				("windows", BundleType::Nsis), ("windows", BundleType::Msi),
				("linux", BundleType::Deb), ("linux", BundleType::Rpm),
				("linux", BundleType::AppImage), ("macos", BundleType::App),
			] {
				let target = Target::new(os, arch, Some(bundle)).unwrap();
				let name = target.filename(&new.to_string());
				policy.target = Some(target.clone());
				inner.checked(select(app.handle(), &policy, &a).unwrap(), tmp.path());
				assert!(inner.status.offer_id.is_none());
				inner.checked(select(app.handle(), &policy, &b).unwrap(), tmp.path());
				assert_eq!(inner.status.state, "ok");
				assert_eq!(inner.status.latest_version, Some(new.to_string()));
				let id = inner.status.offer_id.clone().expect("new release must be installable");
				let offer = inner.consume(&id, crate::updates::now_ms()).unwrap();
				assert!(inner.consume(&id, crate::updates::now_ms()).is_err());
				assert_eq!(offer.filename, name);
				assert_eq!(offer.update.download_url, feed.join(&name).unwrap());
				let bytes = std::fs::read(dir.join(&name)).unwrap();
				assert!(bytes.len() <= PACKAGE_LIMIT);
				let verified = verify(offer.update, &offer.filename, bytes).unwrap();
				assert_eq!(verified.version(), new.to_string());
				println!("Verified {} from {}", target.key, name);
			}
		}
		let mut restored = Status { mode: "install", ..Status::default() };
		recovery::read(tmp.path(), &mut restored);
		assert_eq!(restored.latest_version, Some(new.to_string()));
		assert!(restored.offer_id.is_none());
	}

	const FILENAME: &str = "LiberShare_1.10.0_windows_x86_64_setup.exe";
	const BYTES: &[u8] = b"Inert signature test, no installer.";

	// The signature covers inert bytes and was created with a disposable key.
	fn signed_fixture() -> (tauri::App<tauri::test::MockRuntime>, Policy, Value) {
		let endpoint = Url::parse("https://example.org/project/releases/latest/download/latest.json").unwrap();
		let policy = Policy {
			target: Target::new("windows", "x86_64", Some(BundleType::Nsis)),
			endpoint,
			test_feed: false,
		};
		let mut context = tauri::test::mock_context(tauri::test::noop_assets());
		context.package_info_mut().version = Version::new(0, 0, 2);
		context.config_mut().product_name = Some("libershare".into());
		context.config_mut().plugins.0.insert("updater".into(), json!({
			"pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEEwOUI0RENCNjgzN0Q5REEKUldUYTJUZG95MDJib1BkZ1dJVmxwUG54RHRhRUhkSmFTb3BTdHVRTXJzQkFMQkE0eTZHeVB2dkMK",
			"endpoints": [policy.endpoint.as_str()],
			"requireSignedVersion": true,
		}));
		let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
		let doc = json!({
			"version": "1.10.0",
			"platforms": {"windows-x86_64-nsis": {
				"url": format!("https://example.org/project/releases/download/v1.10.0/{FILENAME}"),
				"signature": "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUYTJUZG95MDJib09Tdy9pWi84V0hPWWZJb0NzME84T09rL3hEYnJsRkdvSHVnajlneHUxcTVOZTdOck9pZnU1MTVPRHMyaEFqdEFrbWo0TnY5d0hldmZkMnBhNUNiNlFVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3NTgxNDYwCWZpbGU6TGliZXJTaGFyZV8xLjEwLjBfd2luZG93c194ODZfNjRfc2V0dXAuZXhlCXZlcnNpb246MS4xMC4wClNEYyt4OE9ad2RWUmQwUmZ2WU93cFlHTlV5NW4yVFdvTFJrWHlIbk1MY3RCU0JvQUQ0VE9LTDJIa2lvVkZXUHB2Y2tGY0t3cjRqSXRmb0ZZNUw1UkR3PT0K",
			}}
		});
		(app, policy, doc)
	}

	fn signed_offer(version: &str) -> Update {
		let (app, policy, mut doc) = signed_fixture();
		doc["version"] = json!(version);
		let updater = app.updater_builder().target(&policy.target.unwrap().key).build().unwrap();
		updater.restore_update(doc).unwrap().unwrap()
	}

	#[test]
	fn linux_product_name_does_not_change_the_appimage_url() {
		let (app, mut policy, mut doc) = signed_fixture();
		policy.target = Target::new("linux", "x86_64", Some(BundleType::AppImage));
		let name = "LiberShare_1.10.0_linux_x86_64.AppImage";
		let mut entry = doc["platforms"]["windows-x86_64-nsis"].take();
		entry["url"] = json!(format!("https://example.org/project/releases/download/v1.10.0/{name}"));
		doc["platforms"] = json!({ "linux-x86_64-appimage": entry });
		let found = select(app.handle(), &policy, &serde_json::to_vec(&doc).unwrap()).unwrap();
		assert_eq!(found.package.unwrap().1, name);
	}

	#[test]
	fn stable_feed_only_offers_the_matching_versioned_asset() {
		use crate::updates::Inner;

		let (app, policy, mut doc) = signed_fixture();
		let read = |doc: &Value| select(app.handle(), &policy, &serde_json::to_vec(doc).unwrap());
		let mut inner = Inner::default();
		inner.status.mode = "install";
		let dir = tempfile::tempdir().unwrap();
		inner.checked(read(&doc).unwrap(), dir.path());
		let status = serde_json::to_value(&inner.status).unwrap();
		assert_eq!(status["latestVersion"], "1.10.0");
		let id = status["offerId"].as_str().unwrap();
		let offer = inner.consume(id, crate::updates::now_ms()).unwrap();
		verify(offer.update, &offer.filename, BYTES.to_vec()).unwrap();
		doc["platforms"]["windows-x86_64-nsis"]["url"] = json!(format!("https://example.org/{FILENAME}"));
		assert!(matches!(read(&doc), Err(Failure::Invalid)));
		for version in ["0.0.2", "0.0.1"] {
			doc["version"] = json!(version);
			inner.checked(read(&doc).unwrap(), dir.path());
			assert!(inner.status.offer_id.is_none());
		}
	}

	#[test]
	fn authenticated_filename_and_version_must_match() {
		let update = signed_offer("1.10.0");
		verify(update.clone(), FILENAME, BYTES.to_vec()).unwrap();
		assert!(verify(update.clone(), FILENAME, b"modified".to_vec()).is_err());
		assert!(verify(update, "other.msi", BYTES.to_vec()).is_err());
		let inflated = signed_offer("1.10.1");
		assert!(verify(inflated, FILENAME, BYTES.to_vec()).is_err());
	}

	#[test]
	fn only_the_latest_unexpired_offer_may_be_claimed_once() {
		use crate::updates::{Inner, Offer, Outcome, DAY};
		use std::time::Instant;

		let mut inner = Inner::default();
		inner.status.offer_id = Some("new".into());
		inner.status.mode = "notify";
		let issued = crate::updates::now_ms();
		let day = DAY.as_millis() as u64;
		inner.offer = Some(Offer { update: signed_offer("1.10.0"), filename: FILENAME.into(), issued });
		assert!(inner.consume("new", issued).is_err());
		inner.status.mode = "install";
		assert!(inner.consume("replaced", issued).is_err());
		let used = inner.consume("new", issued).unwrap();
		assert!(inner.consume("new", issued).is_err());
		// The time a computer spent asleep counts. With the clock set back the age is unknown.
		for now in [issued + day, issued - 1] {
			inner.offer = Some(used.clone());
			inner.status.offer_id = Some("new".into());
			inner.outcome = Outcome::Kept;
			inner.attempt = Some(Instant::now());
			assert_eq!(inner.consume("new", now).err().as_deref(), Some("UPDATE_EXPIRED"));
			assert!(inner.status.offer_id.is_none());
			assert!(inner.checking_allowed(true, Instant::now()), "a fresh offer may be fetched at once");
		}
		inner.offer = Some(used);
		inner.status.offer_id = Some("new".into());
		assert!(inner.consume("new", issued + day - 1).is_ok());
	}

	#[test]
	fn a_cancelled_download_returns_the_offer_under_a_new_id() {
		use crate::updates::{Inner, Offer};

		let issued = crate::updates::now_ms();
		let mut inner = Inner::default();
		inner.status.mode = "install";
		inner.status.offer_id = Some("old".into());
		inner.offer = Some(Offer { update: signed_offer("1.10.0"), filename: FILENAME.into(), issued });
		inner.consume("old", issued).unwrap();
		inner.cancelled();
		assert_eq!(inner.status.state, "ok");
		let id = inner.status.offer_id.clone().unwrap();
		// The abandoned download may still report progress under the old ID.
		assert_ne!(id, "old");
		assert!(inner.consume("old", issued).is_err());
		let offer = inner.consume(&id, issued).unwrap();
		verify(offer.update, &offer.filename, BYTES.to_vec()).unwrap();
	}

	#[test]
	fn a_repeated_manual_check_is_limited_without_being_refused() {
		use crate::updates::Inner;
		use std::time::Instant;

		let mut inner = Inner::default();
		assert!(inner.checking_allowed(true, Instant::now()));
		inner.attempt = Some(Instant::now());
		assert!(!inner.checking_allowed(true, Instant::now()) && !inner.occupied(true));
		inner.status.recovery = Some("pending");
		assert!(inner.occupied(true));
		inner.status.recovery = Some("failed");
		inner.status.error = Some(Failure::Backend);
		assert!(inner.occupied(true));
		inner.status.error = Some(Failure::Install);
		assert!(!inner.occupied(true) && inner.occupied(false));
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_linux_package_is_installed_once_and_a_refusal_ends_it() {
		use std::os::unix::fs::PermissionsExt;

		let tmp = tempfile::tempdir().unwrap();
		let pkexec = tmp.path().join("pkexec");
		let log = tmp.path().join("log");
		let digest = "277089d91c0bdf4f2e6862ba7e4a07605119431f5d13f726dd352b06f1b206a9";
		assert!(PackageManager::of("LiberShare_1.10.0_linux_x86_64.AppImage").is_none());
		for (name, command) in [("libershare_1.10.0_amd64.deb", "/usr/bin/dpkg -i"), ("libershare-1.10.0-1.x86_64.rpm", "/usr/bin/rpm -U --nosignature")] {
			let manager = PackageManager::of(name).unwrap();
			for (end, expected) in [
				("exit 0", Ok(())),
				("echo progress; echo 'Request dismissed' >&2; exit 126", Err("Request dismissed".to_owned())),
				("exit 1", Err("exit status: 1".to_owned())),
				// A service started by the package keeps the output open.
				("sleep 20 & exit 0", Ok(())),
			] {
				let script = format!("#!/bin/sh\necho \"$1 $2 $3 $(cat \"$6\")\" >>'{}'\nshift 6\necho \"$*\" >>'{}'\n{end}\n", log.display(), log.display());
				std::fs::write(&pkexec, script).unwrap();
				std::fs::set_permissions(&pkexec, std::fs::Permissions::from_mode(0o755)).unwrap();
				// The first folder cannot take the package.
				let missing = tmp.path().join("missing");
				let started = std::time::Instant::now();
				let result = manager.install(b"bytes", &pkexec, [missing.as_path(), tmp.path()].into_iter());
				assert!(started.elapsed().as_secs() < 15, "only the installer itself is waited for");
				assert_eq!(result, expected);
				let calls = std::fs::read_to_string(&log).unwrap();
				assert_eq!(calls, format!("--disable-internal-agent /bin/sh -c bytes\n{digest} {} {command}\n", manager.filename));
				std::fs::remove_file(&log).unwrap();
			}
			assert!(manager.install(b"bytes", &tmp.path().join("none"), [tmp.path()].into_iter()).unwrap_err().starts_with("pkexec: "));
			assert!(manager.install(b"bytes", &pkexec, [tmp.path().join("missing").as_path()].into_iter()).is_err());
		}
		assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 1, "no package stays behind");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn an_appimage_is_swapped_whole_or_not_at_all() {
		use std::os::unix::fs::PermissionsExt;

		let tmp = tempfile::tempdir().unwrap();
		let app = tmp.path().join("app.AppImage");
		std::fs::write(&app, "old").unwrap();
		std::fs::set_permissions(&app, std::fs::Permissions::from_mode(0o750)).unwrap();
		// Still the file that the running app was started from, so a write into it would show here.
		let running = tmp.path().join("running");
		std::fs::hard_link(&app, &running).unwrap();
		let link = tmp.path().join("link");
		std::os::unix::fs::symlink(&app, &link).unwrap();
		// Named by the same call as in `replace_file`, the way a killed app leaves it.
		let (dir, prefix) = partial_file(&app).unwrap();
		let killed = new_partial_file(dir, &prefix).unwrap().into_temp_path().keep().unwrap();
		let kept = [
			".other.AppImage.update-abcdefghijkl.part",
			".app.AppImage.update-notes.txt",
			".app.AppImage.update-my-own-notes.part",
			".app.AppImage.update-abcdefghijkl",
			".app.AppImage.update-abcdefghijkl.part.txt",
		];
		for name in kept {
			std::fs::write(tmp.path().join(name), "mine").unwrap();
		}
		let linked = tmp.path().join(".app.AppImage.update-abcdefghijkl.part");
		std::os::unix::fs::symlink(&app, &linked).unwrap();

		remove_partial_files(&link);
		assert!(!killed.exists());
		assert!(kept.iter().all(|name| tmp.path().join(name).exists()));
		assert!(linked.is_symlink());

		replace_file(&link, b"new").unwrap();
		assert_eq!(std::fs::read(&app).unwrap(), b"new");
		assert_eq!(app.metadata().unwrap().permissions().mode() & 0o777, 0o750);
		assert_eq!(std::fs::read(&running).unwrap(), b"old");
		assert!(link.is_symlink());

		// The new file is complete, but it cannot take the place of the old one.
		let folder = tmp.path().join("folder");
		std::fs::create_dir(&folder).unwrap();
		std::fs::write(folder.join("kept"), "").unwrap();
		assert!(replace_file(&folder, b"new").is_err());
		assert!(folder.join("kept").exists());
		assert!(replace_file(&tmp.path().join("missing"), b"new").is_err());
		assert_eq!(std::fs::read_dir(tmp.path()).unwrap().count(), 10, "only the files of others are left");
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_package_replaced_during_the_password_prompt_is_not_installed() {
		use std::os::unix::fs::PermissionsExt;

		let tmp = tempfile::tempdir().unwrap();
		let pkexec = tmp.path().join("pkexec");
		let log = tmp.path().join("log");
		// Stands in for the package manager: records what it got and where the file was.
		let tool = tmp.path().join("tool");
		std::fs::write(&tool, format!("cat \"$1\" >'{0}'; echo \" $1\" >>'{0}'; exit 3\n", log.display())).unwrap();
		let command: &'static [&'static str] = vec!["/bin/sh", &*tool.to_str().unwrap().to_owned().leak()].leak();
		let manager = PackageManager { command, filename: "package.deb" };
		for (swap, installed) in [("", true), ("echo other >\"$6\"", false)] {
			std::fs::write(&pkexec, format!("#!/bin/sh\n{swap}\nshift\nexec \"$@\"\n")).unwrap();
			std::fs::set_permissions(&pkexec, std::fs::Permissions::from_mode(0o755)).unwrap();
			let error = manager.install(b"bytes", &pkexec, [tmp.path()].into_iter()).unwrap_err();
			if installed {
				assert_eq!(error, "exit status: 3", "the result of the package manager is passed on");
				let got = std::fs::read_to_string(&log).unwrap();
				let copy = got.trim().strip_prefix("bytes ").unwrap();
				assert!(copy.starts_with("/var/tmp/update-") && copy.ends_with("/package.deb"), "{copy}");
				assert!(!Path::new(copy).parent().unwrap().exists(), "no copy stays behind");
				std::fs::remove_file(&log).unwrap();
			} else {
				assert!(error.contains("FAILED"), "{error}");
				assert!(!log.exists());
			}
		}
	}

	#[test]
	fn space_is_needed_only_where_the_format_writes() {
		let tmp = tempfile::tempdir().unwrap();
		let app = tmp.path();
		let missing = app.join("missing");
		let room = |kind, temp, cache, size| Target { key: String::new(), kind }.room(app, temp, cache, size);
		for kind in ["nsis", "msi", "app", "appimage", "deb", "rpm"] {
			assert_eq!(room(kind, app, None, 1), Ok(()));
			for size in [u64::MAX / 4, u64::MAX] {
				assert_eq!(room(kind, app, Some(app), size), Err(Failure::Storage));
			}
			// The temporary folder is full or cannot be written.
			let elsewhere = matches!(kind, "app" | "appimage");
			assert_eq!(room(kind, &missing, None, 1).is_ok(), elsewhere, "{kind}");
			let fallback = elsewhere || matches!(kind, "deb" | "rpm");
			assert_eq!(room(kind, &missing, Some(app), 1).is_ok(), fallback, "{kind}");
		}
		// Room for the package and a copy of it is not enough where the format unpacks the app.
		let size = fs2::available_space(app).unwrap() * 2 / 5;
		for (kind, enough) in [("nsis", false), ("deb", false), ("rpm", false), ("app", false), ("msi", false), ("appimage", true)] {
			assert_eq!(room(kind, app, None, size).is_ok(), enough, "{kind}");
		}
	}

	#[test]
	fn only_clean_shutdown_of_a_verified_package_reaches_the_installer() {
		use crate::updates::{install_verified, Lifecycle};

		let update = signed_offer("1.10.0");
		for (bytes, code, exit_before, expected_stops, expected_installs, expected_error) in [
			(b"modified".as_slice(), 0, false, 0, 0, Some(Failure::Invalid)),
			(BYTES, 1, false, 1, 0, Some(Failure::Backend)),
			(BYTES, 0, true, 1, 0, None),
			(BYTES, 0, false, 1, 1, None),
		] {
			let lifecycle = Lifecycle::default();
			let mut stops = 0;
			let mut installs = 0;
			let result = verify(update.clone(), FILENAME, bytes.to_vec()).and_then(|package| {
				assert!(lifecycle.begin_update());
				install_verified(
					package, &lifecycle,
					|| { stops += 1; code },
					|| { if exit_before { assert!(!lifecycle.finish()); } },
					|received| {
						installs += 1;
						assert_eq!(received.bytes, BYTES);
						assert!(!lifecycle.finish());
					},
				)
			});
			assert_eq!(result.err(), expected_error);
			assert_eq!((stops, installs), (expected_stops, expected_installs));
		}
	}
}
