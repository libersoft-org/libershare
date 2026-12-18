use std::sync::Mutex;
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
	ReadyToRelaunch,
	Leaving(Action),
	Done,
}

#[derive(Default)]
pub struct Lifecycle(Mutex<Phase>);

#[derive(Debug, PartialEq)]
pub enum Decision {
	Prevent,
	Shutdown,
	Allow(Action),
}

impl Lifecycle {
	pub fn request(&self, app: &AppHandle, action: Action) -> Result<(), String> {
		if !self.claim(Phase::Requested(action)) {
			return Err("UPDATE_BUSY".into());
		}
		app.exit(0);
		Ok(())
	}

	fn claim(&self, next: Phase) -> bool {
		let mut phase = self.0.lock().unwrap();
		if *phase != Phase::Idle {
			return false;
		}
		*phase = next;
		true
	}

	pub fn begin_update(&self) -> bool {
		self.claim(Phase::Preparing)
	}

	// The caller checks this immediately before handing the bytes to the installer.
	pub fn handoff(&self) -> bool {
		let mut phase = self.0.lock().unwrap();
		if *phase != Phase::Preparing {
			return false;
		}
		*phase = Phase::Installing;
		true
	}

	pub fn relaunch(&self) -> bool {
		let mut phase = self.0.lock().unwrap();
		if !matches!(*phase, Phase::Preparing | Phase::Installing) {
			return false;
		}
		*phase = Phase::ReadyToRelaunch;
		true
	}

	pub fn exit_requested(&self, app: &AppHandle) -> Decision {
		let bridge = app.try_state::<BackendBridge>();
		let stopped = bridge.as_ref().is_some_and(|b| b.shutdown_exit_code().is_some());
		self.on_request(bridge.is_some(), stopped)
	}

	fn on_request(&self, present: bool, stopped: bool) -> Decision {
		use Phase::*;
		let mut phase = self.0.lock().unwrap();
		let action = match *phase {
			Idle => Action::Quit,
			Requested(action) => action,
			Draining(action) if stopped => action,
			ReadyToRelaunch => Action::Relaunch,
			_ => return Decision::Prevent,
		};
		if present && !stopped && *phase != ReadyToRelaunch {
			*phase = Draining(action);
			Decision::Shutdown
		} else {
			*phase = Leaving(action);
			Decision::Allow(action)
		}
	}

	// macOS can send Exit without ExitRequested. Invalidate unfinished work.
	pub fn finish(&self) -> bool {
		let mut phase = self.0.lock().unwrap();
		let relaunch = matches!(*phase, Phase::ReadyToRelaunch | Phase::Leaving(Action::Relaunch)
			| Phase::Requested(Action::Relaunch) | Phase::Draining(Action::Relaunch));
		*phase = Phase::Done;
		relaunch
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn an_exit_or_host_command_and_update_cannot_both_win() {
		for action in [Action::Quit, Action::ShutdownHost, Action::RestartHost, Action::Relaunch] {
			let flow = Lifecycle::default();
			assert!(flow.claim(Phase::Requested(action)));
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
			assert!(!flow.claim(Phase::Requested(action)));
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
		assert!(flow.claim(Phase::Requested(Action::Relaunch)));
		assert_eq!(flow.on_request(false, false), Decision::Allow(Action::Relaunch));
		assert!(flow.finish());
		let flow = Lifecycle::default();
		assert!(flow.claim(Phase::Requested(Action::Relaunch)));
		assert!(flow.finish());
		assert!(!flow.finish());
	}

	#[test]
	fn concurrent_requests_share_one_owner() {
		for _ in 0..50 {
			let flow = Lifecycle::default();
			let barrier = std::sync::Barrier::new(5);
			let count = std::thread::scope(|scope| {
				let threads = [Phase::Preparing, Phase::Preparing, Phase::Requested(Action::Quit),
					Phase::Requested(Action::RestartHost), Phase::Requested(Action::ShutdownHost)]
					.map(|next| {
						let flow = &flow;
						let barrier = &barrier;
						scope.spawn(move || {
							barrier.wait();
							flow.claim(next)
						})
					});
				threads.map(|t| t.join().unwrap()).into_iter().filter(|x| *x).count()
			});
			assert_eq!(count, 1);
		}
	}
}
