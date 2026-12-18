use base64::{engine::general_purpose::STANDARD, Engine};
use semver::Version;
use serde_json::Value;
use std::{path::Path, time::Duration};
use tauri::{utils::config::BundleType, AppHandle, Manager, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

use super::{Failure, Policy};

pub const METADATA_LIMIT: usize = 256 * 1024;
pub const PACKAGE_LIMIT: usize = 512 * 1024 * 1024;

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

	pub fn detect(app: &AppHandle) -> Option<Self> {
		let bundle = std::hint::black_box(tauri::utils::platform::bundle_type());
		let target = Self::new(std::env::consts::OS, std::env::consts::ARCH, bundle)?;
		if !matches!(env!("LISH_UPDATE_MODE"), "test" | "release")
			|| std::env::args_os().any(|a| a == "--no-self-update")
		{
			return None;
		}
		if matches!(target.kind, "app" | "appimage") {
			let path = tauri::process::current_binary(&app.env()).ok()?;
			if target.kind == "app" {
				let bundle = path.parent()?.parent()?.parent()?;
				if bundle.extension()? != "app" || bundle.starts_with("/Volumes")
					|| bundle.components().any(|part| part.as_os_str() == "AppTranslocation")
				{
					return None;
				}
			}
			if target.kind == "appimage" {
				#[cfg(target_os = "linux")]
				if app.env().appimage.is_none() {
					return None;
				}
				if path.metadata().ok()?.permissions().readonly()
					|| tempfile::NamedTempFile::new_in(path.parent()?).is_err()
				{
					return None;
				}
			}
		}
		Some(target)
	}

	fn filename(&self, product: &str, version: &str) -> String {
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
	let body = bounded_get(&policy.endpoint, METADATA_LIMIT, Duration::from_secs(15), |_, _| {}).await?;
	let doc: Value = serde_json::from_slice(&body).map_err(|_| Failure::Invalid)?;
	let version = validate(&doc)?;
	let notes = doc["notes"].as_str().map(|s| s.chars().take(4096).collect());
	let mut candidate = Candidate { version: version.to_string(), notes, package: None };
	if version <= app.package_info().version {
		return Ok(candidate);
	}
	let Some(target) = policy.target.as_ref() else { return Ok(candidate) };
	let Some(entry) = doc["platforms"].get(&target.key) else { return Ok(candidate) };
	let product = app.config().product_name.as_deref().ok_or(Failure::Invalid)?;
	let filename = target.filename(product, &candidate.version);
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

pub async fn bounded_get(
	url: &Url,
	limit: usize,
	timeout: Duration,
	mut progress: impl FnMut(usize, Option<u64>),
) -> Result<Vec<u8>, Failure> {
	if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
		return Err(Failure::Invalid);
	}
	if rustls::crypto::CryptoProvider::get_default().is_none() {
		// Use the updater plugin's provider when it has not built its client yet.
		#[allow(deprecated)]
		let _ = rustls::crypto::ring::default_provider().install_default();
		rustls::crypto::CryptoProvider::get_default().ok_or(Failure::Network)?;
	}
	let client = reqwest::Client::builder()
		.https_only(true)
		.redirect(reqwest::redirect::Policy::limited(5))
		.build()
		.map_err(|_| Failure::Network)?;
	let mut response = client.get(url.clone()).timeout(timeout).send().await.map_err(|_| Failure::Network)?;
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

pub fn verify(update: &Update, filename: &str, bytes: &[u8]) -> Result<(), Failure> {
	update.verify(bytes).map_err(|_| Failure::Invalid)?;
	let decoded = STANDARD.decode(&update.signature).map_err(|_| Failure::Invalid)?;
	let decoded = std::str::from_utf8(&decoded).map_err(|_| Failure::Invalid)?;
	let signature = minisign_verify::Signature::decode(decoded).map_err(|_| Failure::Invalid)?;
	let mut names = signature.trusted_comment().split('\t').filter_map(|s| s.strip_prefix("file:"));
	if names.next() != Some(filename) || names.next().is_some()
		|| update.download_url.path_segments().and_then(|mut s| s.next_back()) != Some(filename)
	{
		return Err(Failure::Invalid);
	}
	Ok(())
}

pub fn space(path: &Path, required: u64) -> Result<(), Failure> {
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
				assert!(target.filename("Demo", "1.10.0").ends_with(ext));
			}
		}
	}

	#[test]
	fn reject_extra_streamed_bytes_before_storing_them() {
		let mut bytes = vec![];
		append(&mut bytes, b"ab", 3).unwrap();
		append(&mut bytes, b"c", 3).unwrap();
		assert_eq!(append(&mut bytes, b"d", 3), Err(Failure::Invalid));
		assert_eq!(bytes, b"abc");
	}

	#[test]
	fn authenticated_filename_and_version_must_match() {
		// Inert bytes signed by a disposable Tauri CLI key. Only the public key is kept.
		let mut context = tauri::test::mock_context(tauri::test::noop_assets());
		context.config_mut().plugins.0.insert("updater".into(), json!({
			"pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEEwOUI0RENCNjgzN0Q5REEKUldUYTJUZG95MDJib1BkZ1dJVmxwUG54RHRhRUhkSmFTb3BTdHVRTXJzQkFMQkE0eTZHeVB2dkMK",
			"endpoints": ["https://example.invalid/latest.json"],
			"requireSignedVersion": true,
		}));
		let app = tauri::test::mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
		let updater = app.updater_builder().target("windows-x86_64-nsis").build().unwrap();
		let filename = "LiberShare_1.10.0_windows_x86_64_setup.exe";
		let mut doc = json!({
			"version":"1.10.0",
			"platforms":{"windows-x86_64-nsis":{
				"url": format!("https://example.invalid/{filename}"),
				"signature": "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUYTJUZG95MDJib09Tdy9pWi84V0hPWWZJb0NzME84T09rL3hEYnJsRkdvSHVnajlneHUxcTVOZTdOck9pZnU1MTVPRHMyaEFqdEFrbWo0TnY5d0hldmZkMnBhNUNiNlFVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3NTgxNDYwCWZpbGU6TGliZXJTaGFyZV8xLjEwLjBfd2luZG93c194ODZfNjRfc2V0dXAuZXhlCXZlcnNpb246MS4xMC4wClNEYyt4OE9ad2RWUmQwUmZ2WU93cFlHTlV5NW4yVFdvTFJrWHlIbk1MY3RCU0JvQUQ0VE9LTDJIa2lvVkZXUHB2Y2tGY0t3cjRqSXRmb0ZZNUw1UkR3PT0K"
			}}
		});
		let bytes = b"Inert signature test, no installer.";
		let update = updater.restore_update(doc.clone()).unwrap().unwrap();
		verify(&update, filename, bytes).unwrap();
		assert!(verify(&update, filename, b"modified").is_err());
		assert!(verify(&update, "other.msi", bytes).is_err());
		doc["version"] = json!("1.10.1");
		let inflated = updater.restore_update(doc).unwrap().unwrap();
		assert!(verify(&inflated, filename, bytes).is_err());
	}
}
