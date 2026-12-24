use std::sync::{Condvar, Mutex};
use tauri::{AppHandle, Manager};

use crate::backend_ipc::BackendBridge;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Action {
	Quit,
	RestartHost,
	ShutdownHost,
	Relaunch,
}

#[derive(Clone, Copy, Default, PartialEq)]
enum Phase {
	#[default]
	Idle,
	Requested(Action),
	Draining(Action),
	Preparing,
	Installing,
	Ready(Action),
	Leaving(Action),
	Done,
}

#[derive(Default)]
struct Flow {
	phase: Phase,
	/// The user closed the app while an update was replacing it.
	quit: bool,
}

#[derive(Default)]
pub struct Lifecycle(Mutex<Flow>, Condvar);

#[derive(Debug, PartialEq)]
pub enum Decision {
	Prevent,
	Shutdown,
	Allow(Action),
}

impl Lifecycle {
	pub fn request(&self, app: &AppHandle, action: Action) -> Result<(), String> {
		if self.ask(action)? {
			app.exit(0);
		}
		Ok(())
	}

	// Returns whether the caller has to start the exit. One that already runs only takes over the action:
	// closing the window and then shutting the computer down must still shut it down.
	fn ask(&self, action: Action) -> Result<bool, String> {
		use Phase::*;
		let mut flow = self.0.lock().unwrap();
		match flow.phase {
			Idle => {
				flow.phase = Requested(action);
				return Ok(true);
			}
			// Quitting takes back a restart of the app, but not a command for the computer.
			Requested(now) if action != Action::Quit || now == Action::Relaunch => flow.phase = Requested(action),
			Draining(now) if action != Action::Quit || now == Action::Relaunch => flow.phase = Draining(action),
			// The installer must not be interrupted, but the app need not start again after it.
			Preparing | Installing if action == Action::Quit => flow.quit = true,
			Ready(_) if action == Action::Quit => flow.phase = Ready(action),
			Preparing | Installing | Ready(_) => return Err("UPDATE_BUSY".into()),
			Requested(_) | Draining(_) | Leaving(_) | Done => {}
		}
		Ok(false)
	}

	/// The app stays closed after the running update.
	pub fn quits_after_update(&self) -> bool {
		self.0.lock().unwrap().quit
	}

	/// Whether the user can be told so. A Windows installer learns it when it starts and not later.
	pub fn promises_quit(&self, windows: bool) -> bool {
		let flow = self.0.lock().unwrap();
		flow.quit && !(windows && flow.phase == Phase::Installing)
	}

	pub fn begin_update(&self) -> bool {
		let mut flow = self.0.lock().unwrap();
		if flow.phase != Phase::Idle {
			return false;
		}
		flow.phase = Phase::Preparing;
		true
	}

	// The caller checks this immediately before handing the bytes to the installer.
	pub fn handoff(&self) -> bool {
		let mut flow = self.0.lock().unwrap();
		if flow.phase != Phase::Preparing {
			return false;
		}
		flow.phase = Phase::Installing;
		true
	}

	pub fn relaunch(&self) -> bool {
		let mut flow = self.0.lock().unwrap();
		if !matches!(flow.phase, Phase::Preparing | Phase::Installing) {
			return false;
		}
		flow.phase = Phase::Ready(if flow.quit { Action::Quit } else { Action::Relaunch });
		self.1.notify_all();
		true
	}

	pub fn exit_requested(&self, app: &AppHandle) -> Decision {
		let bridge = app.try_state::<BackendBridge>();
		let stopped = bridge.as_ref().is_some_and(|b| b.shutdown_exit_code().is_some());
		self.on_request(bridge.is_some(), stopped)
	}

	fn on_request(&self, present: bool, stopped: bool) -> Decision {
		use Phase::*;
		let mut flow = self.0.lock().unwrap();
		let action = match flow.phase {
			Idle => Action::Quit,
			Requested(action) | Ready(action) => action,
			Draining(action) if stopped => action,
			_ => return Decision::Prevent,
		};
		if present && !stopped && !matches!(flow.phase, Ready(_)) {
			flow.phase = Draining(action);
			Decision::Shutdown
		} else {
			flow.phase = Leaving(action);
			Decision::Allow(action)
		}
	}

