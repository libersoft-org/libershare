mod manifest;
mod recovery;

use crate::{
	backend_ipc::{require_main, BackendBridge},
	lifecycle::{Action, Lifecycle},
};
use futures_util::future::{AbortHandle, Abortable};
use serde::Serialize;
use std::{
	path::{Path, PathBuf},
	sync::{mpsc, Mutex},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State, Url, WebviewWindow};
use tauri_plugin_updater::Update;
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

const DAY: Duration = Duration::from_secs(86_400);
const RETRY: Duration = Duration::from_secs(3600);
const MANUAL_LIMIT: Duration = Duration::from_secs(60);
const SAVE_TIMEOUT: Duration = Duration::from_secs(5);
const OPEN_WAIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Failure {
	Network,
	Invalid,
	Storage,
	Backend,
	Install,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
	mode: &'static str,
	state: &'static str,
	latest_version: Option<String>,
	checked_at: Option<u64>,
	offer_id: Option<String>,
	notes: Option<String>,
	received: usize,
	total: Option<u64>,
	revision: u64,
	recovery: Option<&'static str>,
	expected_version: Option<String>,
	error: Option<Failure>,
	/// The error comes from an installation and not from a check.
	install_failed: bool,
	/// What the installer said when it failed, in the language of the system.
	reason: Option<String>,
	/// The app will not start again after the running update.
	quitting: bool,
	/// The user has to start the app after refusing the installation.
	manual_start: bool,
	/// The app cannot replace itself where it is, but could from another folder.
	misplaced: bool,
}

struct Policy {
	target: Option<manifest::Target>,
	endpoint: Url,
	test_feed: bool,
}

impl Policy {
	fn read(app: &AppHandle) -> Option<Self> {
		let target = manifest::Target::detect(app);
		if env!("LISH_UPDATE_MODE") == "off" {
			return None;
		}
		let config = app.config().plugins.0.get("updater")?;
		let endpoint = Url::parse(config["endpoints"][0].as_str()?).ok()?;
		if endpoint.scheme() != "https" || config["requireSignedVersion"] != true {
			return None;
		}
		Some(Self { target, endpoint, test_feed: env!("LISH_UPDATE_MODE") == "test" })
	}

	fn asset_url(&self, version: &str, filename: &str) -> Result<Url, Failure> {
		if self.test_feed {
			self.endpoint.join(filename).map_err(|_| Failure::Invalid)
		} else {
			self.endpoint.join(&format!("../../download/v{version}/{filename}")).map_err(|_| Failure::Invalid)
		}
	}
}

/// What the last check left behind. Only a kept result lets the next automatic check wait a day.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum Outcome {
	#[default]
	Kept,
	Failed,
	Discarded,
}

#[derive(Clone)]
struct Offer {
	update: Update,
	filename: String,
	/// Wall clock time. The other clock stands still while a Linux or macOS computer sleeps.
	issued: u64,
}

#[derive(Default)]
struct Inner {
	status: Status,
	startup: Option<recovery::Startup>,
	/// The last preference from the window, none before the first one.
	enabled: Option<bool>,
	timer: Option<tauri::async_runtime::JoinHandle<()>>,
	check: Option<AbortHandle>,
	download: Option<AbortHandle>,
	attempt: Option<Instant>,
	outcome: Outcome,
	offer: Option<Offer>,
	/// The offer being downloaded, to be offered again when the user cancels.
	claimed: Option<Offer>,
	/// The record of a finished update could not be deleted yet.
	leftover: bool,
}

pub struct Updates {
	policy: Option<Policy>,
	dir: PathBuf,
	inner: Mutex<Inner>,
}

