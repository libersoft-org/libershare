use super::{Core, Playing, NO_SOUND_WAIT};
use std::time::{Duration, Instant};

// Only the initial graphics setup has a deadline. The stream may wait for peers indefinitely.
const VIEW_TIMEOUT: Duration = Duration::from_secs(10);

/// mpv can report the resume position before the first read finishes and the audio output opens.
/// Only consecutive samples with an advancing playback clock count towards a missing output.
pub(super) fn played_without_sound(
	since: &mut Option<(Instant, f64)>,
	position: f64,
	now: Instant,
) -> bool {
	let (start, last) = since.get_or_insert((now, position));
	if position <= *last || position - *last >= NO_SOUND_WAIT.as_secs_f64() {
		*start = now;
	}
	*last = position;
	now.duration_since(*start) >= NO_SOUND_WAIT
}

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
	fn waiting_at_the_resume_position_is_not_silent_playback() {
		let mut since = None;
		let start = Instant::now();
		for seconds in 0..=26 {
			let now = start + Duration::from_secs(seconds);
			assert!(!played_without_sound(&mut since, 443.6, now));
		}
		let resumed = start + Duration::from_secs(26);
		assert!(!played_without_sound(
			&mut since,
			444.6,
			resumed + Duration::from_secs(1)
		));
		assert!(!played_without_sound(
			&mut since,
			445.6,
			resumed + Duration::from_secs(2)
		));
		assert!(played_without_sound(
			&mut since,
			446.6,
			resumed + NO_SOUND_WAIT
		));
	}

	#[test]
	fn a_seek_restarts_the_wait_for_audio() {
		let mut since = None;
		let now = Instant::now();
		assert!(!played_without_sound(&mut since, 40.0, now));
		assert!(!played_without_sound(
			&mut since,
			440.0,
			now + NO_SOUND_WAIT
		));
		assert!(!played_without_sound(
			&mut since,
			12.0,
			now + NO_SOUND_WAIT * 2
		));
	}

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