	/// Let a running update end before the process does, and stay closed after it. Quit from the menu or the
	/// Dock and a logout end a macOS app without asking. The limit is there for an installer that needs
	/// the thread waiting here, which happens when it asks for an administrator. Stopping the backend has
	/// its own limit and must not use up this one.
	#[cfg(any(target_os = "macos", test))]
	pub fn wait_for_update(&self, stop_backend: impl FnOnce(), limit: std::time::Duration) {
		let running = |flow: &mut Flow| matches!(flow.phase, Phase::Preparing | Phase::Installing);
		{
			let mut flow = self.0.lock().unwrap();
			if !running(&mut flow) {
				return;
			}
			flow.quit = true;
		}
		stop_backend();
		let _ = self.1.wait_timeout_while(self.0.lock().unwrap(), limit, running);
	}

	// macOS can send Exit without ExitRequested. Invalidate unfinished work, a restart of the app included,
	// because it was the user or a logout that ended the app before it.
	pub fn finish(&self) -> bool {
		let mut flow = self.0.lock().unwrap();
		let relaunch = flow.phase == Phase::Leaving(Action::Relaunch);
		flow.phase = Phase::Done;
		relaunch
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::time::Duration;

	#[test]
	fn an_exit_or_host_command_and_update_cannot_both_win() {
		for action in [Action::Quit, Action::ShutdownHost, Action::RestartHost, Action::Relaunch] {
			let flow = Lifecycle::default();
			assert_eq!(flow.ask(action), Ok(true));
			assert!(!flow.begin_update());
			assert_eq!(flow.on_request(true, false), Decision::Shutdown);
			assert_eq!(flow.on_request(true, false), Decision::Prevent);
			assert!(!flow.begin_update());
			assert_eq!(flow.on_request(true, true), Decision::Allow(action));
			assert_eq!(flow.on_request(true, true), Decision::Prevent);
			assert_eq!(flow.finish(), action == Action::Relaunch);
			assert!(!flow.finish());

			let flow = Lifecycle::default();
			assert!(flow.begin_update());
			if action != Action::Quit {
				assert_eq!(flow.ask(action), Err("UPDATE_BUSY".into()));
			}
			assert!(!flow.begin_update());
			assert_eq!(flow.on_request(true, false), Decision::Prevent);
			assert_eq!(flow.on_request(true, true), Decision::Prevent);
			assert!(flow.handoff());
			assert!(!flow.handoff());
			assert_eq!(flow.on_request(true, true), Decision::Prevent);
			assert!(flow.relaunch());
			assert_eq!(flow.on_request(true, true), Decision::Allow(Action::Relaunch));
			assert!(flow.finish());
			assert!(!flow.finish());
		}
	}

	#[test]
	fn an_unannounced_exit_waits_for_a_running_update_and_stays_closed() {
		let flow = Lifecycle::default();
		flow.wait_for_update(|| panic!("no update runs"), Duration::from_secs(60));
		assert!(flow.begin_update() && flow.handoff());
		std::thread::scope(|scope| {
			let installer = scope.spawn(|| {
				std::thread::sleep(Duration::from_millis(100));
				flow.relaunch()
			});
			flow.wait_for_update(|| {}, Duration::from_secs(60));
			assert!(!flow.finish());
			assert!(installer.join().unwrap(), "the installation has ended before the exit");
		});

		let flow = Lifecycle::default();
		assert!(flow.begin_update() && flow.handoff());
		flow.wait_for_update(|| {}, Duration::from_millis(50));
		assert!(!flow.finish(), "a stuck installer does not hold the exit for ever");

		// A backend that stops longer than the limit leaves the installer all of its time.
		let flow = Lifecycle::default();
		assert!(flow.begin_update());
		std::thread::scope(|scope| {
			let (stopped, wait) = std::sync::mpsc::channel();
			let flow = &flow;
			let installer = scope.spawn(move || {
				wait.recv().unwrap();
				assert!(flow.handoff());
				std::thread::sleep(Duration::from_millis(100));
				flow.relaunch()
			});
			flow.wait_for_update(|| {
				std::thread::sleep(Duration::from_millis(1200));
				stopped.send(()).unwrap();
			}, Duration::from_secs(1));
			assert!(!flow.finish());
			assert!(installer.join().unwrap());
		});
	}

	#[test]
	fn a_later_host_command_replaces_a_running_exit() {
		for action in [Action::ShutdownHost, Action::RestartHost, Action::Relaunch] {
			let flow = Lifecycle::default();
			assert_eq!(flow.ask(Action::Quit), Ok(true));
			assert_eq!(flow.ask(action), Ok(false));
			assert_eq!(flow.on_request(true, false), Decision::Shutdown);
			assert_eq!(flow.on_request(true, true), Decision::Allow(action));

			let flow = Lifecycle::default();
			assert_eq!(flow.on_request(true, false), Decision::Shutdown);
			assert_eq!(flow.ask(action), Ok(false));
			// Closing the window again takes back only a restart of the app.
			let last = if action == Action::Relaunch { Action::Quit } else { action };
			assert_eq!(flow.ask(Action::Quit), Ok(false));
			assert_eq!(flow.on_request(true, true), Decision::Allow(last));
			assert!(!flow.finish());
		}
		let flow = Lifecycle::default();
		assert_eq!(flow.ask(Action::Relaunch), Ok(true));
		assert_eq!(flow.ask(Action::Quit), Ok(false));
		assert_eq!(flow.on_request(true, false), Decision::Shutdown);
		assert_eq!(flow.on_request(true, true), Decision::Allow(Action::Quit));
	}

	#[test]
	fn closing_the_app_during_an_update_lets_it_finish_and_stays_closed() {
		for installing in [false, true] {
			let flow = Lifecycle::default();
			assert!(flow.begin_update());
			assert!(!installing || flow.handoff());
			assert!(!flow.quits_after_update());
			assert!(!flow.promises_quit(false));
			assert_eq!(flow.ask(Action::Quit), Ok(false));
			assert!(flow.quits_after_update() && flow.promises_quit(false));
			assert_eq!(flow.promises_quit(true), !installing);
			assert_eq!(flow.on_request(true, true), Decision::Prevent);
			assert!(installing || flow.handoff());
			assert!(flow.relaunch());
			assert_eq!(flow.on_request(true, false), Decision::Allow(Action::Quit));
			assert!(!flow.finish());
		}
		let flow = Lifecycle::default();
		assert!(flow.begin_update() && flow.handoff() && flow.relaunch());
		assert_eq!(flow.ask(Action::Quit), Ok(false));
		assert!(!flow.finish());
		let flow = Lifecycle::default();
		assert!(flow.begin_update() && flow.handoff() && flow.relaunch());
		assert!(!flow.finish(), "an exit that overtakes the restart ends the app");
	}

	#[test]
	fn direct_exit_blocks_late_handoff_and_missing_backend_allows_recovery() {
		let flow = Lifecycle::default();
		assert!(flow.begin_update());
		assert!(!flow.finish());
		assert!(!flow.handoff());
		assert!(!flow.relaunch());
		let flow = Lifecycle::default();
		assert_eq!(flow.on_request(true, false), Decision::Shutdown);
		assert!(!flow.begin_update());
		let flow = Lifecycle::default();
		assert_eq!(flow.ask(Action::Relaunch), Ok(true));
		assert_eq!(flow.on_request(false, false), Decision::Allow(Action::Relaunch));
		assert!(flow.finish());
		let flow = Lifecycle::default();
		assert_eq!(flow.ask(Action::Relaunch), Ok(true));
		assert!(!flow.finish(), "an exit nobody announced ends the app");
	}

	#[test]
	fn concurrent_requests_share_one_owner() {
		for _ in 0..50 {
			let flow = Lifecycle::default();
			let barrier = std::sync::Barrier::new(5);
			let count = std::thread::scope(|scope| {
				let threads = [None, None, Some(Action::Quit), Some(Action::RestartHost), Some(Action::ShutdownHost)]
					.map(|action| {
						let flow = &flow;
						let barrier = &barrier;
						scope.spawn(move || {
							barrier.wait();
							action.map_or_else(|| flow.begin_update(), |action| flow.ask(action) == Ok(true))
						})
					});
				threads.map(|t| t.join().unwrap()).into_iter().filter(|x| *x).count()
			});
			assert_eq!(count, 1);
		}
	}
}