fn now_ms() -> u64 {
	SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

// A clock set back also counts, because then the real age is unknown.
fn day_passed(since: u64, now: u64) -> bool {
	now < since || now - since >= DAY.as_millis() as u64
}

impl Updates {
	pub fn new(app: &AppHandle, dir: PathBuf) -> Self {
		let policy = Policy::read(app);
		#[cfg(windows)]
		if policy.is_some() {
			let product = app.package_info().name.clone();
			std::thread::spawn(move || recovery::remove_installers(&std::env::temp_dir(), &product, SystemTime::now()));
		}
		let mut inner = Inner::default();
		inner.status.mode = match &policy {
			None => "off",
			Some(p) if p.target.is_some() => "install",
			Some(_) => "notify",
		};
		inner.status.manual_start = policy.as_ref().and_then(|p| p.target.as_ref())
			.is_some_and(manifest::Target::needs_manual_start);
		inner.status.misplaced = policy.is_some() && manifest::Target::misplaced(app);
		inner.status.state = "disabled";
		recovery::read(&dir, &mut inner.status);
		Self { policy, dir, inner: Mutex::new(inner) }
	}

	fn status(&self) -> Status {
		self.inner.lock().unwrap().status.clone()
	}

	fn publish(app: &AppHandle, inner: &mut Inner) -> Status {
		inner.status.revision += 1;
		let _ = app.emit_to("main", "app-update-status", &inner.status);
		inner.status.clone()
	}
}

impl Updates {
	/// Tell the user that the app stays closed once the running installation ends.
	pub fn closing(&self, app: &AppHandle) {
		let mut inner = self.inner.lock().unwrap();
		if !inner.status.quitting {
			inner.status.quitting = true;
			Self::publish(app, &mut inner);
		}
	}
}

impl Inner {
	fn checked(&mut self, candidate: manifest::Candidate, dir: &Path) {
		let stamp = now_ms();
		self.outcome = Outcome::Kept;
		self.status.state = "ok";
		self.status.checked_at = Some(stamp);
		self.status.notes = candidate.notes;
		self.offer = candidate.package.map(|(update, filename)| Offer { update, filename, issued: stamp });
		self.status.offer_id = self.offer.as_ref().map(|_| self.next_offer_id());
		let _ = recovery::save_cache(dir, &candidate.version, stamp);
		self.status.latest_version = Some(candidate.version);
	}

	fn next_offer_id(&self) -> String {
		format!("{}-{}-{}", std::process::id(), now_ms(), self.status.revision)
	}

	fn cancelled(&mut self) {
		self.offer = self.claimed.take();
		self.status.offer_id = self.offer.as_ref().map(|_| self.next_offer_id());
		self.status.state = "ok";
		self.status.received = 0;
		self.status.total = None;
	}

	// Work in progress or an unconfirmed update leaves no room for another check.
	fn occupied(&self, manual: bool) -> bool {
		self.check.is_some() || self.download.is_some()
			|| matches!(self.status.state, "stopping" | "installing")
			|| self.status.recovery == Some("pending")
			|| (self.status.recovery == Some("failed") && !(manual && self.status.error == Some(Failure::Install)))
	}

	fn discard(&mut self) {
		self.outcome = Outcome::Discarded;
		self.offer = None;
		self.claimed = None;
		self.status.offer_id = None;
	}

	// A reloaded window repeats its preference. Only a change may throw away what a manual check found.
	fn disable(&mut self) -> bool {
		if self.enabled.replace(false) == Some(false) {
			return false;
		}
		if let Some(timer) = self.timer.take() {
			timer.abort();
		}
		if let Some(check) = self.check.take() {
			check.abort();
		}
		if self.download.is_none() && !matches!(self.status.state, "stopping" | "installing") {
			if self.attempt.is_some() {
				self.discard();
			}
			self.status.state = "disabled";
		}
		true
	}

	fn leave_recovery(&mut self) {
		self.status.recovery = None;
		self.status.expected_version = None;
		self.status.error = None;
		self.status.reason = None;
	}

	fn checking_allowed(&self, manual: bool, now: Instant) -> bool {
		if self.occupied(manual) {
			return false;
		}
		if manual {
			// Without a result to show again, a refused check would look like a dead button.
			return self.outcome == Outcome::Discarded
				|| self.attempt.is_none_or(|t| now.duration_since(t) >= MANUAL_LIMIT);
		}
		if self.timer.is_none() || self.attempt.is_some_and(|t| now.duration_since(t) < RETRY) {
			return false;
		}
		self.outcome != Outcome::Kept || self.status.checked_at.is_none_or(|checked| day_passed(checked, now_ms()))
	}

	fn consume(&mut self, id: &str, now: u64) -> Result<Offer, String> {
		if self.check.is_some() || self.download.is_some() {
			return Err("UPDATE_BUSY".into());
		}
		if self.status.offer_id.as_deref() != Some(id) || self.status.mode != "install" {
			return Err("UPDATE_EXPIRED".into());
		}
		let offer = self.offer.take().ok_or("UPDATE_EXPIRED")?;
		if day_passed(offer.issued, now) {
			// The window asks for a new offer right away, which the limit of manual checks must not refuse.
			self.discard();
			return Err("UPDATE_EXPIRED".into());
		}
		self.claimed = Some(offer.clone());
		Ok(offer)
	}
}

#[tauri::command]
pub fn app_update_status(window: WebviewWindow, updates: State<'_, Updates>) -> Result<Status, String> {
	require_main(&window)?;
	Ok(updates.status())
}

#[tauri::command]
pub fn app_update_configure(app: AppHandle, window: WebviewWindow, enabled: bool) -> Result<Status, String> {
	require_main(&window)?;
	let updates = app.state::<Updates>();
	let mut inner = updates.inner.lock().unwrap();
	if updates.policy.is_none() {
		return Ok(inner.status.clone());
	}
	if !enabled {
		if !inner.disable() {
			return Ok(inner.status.clone());
		}
	} else if inner.timer.is_none() {
		inner.enabled = Some(true);
		if inner.status.state == "disabled" {
			inner.status.state = if inner.status.checked_at.is_some() { "ok" } else { "unknown" };
		}
		let handle = app.clone();
		inner.timer = Some(tauri::async_runtime::spawn(async move {
			loop {
				// In a task of its own, because stopping the timer in the middle would leave the check marked as running.
				let app = handle.clone();
				let _ = tauri::async_runtime::spawn(async move { check(&app, false).await }).await;
				tokio::time::sleep(MANUAL_LIMIT).await;
			}
		}));
	}
	Ok(Updates::publish(&app, &mut inner))
}

#[tauri::command]
pub async fn app_update_check(app: AppHandle, window: WebviewWindow) -> Result<Status, String> {
	require_main(&window)?;
	check(&app, true).await
}

async fn check(app: &AppHandle, manual: bool) -> Result<Status, String> {
	let updates = app.state::<Updates>();
	let policy = updates.policy.as_ref().ok_or("UPDATE_UNAVAILABLE")?;
	let (handle, reg) = AbortHandle::new_pair();
	{
		let mut inner = updates.inner.lock().unwrap();
		if !inner.checking_allowed(manual, Instant::now()) {
			// A manual check repeated within the limit keeps the last result, as on the server.
			if !manual || inner.check.is_some() || !inner.occupied(manual) {
				return Ok(inner.status.clone());
			}
			return Err("UPDATE_BUSY".into());
		}
		inner.attempt = Some(Instant::now());
		inner.check = Some(handle.clone());
		if inner.status.recovery == Some("failed") {
			inner.leave_recovery();
		}
		inner.offer = None;
		inner.status.state = "checking";
		inner.status.offer_id = None;
		inner.status.error = None;
		inner.status.install_failed = false;
		Updates::publish(app, &mut inner);
	}
	let result = Abortable::new(manifest::check(app, policy), reg).await;
	let mut inner = updates.inner.lock().unwrap();
	if handle.is_aborted() {
		return Ok(inner.status.clone());
	}
	inner.check = None;
	match result.map_err(|_| "UPDATE_CANCELLED")? {
		Ok(candidate) => inner.checked(candidate, &updates.dir),
		Err(error) => {
			inner.outcome = Outcome::Failed;
			inner.status.state = "error";
			inner.status.error = Some(error);
		}
	}
	Ok(Updates::publish(app, &mut inner))
}

#[tauri::command]
pub async fn app_update_open(window: WebviewWindow, updates: State<'_, Updates>) -> Result<(), String> {
	require_main(&window)?;
	let status = updates.status();
	let version = if status.recovery == Some("failed") {
		status.expected_version.or(status.latest_version)
	} else {
		status.latest_version
	}.ok_or("UPDATE_UNAVAILABLE")?;
	manifest::stable(&version).ok_or("UPDATE_UNAVAILABLE")?;
	let product: serde_json::Value = serde_json::from_str(include_str!("../../shared/src/product.json"))
		.map_err(|_| "UPDATE_UNAVAILABLE")?;
	let repo = product["github"].as_str().ok_or("UPDATE_UNAVAILABLE")?;
	let url = format!("{repo}/releases/tag/v{version}");
	// On Windows the opener is a PowerShell, which takes a while to say that no browser opens the page.
	tauri::async_runtime::spawn_blocking(move || open::that_detached_with_timeout(url, OPEN_WAIT)).await
		.ok().and_then(Result::ok).ok_or_else(|| "UPDATE_UNAVAILABLE".into())
}

#[tauri::command]
pub fn app_update_cancel(app: AppHandle, window: WebviewWindow, offer_id: String) -> Result<Status, String> {
	require_main(&window)?;
	let updates = app.state::<Updates>();
	let mut inner = updates.inner.lock().unwrap();
	if inner.status.offer_id.as_deref() != Some(&offer_id) {
		return Err("UPDATE_EXPIRED".into());
	}
	inner.download.take().ok_or("UPDATE_BUSY")?.abort();
	inner.cancelled();
	Ok(Updates::publish(&app, &mut inner))
}

async fn download(app: &AppHandle, offer: Offer, id: &str) -> Result<manifest::Verified, Failure> {
	let updates = app.state::<Updates>();
	let mut last = Instant::now();
	let data = manifest::bounded_get(
		&offer.update.download_url, manifest::PACKAGE_LIMIT, None,
		|received, total| {
			if last.elapsed() < Duration::from_millis(150) && Some(received as u64) != total {
				return;
			}
			last = Instant::now();
			let mut inner = updates.inner.lock().unwrap();
			if inner.status.offer_id.as_deref() == Some(id) {
				inner.status.received = received;
				inner.status.total = total;
				Updates::publish(app, &mut inner);
			}
		},
	).await?;
	{
		let mut inner = updates.inner.lock().unwrap();
		if inner.status.offer_id.as_deref() != Some(id) {
			return Err(Failure::Invalid);
		}
		inner.status.received = data.len();
		inner.status.state = "verifying";
		Updates::publish(app, &mut inner);
	}
	let exe = tauri::process::current_binary(&app.env()).map_err(|_| Failure::Storage)?;
	let dir = updates.dir.clone();
	let app = app.clone();
	tauri::async_runtime::spawn_blocking(move || {
		let size = data.len() as u64;
		let verified = manifest::verify(offer.update, &offer.filename, data)?;
		tempfile::NamedTempFile::new_in(dir).map_err(|_| Failure::Storage)?;
		let target = manifest::Target::detect(&app).ok_or(Failure::Storage)?;
		let cache = app.path().cache_dir().ok();
		#[cfg(target_os = "linux")]
		manifest::remove_partial_files(&exe);
		target.room(exe.parent().ok_or(Failure::Storage)?, &std::env::temp_dir(), cache.as_deref(), size)?;
		Ok(verified)
	}).await.map_err(|_| Failure::Invalid)?
}

#[tauri::command]
pub async fn app_update_install(app: AppHandle, window: WebviewWindow, offer_id: String) -> Result<Status, String> {
	require_main(&window)?;
	let updates = app.state::<Updates>();
	let bridge = app.try_state::<BackendBridge>().ok_or("UPDATE_UNAVAILABLE")?.inner().clone();
	let (abort, reg) = AbortHandle::new_pair();
	let offer = {
		let mut inner = updates.inner.lock().unwrap();
		if bridge.update_readiness() != Ok((true, true)) {
			return Err("UPDATE_UNAVAILABLE".into());
		}
		if updates.policy.as_ref().and_then(|p| p.target.as_ref()).is_none() {
			return Err("UPDATE_UNAVAILABLE".into());
		}
		let offer = match inner.consume(&offer_id, now_ms()) {
			Ok(offer) => offer,
			Err(error) => {
				// An expired offer is gone now, so the window must stop showing it.
				Updates::publish(&app, &mut inner);
				return Err(error);
			}
		};
		inner.download = Some(abort.clone());
		inner.status.state = "downloading";
		inner.status.received = 0;
		inner.status.total = None;
		Updates::publish(&app, &mut inner);
		offer
	};
	let result = Abortable::new(download(&app, offer, &offer_id), reg).await;
	let verified = {
		let mut inner = updates.inner.lock().unwrap();
		if abort.is_aborted() {
			return Ok(inner.status.clone());
		}
		inner.download = None;
		inner.discard();
		let result = result.map_err(|_| "UPDATE_CANCELLED")?;
		let prepared = result.and_then(|data| {
			recovery::prepare(&updates.dir, data.version(), || {
				// Only the backend has to run. The window may be reloading just now and shows the progress later.
				matches!(bridge.update_readiness(), Ok((true, _))) && app.state::<Lifecycle>().begin_update()
			})?;
			Ok(data)
		});
		let data = match prepared {
			Ok(data) => data,
			Err(error) => {
				inner.status.state = "error";
				inner.status.error = Some(error);
				inner.status.install_failed = true;
				return Ok(Updates::publish(&app, &mut inner));
			}
		};
		// The new record has replaced the old one and must stay.
		inner.leftover = false;
		inner.status.state = "stopping";
		Updates::publish(&app, &mut inner);
		data
	};
	let handle = app.clone();
	tauri::async_runtime::spawn_blocking(move || install(&handle, bridge, verified))
		.await.map_err(|_| "UPDATE_FAILED")?;
	Ok(updates.status())
}

fn install_verified(
	verified: manifest::Verified,
	lifecycle: &Lifecycle,
	shutdown: impl FnOnce() -> i32,
	ready: impl FnOnce(),
	handoff: impl FnOnce(manifest::Verified),
) -> Result<(), Failure> {
	if shutdown() != 0 {
		return Err(Failure::Backend);
	}
	ready();
	if lifecycle.handoff() {
		handoff(verified);
	}
	Ok(())
}

// The window-state plugin holds its lock while it asks the main thread about the window, and that
// thread needs the same lock when the window moves. On any other thread they can block each other.
fn save_window(app: &AppHandle) {
	let (done, saved) = mpsc::channel();
	let handle = app.clone();
	let queued = app.run_on_main_thread(move || {
		let _ = handle.save_window_state(StateFlags::all());
		let _ = done.send(());
	});
	if queued.is_ok() {
		let _ = saved.recv_timeout(SAVE_TIMEOUT);
	}
}

fn install(app: &AppHandle, bridge: BackendBridge, verified: manifest::Verified) {
	let updates = app.state::<Updates>();
	let lifecycle = app.state::<Lifecycle>();
	save_window(app);
	#[cfg(windows)]
	let env = app.env();
	let outcome = install_verified(
		verified, &lifecycle,
		|| bridge.finish_shutdown(),
		|| {
			let mut inner = updates.inner.lock().unwrap();
			inner.status.state = "installing";
			Updates::publish(app, &mut inner);
		},
		|package| {
			let version = package.version().to_owned();
			if let Err(reason) = package.install(!lifecycle.quits_after_update(), app) {
				// The next start tells the user. Without the reason it still knows that the update failed.
				let _ = recovery::explain(&updates.dir, &version, &reason);
			}
			// Windows may have cleaned up Tauri before returning a UAC error.
			#[cfg(windows)]
			if lifecycle.quits_after_update() {
				std::process::exit(0);
			} else {
				tauri::process::restart(&env);
			}
		},
	);
	// The next start tells the user when the update did not happen.
	if lifecycle.relaunch() {
		app.exit(i32::from(outcome.is_err()));
	}
}

#[tauri::command]
pub fn app_update_retry(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
	require_main(&window)?;
	if app.state::<Updates>().status().recovery != Some("failed") {
		return Err("UPDATE_UNAVAILABLE".into());
	}
	app.state::<Lifecycle>().request(&app, Action::Relaunch)
}

/// The user has seen the result of the last update. A failed one no longer holds back other checks and
/// a successful one is not announced again to a reloaded window.
#[tauri::command]
pub fn app_update_continue(app: AppHandle, window: WebviewWindow) -> Result<Status, String> {
	require_main(&window)?;
	let updates = app.state::<Updates>();
	let mut inner = updates.inner.lock().unwrap();
	if !matches!(inner.status.recovery, Some("failed" | "success")) {
		return Ok(inner.status.clone());
	}
	inner.leave_recovery();
	Ok(Updates::publish(&app, &mut inner))
}

#[tauri::command]
pub fn app_update_confirm(app: AppHandle, window: WebviewWindow, server_version: String) -> Result<Status, String> {
	require_main(&window)?;
	app.state::<Updates>().confirm(&app, &server_version)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn checked_inner(now: Instant) -> Inner {
		let mut inner = Inner::default();
		inner.timer = Some(tauri::async_runtime::spawn(async {}));
		inner.status.state = "ok";
		inner.status.checked_at = Some(now_ms());
		inner.attempt = Some(now);
		inner
	}

	#[test]
	fn only_a_kept_result_waits_a_day_for_the_next_automatic_check() {
		let now = Instant::now();
		let mut inner = checked_inner(now);
		assert!(!inner.checking_allowed(false, now + RETRY));
		for outcome in [Outcome::Failed, Outcome::Discarded] {
			inner.outcome = outcome;
			assert!(!inner.checking_allowed(false, now + RETRY - Duration::from_secs(1)));
			assert!(inner.checking_allowed(false, now + RETRY));
		}
	}

	#[test]
	fn a_manual_check_repeats_at_once_when_the_last_result_is_gone() {
		let now = Instant::now();
		let mut inner = checked_inner(now);
		assert!(!inner.checking_allowed(true, now));
		inner.outcome = Outcome::Failed;
		assert!(!inner.checking_allowed(true, now));
		assert!(inner.checking_allowed(true, now + MANUAL_LIMIT));
		inner.status.offer_id = Some("1".into());
		inner.discard();
		assert!(inner.status.offer_id.is_none());
		assert!(inner.checking_allowed(true, now));
	}

	#[test]
	fn a_repeated_preference_keeps_an_offer_found_by_a_manual_check() {
		let mut inner = checked_inner(Instant::now());
		inner.status.offer_id = Some("1".into());
		assert!(inner.disable());
		assert!(inner.status.offer_id.is_none() && inner.timer.is_none());
		assert_eq!(inner.status.state, "disabled");
		// The user checks by hand while automatic checks are off.
		inner.status.state = "ok";
		inner.status.offer_id = Some("2".into());
		assert!(!inner.disable());
		assert_eq!(inner.status.offer_id.as_deref(), Some("2"));
		assert_eq!(inner.status.state, "ok");
		inner.enabled = Some(true);
		assert!(inner.disable());
		assert!(inner.status.offer_id.is_none());
	}

	#[test]
	fn automatic_checks_go_on_after_the_user_leaves_a_failed_update_behind() {
		let now = Instant::now();
		let mut inner = checked_inner(now);
		inner.outcome = Outcome::Failed;
		inner.status.recovery = Some("failed");
		inner.status.expected_version = Some("1.10.0".into());
		inner.status.error = Some(Failure::Install);
		assert!(!inner.checking_allowed(false, now + RETRY));
		inner.leave_recovery();
		assert!(inner.checking_allowed(false, now + RETRY));
	}
}
