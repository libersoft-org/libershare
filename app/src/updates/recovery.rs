use super::{manifest, now_ms, BackendBridge, Failure, Inner, Status, Updates};
use serde_json::{json, Value};
use std::{
	fs, io::{self, Read}, path::Path,
	time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const ATTEMPT: &str = ".update-attempt.json";
const CACHE: &str = ".update-cache.json";
const RECORD_LIMIT: u64 = 4096;
/// Even fully escaped, this many characters fit in the record.
const REASON_LIMIT: usize = 500;
const READY_TIMEOUT: Duration = Duration::from_secs(20);
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const FORGET_RETRY: Duration = Duration::from_secs(10);

fn load(path: &Path) -> Option<Value> {
	let mut bytes = Vec::new();
	fs::File::open(path).ok()?.take(RECORD_LIMIT + 1).read_to_end(&mut bytes).ok()?;
	if bytes.len() as u64 > RECORD_LIMIT {
		return None;
	}
	serde_json::from_slice(&bytes).ok()
}

fn write(dir: &Path, file: &str, data: Value) -> io::Result<()> {
	let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
	serde_json::to_writer(&mut tmp, &data)?;
	tmp.as_file().sync_all()?;
	tmp.persist(dir.join(file))?;
	Ok(())
}

fn record(dir: &Path, version: &str) -> io::Result<()> {
	write(dir, ATTEMPT, json!({"expectedVersion": version}))
}

/// Keep why the installer failed for the start that reports it.
pub fn explain(dir: &Path, version: &str, reason: &str) -> io::Result<()> {
	let reason: String = reason.chars().take(REASON_LIMIT).collect();
	write(dir, ATTEMPT, json!({"expectedVersion": version, "reason": reason}))
}

// The attempt is on disk before anything stops. Whatever ends it afterwards, the next start
// finds the old version still running and reports that the update did not happen.
pub fn prepare(dir: &Path, version: &str, begin: impl FnOnce() -> bool) -> Result<(), Failure> {
	record(dir, version).map_err(|_| Failure::Storage)?;
	if !begin() {
		let _ = fs::remove_file(dir.join(ATTEMPT));
		return Err(Failure::Backend);
	}
	Ok(())
}

/// Delete the installers of earlier updates. The updater starts one from its own temporary folder and ends
/// the app, so nobody else does. A recent one may still be running or wait for a permission.
#[cfg(any(windows, test))]
pub fn remove_installers(temp: &Path, product: &str, now: std::time::SystemTime) {
	let prefix = format!("{product}-");
	for entry in fs::read_dir(temp).into_iter().flatten().flatten() {
		let name = entry.file_name();
		let ours = name.to_str().and_then(|name| name.strip_prefix(&prefix)?.split_once("-updater-"))
			.is_some_and(|(version, _)| manifest::stable(version).is_some());
		let old = || entry.metadata().and_then(|data| data.modified())
			.is_ok_and(|changed| now.duration_since(changed).is_ok_and(|age| age >= super::DAY));
		if ours && entry.file_type().is_ok_and(|kind| kind.is_dir()) && old() {
			let _ = fs::remove_dir_all(entry.path());
		}
	}
}

pub fn save_cache(dir: &Path, version: &str, checked: u64) -> io::Result<()> {
	write(dir, CACHE, json!({"latestVersion": version, "checkedAt": checked}))
}

pub fn read(dir: &Path, status: &mut Status) {
	if status.mode == "off" {
		return;
	}
	if let Some(data) = load(&dir.join(ATTEMPT)) {
		if let Some(expected) = data["expectedVersion"].as_str().and_then(manifest::stable) {
			status.expected_version = Some(expected.to_string());
			status.recovery = Some("pending");
			status.reason = data["reason"].as_str().map(str::to_owned);
		}
	}
	if let Some(data) = load(&dir.join(CACHE)) {
		let version = data["latestVersion"].as_str().and_then(manifest::stable);
		let checked = data["checkedAt"].as_u64().filter(|t| *t <= now_ms());
		if let (Some(version), Some(checked)) = (version, checked) {
			status.latest_version = Some(version.to_string());
			status.checked_at = Some(checked);
		}
	}
}

pub(super) struct Startup {
	started: Instant,
	ready: Option<Instant>,
	opened: Option<Instant>,
}

impl Startup {
	// Neither reloading the window nor opening a fresh session resets a deadline.
	fn waiting(&mut self, now: Instant, state: Result<(bool, bool), ()>) -> bool {
		let Ok((ready, opened)) = state else { return false };
		if self.ready.is_none() {
			let remaining = now.duration_since(self.started) < READY_TIMEOUT;
			if !ready || !remaining {
				return remaining;
			}
			self.ready = Some(now);
		}
		if self.opened.is_none() {
			let remaining = now.duration_since(self.ready.unwrap()) < OPEN_TIMEOUT;
			if !opened || !remaining {
				return remaining;
			}
			self.opened = Some(now);
		}
		now.duration_since(self.opened.unwrap()) < VERSION_TIMEOUT
	}
}

impl Updates {
	pub fn pending(&self) -> bool {
		self.inner.lock().unwrap().status.recovery == Some("pending")
	}

	pub fn backend_failed(&self, app: &AppHandle) {
		let mut inner = self.inner.lock().unwrap();
		if inner.status.recovery == Some("pending") {
			Self::fail_startup(app, &mut inner);
		}
	}

	fn fail_startup(app: &AppHandle, inner: &mut Inner) {
		inner.startup = None;
		inner.status.recovery = Some("failed");
		inner.status.error = Some(Failure::Backend);
		Self::publish(app, inner);
	}

	fn observe(app: &AppHandle, inner: &mut Inner) -> bool {
		let Some(startup) = inner.startup.as_mut() else { return false };
		let bridge = app.state::<BackendBridge>();
		// Closing the app is not a failed start. The next one confirms the update.
		if bridge.closing() {
			return false;
		}
		let waiting = startup.waiting(Instant::now(), bridge.update_readiness());
		if !waiting {
			Self::fail_startup(app, inner);
		}
		waiting
	}

	pub fn monitor(&self, app: &AppHandle, started: Instant) {
		if !self.pending() {
			return;
		}
		let app = app.clone();
		self.inner.lock().unwrap().startup = Some(Startup { started, ready: None, opened: None });
		tauri::async_runtime::spawn(async move {
			let updates = app.state::<Updates>();
			loop {
				if !Self::observe(&app, &mut updates.inner.lock().unwrap()) {
					break;
				}
				tokio::time::sleep(Duration::from_millis(100)).await;
			}
		});
	}

	pub fn confirm(&self, app: &AppHandle, server: &str) -> Result<Status, String> {
		let mut inner = self.inner.lock().unwrap();
		if !inner.unconfirmed() {
			return Ok(inner.status.clone());
		}
		if !app.try_state::<BackendBridge>().is_some_and(|b| b.update_readiness() == Ok((true, true))) {
			return Err("UPDATE_UNAVAILABLE".into());
		}
		inner.confirm(&self.dir, &app.package_info().version.to_string(), server);
		if inner.leftover {
			Self::forget_later(app.clone());
		}
		Ok(Self::publish(app, &mut inner))
	}

	// Another program can hold the record for a moment. Left there, the next start would judge it again.
	fn forget_later(app: AppHandle) {
		tauri::async_runtime::spawn(async move {
			let updates = app.state::<Updates>();
			loop {
				tokio::time::sleep(FORGET_RETRY).await;
				if updates.inner.lock().unwrap().forget(&updates.dir) {
					break;
				}
			}
		});
	}
}

impl Inner {
	// A deadline only decides when to offer help. A slow start may still end well and confirm the update.
	fn unconfirmed(&self) -> bool {
		self.status.expected_version.is_some() && match self.status.recovery {
			Some("pending") => true,
			Some("failed") => self.status.error == Some(Failure::Backend),
			_ => false,
		}
	}

	fn confirm(&mut self, dir: &Path, current: &str, server: &str) {
		self.startup = None;
		let result = complete(current, server, self.status.expected_version.as_deref());
		// A refused installer may return to a working old pair. Report that once.
		if result != Err(Failure::Backend) {
			self.leftover = true;
			self.forget(dir);
		}
		self.status.recovery = Some(if result.is_ok() { "success" } else { "failed" });
		self.status.error = result.err();
		if self.status.error != Some(Failure::Install) {
			self.status.reason = None;
		}
	}

	fn forget(&mut self, dir: &Path) -> bool {
		if self.leftover {
			self.leftover = fs::remove_file(dir.join(ATTEMPT)).is_err_and(|e| e.kind() != io::ErrorKind::NotFound);
		}
		!self.leftover
	}
}

fn complete(current: &str, server: &str, expected: Option<&str>) -> Result<(), Failure> {
	let running = manifest::stable(server).filter(|_| current == server).ok_or(Failure::Backend)?;
	// A broken release is repaired by installing a newer one by hand, so a higher version counts too.
	if expected.and_then(manifest::stable).is_none_or(|expected| running < expected) {
		return Err(Failure::Install);
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn independent_deadlines_cover_crash_missing_ready_open_and_no_version() {
		let t = Instant::now();
		let mut startup = Startup { started: t, ready: None, opened: None };
		assert!(!startup.waiting(t, Err(())));
		assert!(startup.waiting(t, Ok((false, false))));
		assert!(!startup.waiting(t + READY_TIMEOUT, Ok((false, false))));
		assert!(startup.waiting(t, Ok((true, false))));
		assert!(!startup.waiting(t + OPEN_TIMEOUT, Ok((true, false))));
		assert!(startup.waiting(t, Ok((true, true))));
		assert!(startup.waiting(t + OPEN_TIMEOUT, Ok((true, false))));
		assert!(!startup.waiting(t + VERSION_TIMEOUT, Ok((true, true))));
	}

	#[test]
	fn only_old_installers_of_this_app_are_deleted() {
		use super::super::DAY;
		let tmp = tempfile::tempdir().unwrap();
		let old = tmp.path().join("Demo-1.10.0-updater-AbC123");
		let others = ["Demo-updater-x", "Demo-notes-updater-x", "Demo Two-1.10.0-updater-x", "Demo-1.10.0"].map(|name| tmp.path().join(name));
		for dir in others.iter().chain([&old]) {
			fs::create_dir(dir).unwrap();
			fs::write(dir.join("Demo-1.10.0-installer.exe"), "x").unwrap();
		}
		let file = tmp.path().join("Demo-1.10.0-updater-file");
		fs::write(&file, "x").unwrap();
		let now = std::time::SystemTime::now();
		remove_installers(tmp.path(), "Demo", now);
		assert!(old.exists(), "an installer may still be running");
		remove_installers(tmp.path(), "Demo", now + DAY * 2);
		assert!(!old.exists());
		assert!(file.exists() && others.iter().all(|dir| dir.join("Demo-1.10.0-installer.exe").exists()));
	}

	#[test]
	fn attempt_survives_an_incomplete_start_and_is_consumed_once() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		record(dir, "1.10.0").unwrap();
		let mut status = Status { mode: "install", ..Status::default() };
		read(dir, &mut status);
		assert_eq!(status.recovery, Some("pending"));
		let mut inner = Inner { status, ..Inner::default() };
		inner.confirm(dir, "1.10.0", "1.9.9");
		assert_eq!(inner.status.error, Some(Failure::Backend));
		assert!(dir.join(ATTEMPT).exists());
		inner.confirm(dir, "1.10.0", "1.10.0");
		assert_eq!(inner.status.recovery, Some("success"));
		assert!(!dir.join(ATTEMPT).exists());
		record(dir, "1.10.0").unwrap();
		inner.confirm(dir, "1.9.9", "1.9.9");
		assert_eq!(inner.status.error, Some(Failure::Install));
		assert!(!dir.join(ATTEMPT).exists());
	}

	#[test]
	fn the_reason_of_a_failed_installer_is_shown_until_the_user_goes_on() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		for (reason, server) in [("Access is denied.", "1.9.9"), ("\u{1}".repeat(2000).as_str(), "1.9.9"), ("late", "1.10.0")] {
			record(dir, "1.10.0").unwrap();
			explain(dir, "1.10.0", reason).unwrap();
			let mut inner = Inner::default();
			inner.status.mode = "install";
			read(dir, &mut inner.status);
			assert_eq!(inner.status.recovery, Some("pending"));
			inner.confirm(dir, server, server);
			let shown = (server == "1.9.9").then(|| reason.chars().take(REASON_LIMIT).collect::<String>());
			assert_eq!(inner.status.reason, shown);
			inner.leave_recovery();
			assert_eq!(inner.status.reason, None);
		}
	}

	#[test]
	fn a_newer_version_installed_by_hand_repairs_a_failed_update() {
		assert_eq!(complete("1.10.1", "1.10.1", Some("1.10.0")), Ok(()));
		assert_eq!(complete("1.10.0", "1.10.0", Some("1.10.0")), Ok(()));
		assert_eq!(complete("1.9.9", "1.9.9", Some("1.10.0")), Err(Failure::Install));
		assert_eq!(complete("1.10.1", "1.10.0", Some("1.10.0")), Err(Failure::Backend));
		assert_eq!(complete("1.10.0", "1.10.0", None), Err(Failure::Install));
	}

	#[test]
	fn a_record_that_cannot_be_deleted_does_not_spoil_a_successful_update() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		let mut inner = Inner::default();
		inner.status.expected_version = Some("1.10.0".into());
		// The record is already gone.
		inner.confirm(dir, "1.10.0", "1.10.0");
		assert_eq!(inner.status.recovery, Some("success"));
		assert!(!inner.leftover);
		// A directory in its place refuses to be deleted as a file on every system.
		fs::create_dir(dir.join(ATTEMPT)).unwrap();
		inner.confirm(dir, "1.10.0", "1.10.0");
		assert_eq!(inner.status.recovery, Some("success"));
		assert!(inner.leftover && !inner.forget(dir));
		fs::remove_dir(dir.join(ATTEMPT)).unwrap();
		record(dir, "1.10.0").unwrap();
		assert!(inner.forget(dir));
		assert!(!dir.join(ATTEMPT).exists());
		// Nothing is left over, so the record of the next update stays.
		record(dir, "1.11.0").unwrap();
		assert!(inner.forget(dir));
		assert!(dir.join(ATTEMPT).exists());
	}

	#[test]
	fn an_attempt_that_stops_before_the_installer_is_reported_on_the_next_start() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		assert_eq!(prepare(&dir.join("missing"), "1.10.0", || panic!("nothing may stop")), Err(Failure::Storage));
		assert_eq!(prepare(dir, "1.10.0", || false), Err(Failure::Backend));
		assert!(!dir.join(ATTEMPT).exists());
		assert_eq!(prepare(dir, "1.10.0", || dir.join(ATTEMPT).exists()), Ok(()));
		// The backend failed to stop, so the old version starts again.
		let mut inner = Inner::default();
		inner.status.mode = "install";
		read(dir, &mut inner.status);
		assert_eq!(inner.status.recovery, Some("pending"));
		inner.confirm(dir, "1.9.9", "1.9.9");
		assert_eq!(inner.status.recovery, Some("failed"));
		assert_eq!(inner.status.error, Some(Failure::Install));
	}

	#[test]
	fn a_start_slower_than_its_deadline_can_still_confirm_the_update() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		record(dir, "1.10.0").unwrap();
		let mut inner = Inner::default();
		inner.status.mode = "install";
		read(dir, &mut inner.status);
		inner.status.recovery = Some("failed");
		inner.status.error = Some(Failure::Backend);
		assert!(inner.occupied(true));
		inner.confirm(dir, "1.10.0", "1.9.9");
		assert_eq!(inner.status.recovery, Some("failed"));
		assert!(inner.unconfirmed());
		inner.confirm(dir, "1.10.0", "1.10.0");
		assert_eq!(inner.status.recovery, Some("success"));
		assert_eq!(inner.status.error, None);
		assert!(!inner.occupied(true) && !inner.unconfirmed());
		assert!(!dir.join(ATTEMPT).exists());
		// A refused installer has already been reported and must not be judged again.
		inner.status.recovery = Some("failed");
		inner.status.error = Some(Failure::Install);
		assert!(!inner.unconfirmed());
	}

	#[test]
	fn cache_restores_no_offer_and_ignores_invalid_or_future_values() {
		let tmp = tempfile::tempdir().unwrap();
		let dir = tmp.path();
		let mut status = Status { mode: "notify", ..Status::default() };
		for (version, stamp) in [("1.2.3+build", 1), ("1.2.3", u64::MAX)] {
			save_cache(dir, version, stamp).unwrap();
			read(dir, &mut status);
			assert_eq!(status.checked_at, None);
		}
		save_cache(dir, "1.2.3", 1).unwrap();
		read(dir, &mut status);
		assert_eq!(status.checked_at, Some(1));
		assert_eq!(status.latest_version.as_deref(), Some("1.2.3"));
		assert!(status.offer_id.is_none());
	}
}
