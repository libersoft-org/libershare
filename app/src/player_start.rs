use super::{Core, Playing};
use std::time::{Duration, Instant};

// Only the initial graphics setup has a deadline. The stream may wait for peers indefinitely.
const VIEW_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Default)]
pub(super) enum ViewStart {
	#[default]
	Idle,
	Waiting(Instant),
	Ready,
}

impl ViewStart {
	fn request(&mut self, now: Instant) -> bool {
		if matches!(self, Self::Ready) {
			return true;
		}
		*self = Self::Waiting(now);
		false
	}

	fn ready(&mut self) -> bool {
		matches!(std::mem::replace(self, Self::Ready), Self::Waiting(_))
	}

	fn timed_out(&mut self, now: Instant) -> bool {
		if matches!(self, Self::Waiting(start) if now.duration_since(*start) >= VIEW_TIMEOUT) {
			*self = Self::Idle;
			return true;
		}
		false
	}
}

impl Core {
	pub(super) fn open_when_ready(&self, file: Playing) {
		let mut view = self.view.lock().unwrap();
		*self.playing.lock().unwrap() = Some(file);
		if view.request(Instant::now()) {
			self.load(None);
		}
	}

	pub fn view_ready(&self) {
		let mut view = self.view.lock().unwrap();
		if view.ready() {
			self.load(None);
		}
	}

	pub(super) fn watch_view(&self) {
		let file = {
			let mut view = self.view.lock().unwrap();
			if !view.timed_out(Instant::now()) {
				return;
			}
			self.playing.lock().unwrap().take()
		};
		if let Some(file) = file {
			eprintln!("[player] the video output did not initialize");
			self.emit(
				serde_json::json!({ "type": "failed", "sessionID": file.session_id, "reason": "unavailable" }),
			);
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_the_latest_request_can_time_out_and_late_readiness_does_not_reopen_it() {
		let mut view = ViewStart::default();
		let now = Instant::now();
		assert!(!view.request(now));
		assert!(!view.request(now + VIEW_TIMEOUT / 2));
		assert!(!view.timed_out(now + VIEW_TIMEOUT));
		assert!(view.timed_out(now + VIEW_TIMEOUT * 2));
		assert!(!view.timed_out(now + VIEW_TIMEOUT * 3));
		assert!(!view.ready());
		assert!(view.request(now + VIEW_TIMEOUT * 4));
	}

	#[test]
	fn a_request_before_view_creation_loads_once_and_never_times_out_afterwards() {
		let mut view = ViewStart::default();
		let now = Instant::now();
		assert!(!view.request(now));
		assert!(view.ready());
		assert!(!view.ready());
		assert!(!view.timed_out(now + VIEW_TIMEOUT * 2));
		assert!(view.request(now + VIEW_TIMEOUT * 3));
	}
}
