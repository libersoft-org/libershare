//! The player inside the app window. libmpv decodes and draws under the transparent web page and
//! reads the played file through the backend bridge, part by part, from a media session. The page
//! names only a session: it can pass neither a path, nor an address, nor an mpv command.

use crate::backend_ipc::{require_main, BackendBridge};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Manager, WebviewWindow};

#[cfg(target_os = "linux")]
#[path = "player_linux.rs"]
mod view;
#[cfg(target_os = "macos")]
#[path = "player_macos.rs"]
mod view;
#[cfg(windows)]
#[path = "player_windows.rs"]
mod view;

pub type Handle = *mut c_void;
type ReadFn = unsafe extern "C" fn(*mut c_void, *mut c_char, u64) -> i64;
type SeekFn = unsafe extern "C" fn(*mut c_void, i64) -> i64;
type SizeFn = unsafe extern "C" fn(*mut c_void) -> i64;
type CloseFn = unsafe extern "C" fn(*mut c_void);
type OpenFn = unsafe extern "C" fn(*mut c_void, *mut c_char, *mut StreamInfo) -> c_int;

#[repr(C)]
pub struct StreamInfo {
	cookie: *mut c_void,
	read_fn: Option<ReadFn>,
	seek_fn: Option<SeekFn>,
	size_fn: Option<SizeFn>,
	close_fn: Option<CloseFn>,
	cancel_fn: Option<CloseFn>,
}

#[repr(C)]
pub struct Event {
	id: c_int,
	error: c_int,
	reply_userdata: u64,
	data: *mut c_void,
}

#[repr(C)]
struct EndFile {
	reason: c_int,
	error: c_int,
}

/// One parameter of the libmpv render API (`mpv_render_param`).
#[repr(C)]
#[cfg_attr(windows, allow(dead_code))]
pub struct RenderParam {
	pub kind: c_int,
	pub data: *mut c_void,
}

const EVENT_SHUTDOWN: c_int = 1;
const EVENT_COMMAND_REPLY: c_int = 5;
const EVENT_START_FILE: c_int = 6;
const EVENT_END_FILE: c_int = 7;
const EVENT_PLAYBACK_RESTART: c_int = 21;
const EVENT_PROPERTY_CHANGE: c_int = 22;
const END_FILE_ERROR: c_int = 4;
const ERROR_AO_INIT_FAILED: c_int = -14;
const ERROR_LOADING_FAILED: c_int = -13;
const ERROR_GENERIC: i64 = -20;

const PROTOCOL: &str = "lish";
/// The backend answers at most this much per read.
const MAX_READ: u64 = 1024 * 1024;
/// After a seek mpv restarts from its own cache within this time, or it waits for a read of the
/// old position to return. Measured: restarts from the cache took 20-63 ms.
const SEEK_RESTART_WAIT: Duration = Duration::from_millis(200);
/// While a seek waits, a read is given this long: bytes that are on the disk arrive in time,
/// bytes that still have to be downloaded belong to the position the user has left.
const SEEK_READ_WAIT: Duration = Duration::from_millis(100);
const REPORT_INTERVAL: Duration = Duration::from_millis(250);
/// How many times in a row a file that ended before its end is opened again where it stopped.
const MAX_REOPENS: u32 = 3;

/// Set by the environment variable `LIBERSHARE_PLAYER_TRACE`: every read, stream seek and release goes
/// to the app's error output, which is how a player that stands still is told from a download that does.
static TRACE: AtomicBool = AtomicBool::new(false);

macro_rules! trace {
	($($argument:tt)*) => {
		if TRACE.load(Ordering::Relaxed) {
			eprintln!("[player] {}", format!($($argument)*));
		}
	};
}
/// How long playing may stand still with nothing to wait for before the processor decodes the file.
const NO_PICTURE_WAIT: Duration = Duration::from_secs(4);
const PICTURE_CHECK: Duration = Duration::from_millis(500);

macro_rules! mpv_api {
	($($name:ident: $symbol:literal => $type:ty),* $(,)?) => {
		/// The functions of libmpv the player uses. The library is loaded when something is played
		/// for the first time, so an installation without it still starts and only cannot play.
		#[allow(dead_code)] // the render functions are used where the picture goes through the render API
		pub struct Api {
			_library: libloading::Library,
			$(pub $name: $type),*
		}
		impl Api {
			unsafe fn bind(library: libloading::Library) -> Result<Self, libloading::Error> {
				$(let $name = *library.get::<$type>(concat!($symbol, "\0").as_bytes())?;)*
				Ok(Self { _library: library, $($name),* })
			}
		}
	};
}

mpv_api! {
	create: "mpv_create" => unsafe extern "C" fn() -> Handle,
	initialize: "mpv_initialize" => unsafe extern "C" fn(Handle) -> c_int,
	terminate_destroy: "mpv_terminate_destroy" => unsafe extern "C" fn(Handle),
	set_option_string: "mpv_set_option_string" => unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
	set_property_string: "mpv_set_property_string" => unsafe extern "C" fn(Handle, *const c_char, *const c_char) -> c_int,
	get_property_string: "mpv_get_property_string" => unsafe extern "C" fn(Handle, *const c_char) -> *mut c_char,
	free: "mpv_free" => unsafe extern "C" fn(*mut c_void),
	command_async: "mpv_command_async" => unsafe extern "C" fn(Handle, u64, *mut *const c_char) -> c_int,
	observe_property: "mpv_observe_property" => unsafe extern "C" fn(Handle, u64, *const c_char, c_int) -> c_int,
	wait_event: "mpv_wait_event" => unsafe extern "C" fn(Handle, f64) -> *mut Event,
	stream_cb_add_ro: "mpv_stream_cb_add_ro" => unsafe extern "C" fn(Handle, *const c_char, *mut c_void, OpenFn) -> c_int,
	render_context_create: "mpv_render_context_create" => unsafe extern "C" fn(*mut *mut c_void, Handle, *mut RenderParam) -> c_int,
	render_context_render: "mpv_render_context_render" => unsafe extern "C" fn(*mut c_void, *mut RenderParam) -> c_int,
	render_context_set_update_callback: "mpv_render_context_set_update_callback" => unsafe extern "C" fn(*mut c_void, Option<unsafe extern "C" fn(*mut c_void)>, *mut c_void),
	render_context_update: "mpv_render_context_update" => unsafe extern "C" fn(*mut c_void) -> u64,
	render_context_report_swap: "mpv_render_context_report_swap" => unsafe extern "C" fn(*mut c_void),
}

/// Where libmpv is looked for: beside the program and in its bundled folders first, then wherever
/// the system finds a library of that name (a development build, a distribution's own package).
fn library_paths(app: &tauri::AppHandle) -> Vec<PathBuf> {
	let name = if cfg!(windows) {
		"libmpv-2.dll"
	} else if cfg!(target_os = "macos") {
		"libmpv.2.dylib"
	} else {
		"libmpv.so.2"
	};
	let mut folders = Vec::new();
	if let Some(folder) = std::env::current_exe()
		.ok()
		.and_then(|exe| exe.parent().map(PathBuf::from))
	{
		folders.push(folder.join("media-libs"));
		folders.push(folder.join("../Frameworks"));
		folders.push(folder);
	}
	if let Ok(resources) = app.path().resource_dir() {
		folders.push(resources.join("media-libs"));
	}
	let mut paths: Vec<PathBuf> = folders
		.into_iter()
		.map(|folder| folder.join(name))
		.filter(|path| path.exists())
		.collect();
	paths.push(PathBuf::from(name));
	paths
}

fn load_api(app: &tauri::AppHandle) -> Result<Api, String> {
	let mut failure = String::new();
	for path in library_paths(app) {
		// A bundled libmpv brings FFmpeg beside itself; Windows looks there only when asked to.
		#[cfg(windows)]
		let library = unsafe {
			const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x8;
			let flags = if path.is_absolute() {
				LOAD_WITH_ALTERED_SEARCH_PATH
			} else {
				0
			};
			libloading::os::windows::Library::load_with_flags(&path, flags).map(libloading::Library::from)
		};
		#[cfg(not(windows))]
		let library = unsafe { libloading::Library::new(&path) };
		match library.and_then(|library| unsafe { Api::bind(library) }) {
			Ok(api) => return Ok(api),
			Err(error) => failure = format!("{}: {error}", path.display()),
		}
	}
	Err(failure)
}

/// What a seek leaves for the reads of the stream (see `SeekState`).
#[derive(Default)]
struct Seeking {
	/// Bumped to make a read that waits return.
	generation: AtomicU64,
	/// A seek waits for the stream: a read may not wait for a download meanwhile.
	pending: AtomicBool,
	/// Reads of the stream that wait for the backend right now.
	reading: std::sync::atomic::AtomicU32,
	/// mpv has moved the stream since the latest seek was asked: it is already reading for the new
	/// position, and a read that waits now waits for data the user asked for.
	moved: AtomicBool,
	/// A read was released for a seek and mpv has not moved the stream since: an end of the file
	/// reported now is that released read, not the real end.
	cut: AtomicBool,
}

/// One open stream of mpv over a media session.
struct Source {
	bridge: BackendBridge,
	session_id: String,
	size: u64,
	position: AtomicU64,
	cancelled: AtomicBool,
	seeking: Arc<Seeking>,
}

unsafe extern "C" fn read_fn(cookie: *mut c_void, buffer: *mut c_char, count: u64) -> i64 {
	let source = &*(cookie as *const Source);
	let position = source.position.load(Ordering::SeqCst);
	if position >= source.size {
		return 0;
	}
	let generation = source.seeking.generation.load(Ordering::SeqCst);
	let length = count.min(MAX_READ).min(source.size - position) as u32;
	let started = Instant::now();
	let give_up = |waited: Duration| {
		source.cancelled.load(Ordering::SeqCst)
			|| source.seeking.generation.load(Ordering::SeqCst) != generation
			|| (source.seeking.pending.load(Ordering::SeqCst) && waited >= SEEK_READ_WAIT)
	};
	source.seeking.reading.fetch_add(1, Ordering::SeqCst);
	let answer = source
		.bridge
		.media_read(&source.session_id, position, length, &give_up);
	source.seeking.reading.fetch_sub(1, Ordering::SeqCst);
	trace!(
		"read {position}+{length}: {} after {} ms",
		match &answer {
			Ok(data) => format!("{} bytes", data.len()),
			Err(error) => error.clone(),
		},
		started.elapsed().as_millis()
	);
	match answer {
		// No bytes before the end means the file is not what the session was opened on.
		Ok(data) if !data.is_empty() && data.len() as u64 <= count => {
			std::ptr::copy_nonoverlapping(data.as_ptr(), buffer as *mut u8, data.len());
			source
				.position
				.store(position + data.len() as u64, Ordering::SeqCst);
			data.len() as i64
		}
		// A read given up for a seek looks like the end of the file to mpv; remember that it was not.
		Err(_)
			if !source.cancelled.load(Ordering::SeqCst)
				&& (source.seeking.generation.load(Ordering::SeqCst) != generation
					|| source.seeking.pending.load(Ordering::SeqCst)) =>
		{
			source.seeking.cut.store(true, Ordering::SeqCst);
			-1
		}
		_ => -1,
	}
}

unsafe extern "C" fn seek_fn(cookie: *mut c_void, offset: i64) -> i64 {
	let source = &*(cookie as *const Source);
	if offset < 0 || offset as u64 > source.size {
		return ERROR_GENERIC;
	}
	trace!("stream seek to {offset}");
	source.seeking.moved.store(true, Ordering::SeqCst);
	source.position.store(offset as u64, Ordering::SeqCst);
	// mpv moved the stream itself: reads are for the new position from here on.
	source.seeking.pending.store(false, Ordering::SeqCst);
	source.seeking.cut.store(false, Ordering::SeqCst);
	offset
}

unsafe extern "C" fn size_fn(cookie: *mut c_void) -> i64 {
	(*(cookie as *const Source)).size as i64
}

unsafe extern "C" fn close_fn(cookie: *mut c_void) {
	drop(Box::from_raw(cookie as *mut Source));
}

unsafe extern "C" fn cancel_fn(cookie: *mut c_void) {
	(*(cookie as *const Source))
		.cancelled
		.store(true, Ordering::SeqCst);
}

/// mpv opens a stream. Only the session the page asked to play is served, under its exact name.
unsafe extern "C" fn open_fn(
	user_data: *mut c_void,
	uri: *mut c_char,
	info: *mut StreamInfo,
) -> c_int {
	let core = &*(user_data as *const Core);
	let Ok(uri) = CStr::from_ptr(uri).to_str() else {
		return ERROR_LOADING_FAILED;
	};
	let playing = core.playing.lock().unwrap();
	let Some(playing) = playing.as_ref().filter(|playing| playing.uri() == uri) else {
		return ERROR_LOADING_FAILED;
	};
	let source = Box::new(Source {
		bridge: core.bridge.clone(),
		session_id: playing.session_id.clone(),
		size: playing.size,
		position: AtomicU64::new(0),
		cancelled: AtomicBool::new(false),
		seeking: core.seeking.clone(),
	});
	*info = StreamInfo {
		cookie: Box::into_raw(source) as *mut c_void,
		read_fn: Some(read_fn),
		seek_fn: Some(seek_fn),
		size_fn: Some(size_fn),
		close_fn: Some(close_fn),
		cancel_fn: Some(cancel_fn),
	};
	0
}

struct Playing {
	session_id: String,
	size: u64,
	/// Where the first load of the file starts, in seconds: where it was left the last time.
	start: Option<f64>,
	reopens: u32,
	/// mpv has started on this file: an end reported before that belongs to the file played before it.
	started: bool,
	/// Since when playing has stood still with nothing to wait for, and where.
	no_picture_since: Option<Instant>,
	stood_at: f64,
	/// The graphics card gave no picture for this file and the processor decodes it.
	software: bool,
}

impl Playing {
	fn uri(&self) -> String {
		format!("{PROTOCOL}://{}", self.session_id)
	}
}

#[derive(Default)]
struct SeekState {
	/// The latest seek the page asked for.
	asked: u64,
	/// The latest seek mpv answered.
	answered: u64,
	/// A seek mpv has yet to restart playback after, and when it was asked.
	waiting: Option<(u64, Instant)>,
	/// The seek the stream's reads were released for.
	released: u64,
	/// Where the latest seek goes, in seconds.
	target: f64,
}

/// mpv does not cancel a read when the user seeks: a read that waits for a download of the old
/// position would hold the seek back until that download ends. A seek mpv can serve from its cache
/// restarts playback at once and nothing is done. One that has not restarted in time waits behind
/// the read, so the read is released and, until mpv moves the stream or restarts, later reads may
/// not wait for a download either.
impl SeekState {
	/// The page asks for a seek; its number goes to mpv with the command.
	fn ask(&mut self, now: Instant, target: f64, seeking: &Seeking) -> u64 {
		self.asked += 1;
		self.target = target;
		seeking.moved.store(false, Ordering::SeqCst);
		self.waiting = Some((self.asked, now));
		self.asked
	}

	/// Called all the time: releases the reads once a seek mpv took has waited too long.
	fn watch(&mut self, now: Instant, seeking: &Seeking) {
		if let Some((asked, at)) = self.waiting {
			if self.answered >= asked && now.duration_since(at) >= SEEK_RESTART_WAIT {
				self.waiting = None;
				// mpv is past the old position already: what it waits for is the new one.
				if seeking.moved.load(Ordering::SeqCst) {
					return;
				}
				self.released = asked;
				trace!("seek {asked} waits behind a read: reads released");
				seeking.pending.store(true, Ordering::SeqCst);
				seeking.generation.fetch_add(1, Ordering::SeqCst);
			}
		}
	}

	/// mpv answered a seek command; one it refused has nothing to wait for.
	fn answered(&mut self, id: u64, failed: bool, seeking: &Seeking) {
		self.answered = self.answered.max(id);
		if failed {
			if self.waiting.is_some_and(|(asked, _)| asked == id) {
				self.waiting = None;
			}
			if self.released == id {
				seeking.pending.store(false, Ordering::SeqCst);
			}
		}
	}

	/// Playback restarted. The event does not say after which seek, so it counts only once mpv
	/// has answered the latest one.
	fn restarted(&mut self, seeking: &Seeking) {
		if self.answered != self.asked {
			return;
		}
		if self.waiting.is_some_and(|(asked, _)| asked == self.asked) {
			self.waiting = None;
		}
		if self.released == self.asked {
			seeking.pending.store(false, Ordering::SeqCst);
		}
	}
}

/// libmpv and what the player keeps beside it. Lives from the first played file to the app's end.
pub struct Core {
	pub api: Api,
	pub mpv: Handle,
	app: tauri::AppHandle,
	bridge: BackendBridge,
	playing: Mutex<Option<Playing>>,
	/// mpv has where to draw: a file loaded earlier would play without a picture.
	ready: AtomicBool,
	seeking: Arc<Seeking>,
	seek: Mutex<SeekState>,
}

// libmpv's client API may be called from any thread.
unsafe impl Send for Core {}
unsafe impl Sync for Core {}

fn text(value: &str) -> CString {
	CString::new(value.replace('\0', "")).expect("no NUL left")
}

impl Core {
	pub fn option(&self, name: &str, value: &str) {
		unsafe { (self.api.set_option_string)(self.mpv, text(name).as_ptr(), text(value).as_ptr()) };
	}

	fn property(&self, name: &str) -> Option<String> {
		unsafe {
			let value = (self.api.get_property_string)(self.mpv, text(name).as_ptr());
			if value.is_null() {
				return None;
			}
			let owned = CStr::from_ptr(value).to_string_lossy().into_owned();
			(self.api.free)(value as *mut c_void);
			Some(owned)
		}
	}

	pub fn set_property(&self, name: &str, value: &str) -> c_int {
		unsafe { (self.api.set_property_string)(self.mpv, text(name).as_ptr(), text(value).as_ptr()) }
	}

	/// Send a command without waiting for mpv: the caller is the window's own thread.
	fn command(&self, id: u64, arguments: &[&str]) -> c_int {
		let owned: Vec<CString> = arguments.iter().map(|argument| text(argument)).collect();
		let mut pointers: Vec<*const c_char> = owned.iter().map(|argument| argument.as_ptr()).collect();
		pointers.push(std::ptr::null());
		unsafe { (self.api.command_async)(self.mpv, id, pointers.as_mut_ptr()) }
	}

	/// The place mpv draws into exists; the file asked for meanwhile is loaded now.
	pub fn view_ready(&self) {
		self.ready.store(true, Ordering::SeqCst);
		self.load(None);
	}

	fn load(&self, start: Option<f64>) {
		let (uri, start) = {
			let mut playing = self.playing.lock().unwrap();
			let Some(playing) = playing.as_mut() else {
				return;
			};
			playing.started = false;
			// The place the file was left at counts once; a later load says itself where it goes on.
			(playing.uri(), start.or(playing.start.take()))
		};
		// The numbers of the seeks go on: an answer to a seek of the file before must not pass for
		// an answer to one of this file.
		{
			let mut seek = self.seek.lock().unwrap();
			seek.waiting = None;
			seek.released = 0;
		}
		self.seeking.pending.store(false, Ordering::SeqCst);
		self.seeking.cut.store(false, Ordering::SeqCst);
		match start {
			Some(start) => self.command(
				0,
				&[
					"loadfile",
					&uri,
					"replace",
					"-1",
					&format!("start={start:.3}"),
				],
			),
			None => self.command(0, &["loadfile", &uri]),
		};
	}

	fn seek(&self, seconds: f64) {
		let asked = self
			.seek
			.lock()
			.unwrap()
			.ask(Instant::now(), seconds, &self.seeking);
		trace!("seek {asked} to {seconds:.1} s asked");
		if self.command(asked, &["seek", &format!("{seconds:.3}"), "absolute"]) < 0 {
			self
				.seek
				.lock()
				.unwrap()
				.answered(asked, true, &self.seeking);
		}
	}

	fn number(&self, name: &str) -> Option<f64> {
		self.property(name)?.parse().ok()
	}

	fn flag(&self, name: &str) -> bool {
		self.property(name).as_deref() == Some("yes")
	}

	/// A read released for a seek returns an error, which mpv takes for the end of the file. When
	/// the seek then never moved the stream, the file "ends" far from its end: it is opened again
	/// where it stopped instead of being left there.
	fn reopen_if_cut_short(&self, position: f64, duration: f64) -> bool {
		// Only an end that follows a released read: a file whose length was guessed wrong ends
		// early for real, and opening it again would end it again, for ever.
		if !self.seeking.cut.swap(false, Ordering::SeqCst) || position >= duration - 1.5 {
			return false;
		}
		{
			let mut playing = self.playing.lock().unwrap();
			let Some(playing) = playing
				.as_mut()
				.filter(|playing| playing.reopens < MAX_REOPENS)
			else {
				return false;
			};
			playing.reopens += 1;
		}
		// The seek that released the read is what the user wants to see.
		let target = self.seek.lock().unwrap().target;
		self.load(Some(if target < duration { target } else { position }));
		true
	}

	fn report(&self) {
		let Some(session_id) = self
			.playing
			.lock()
			.unwrap()
			.as_ref()
			.map(|playing| playing.session_id.clone())
		else {
			return;
		};
		let position = self.number("time-pos");
		let duration = self.number("duration");
		let ended = self.flag("eof-reached");
		if let (true, Some(position), Some(duration)) = (ended, position, duration) {
			if self.reopen_if_cut_short(position, duration) {
				return;
			}
		}
		if position.is_some() && !ended {
			if let Some(playing) = self.playing.lock().unwrap().as_mut() {
				playing.reopens = 0;
			}
		}
		let tracks = self
			.property("track-list")
			.and_then(|json| serde_json::from_str::<serde_json::Value>(&json).ok());
		self.emit(serde_json::json!({
			"type": "state",
			"sessionID": session_id,
			"position": position,
			"duration": duration,
			"paused": self.flag("pause"),
			"buffering": self.flag("paused-for-cache"),
			"ended": ended,
			"hwdec": self.property("hwdec-current"),
			"volume": self.number("volume"),
			"muted": self.flag("mute"),
			"tracks": tracks,
		}));
	}

	fn emit(&self, message: serde_json::Value) {
		let app = self.app.clone();
		let script = format!("window.__LIBERSHARE_PLAYER__?.({message});");
		let _ = self.app.run_on_main_thread(move || {
			if let Some(window) = app
				.get_webview_window("main")
				.filter(|window| require_main(window).is_ok())
			{
				let _ = window.eval(script);
			}
		});
	}

	fn events(self: Arc<Self>) {
		let mut changed = false;
		let mut reported = Instant::now();
		let mut watched = Instant::now();
		loop {
			let event = unsafe { &*(self.api.wait_event)(self.mpv, 0.05) };
			match event.id {
				EVENT_SHUTDOWN => return,
				EVENT_COMMAND_REPLY if event.reply_userdata != 0 => {
					self
						.seek
						.lock()
						.unwrap()
						.answered(event.reply_userdata, event.error < 0, &self.seeking)
				}
				EVENT_PLAYBACK_RESTART => {
					trace!("playback restarted");
					self.seek.lock().unwrap().restarted(&self.seeking);
					changed = true;
				}
				EVENT_PROPERTY_CHANGE => changed = true,
				EVENT_START_FILE => {
					if let Some(playing) = self.playing.lock().unwrap().as_mut() {
						playing.started = true;
					}
				}
				EVENT_END_FILE => {
					let end = unsafe { &*(event.data as *const EndFile) };
					trace!("end of file: reason {} error {}", end.reason, end.error);
					let mut playing = self.playing.lock().unwrap();
					if end.reason == END_FILE_ERROR && playing.as_ref().is_some_and(|playing| playing.started) {
						eprintln!(
							"[player] the file could not be played: mpv error {}",
							end.error
						);
						if let Some(playing) = playing.take() {
							// A file with sound only cannot play without a sound device; a film goes on silent.
							let reason = if end.error == ERROR_AO_INIT_FAILED {
								"noSound"
							} else {
								"file"
							};
							self.emit(
								serde_json::json!({ "type": "failed", "sessionID": playing.session_id, "reason": reason }),
							);
						}
					}
				}
				_ => {}
			}
			self
				.seek
				.lock()
				.unwrap()
				.watch(Instant::now(), &self.seeking);
			if watched.elapsed() >= PICTURE_CHECK {
				watched = Instant::now();
				self.watch_picture();
			}
			if changed && reported.elapsed() >= REPORT_INTERVAL {
				changed = false;
				reported = Instant::now();
				self.report();
			}
		}
	}

	/// The picture is decoded by the graphics card where it can be; each list is tried in order.
	/// Set again for every file, because a file the card could not decode switches it off.
	fn choose_decoding(&self) {
		let ways = if cfg!(windows) {
			"d3d11va,nvdec-copy,d3d12va-copy,vulkan-copy"
		} else if cfg!(target_os = "macos") {
			"videotoolbox"
		} else {
			"rkmpp,vaapi,nvdec,vaapi-copy,nvdec-copy,vulkan-copy"
		};
		self.set_property("hwdec", ways);
		// A Rockchip decoder hands over 10-bit frames the graphics driver cannot show (a black
		// picture); its own converter between the two makes them showable and keeps the 10 bits.
		let rockchip = self
			.property("decoder-list")
			.is_some_and(|decoders| decoders.contains("_rkmpp"));
		self.set_property(
			"vf",
			if rockchip {
				"lavfi=[scale_rkrga=force_yuv=auto]"
			} else {
				""
			},
		);
	}

	/// A hardware decoder that takes a stream it cannot decode gives neither a picture nor an error
	/// (measured: 12-bit and 4:4:4 HEVC on RK3588): it swallows the whole file and playing stands
	/// still. A file with a picture that stands still for a while although nothing is paused, nothing
	/// is being waited for from the backend and the end was not reached is decoded by the processor
	/// instead.
	fn watch_picture(&self) {
		let position = self.number("time-pos").unwrap_or(0.0);
		let idle = self.property("vid").is_some_and(|track| track != "no")
			&& !self.flag("pause")
			&& !self.flag("paused-for-cache")
			&& !self.flag("eof-reached")
			&& self.seeking.reading.load(Ordering::SeqCst) == 0;
		{
			let mut playing = self.playing.lock().unwrap();
			let Some(playing) = playing.as_mut().filter(|playing| !playing.software) else {
				return;
			};
			if !idle || position != playing.stood_at {
				playing.stood_at = position;
				playing.no_picture_since = None;
				return;
			}
			if playing
				.no_picture_since
				.get_or_insert_with(Instant::now)
				.elapsed()
				< NO_PICTURE_WAIT
			{
				return;
			}
			playing.software = true;
		}
		trace!("playing stands still at {position:.1} s with nothing to wait for: the processor decodes");
		self.set_property("hwdec", "no");
		self.set_property("vf", "");
		self.load(Some(self.number("time-pos").unwrap_or(0.0)));
	}

	fn create(
		app: &tauri::AppHandle,
		bridge: &BackendBridge,
		window: &WebviewWindow,
	) -> Result<Arc<Self>, String> {
		let api = load_api(app)?;
		let mpv = unsafe { (api.create)() };
		if mpv.is_null() {
			return Err("mpv_create failed".into());
		}
		TRACE.store(
			std::env::var_os("LIBERSHARE_PLAYER_TRACE").is_some(),
			Ordering::Relaxed,
		);
		let core = Arc::new(Self {
			api,
			mpv,
			app: app.clone(),
			bridge: bridge.clone(),
			playing: Mutex::new(None),
			ready: AtomicBool::new(false),
			seeking: Arc::default(),
			seek: Mutex::default(),
		});
		// Nothing but the opened stream: no configuration, scripts, network helpers, or files beside it.
		for (name, value) in [
			("config", "no"),
			("load-scripts", "no"),
			("ytdl", "no"),
			("access-references", "no"),
			("autoload-files", "no"),
			("sub-auto", "no"),
			("audio-file-auto", "no"),
			("cover-art-auto", "no"),
			("load-auto-profiles", "no"),
			("input-default-bindings", "no"),
			("input-vo-keyboard", "no"),
			("input-cursor", "no"),
			("osc", "no"),
			("terminal", "no"),
			("idle", "yes"),
			("force-window", "no"),
			("keep-open", "yes"),
			("demuxer-max-bytes", "32MiB"),
			("demuxer-max-back-bytes", "16MiB"),
		] {
			core.option(name, value);
		}
		core.option("hwdec-codecs", "all");
		// For finding out why something does not play: mpv writes its own log where it is told to.
		if let Some(log) = std::env::var_os("LIBERSHARE_PLAYER_LOG") {
			core.option("log-file", &log.to_string_lossy());
		}
		view::before_start(window, &core)?;
		let started = unsafe { (core.api.initialize)(core.mpv) };
		if started < 0 {
			unsafe { (core.api.terminate_destroy)(core.mpv) };
			return Err(format!("mpv_initialize failed: {started}"));
		}
		// The stream callbacks keep this pointer for as long as mpv lives, which is as long as the app does.
		let user_data = Arc::into_raw(core.clone()) as *mut c_void;
		unsafe { (core.api.stream_cb_add_ro)(core.mpv, text(PROTOCOL).as_ptr(), user_data, open_fn) };
		for name in [
			"time-pos",
			"duration",
			"pause",
			"paused-for-cache",
			"eof-reached",
			"hwdec-current",
			"volume",
			"mute",
			"track-list",
		] {
			unsafe { (core.api.observe_property)(core.mpv, 0, text(name).as_ptr(), 0) };
		}
		view::after_start(window, &core)?;
		let events = core.clone();
		std::thread::spawn(move || events.events());
		Ok(core)
	}
}

/// The player of the app: created with the app, libmpv itself when something is played first.
pub struct Player {
	bridge: BackendBridge,
	core: Mutex<Option<Result<Arc<Core>, String>>>,
}

impl Player {
	pub fn new(bridge: BackendBridge) -> Self {
		Self {
			bridge,
			core: Mutex::new(None),
		}
	}

	fn core(&self, window: &WebviewWindow) -> Result<Arc<Core>, String> {
		self
			.core
			.lock()
			.unwrap()
			.get_or_insert_with(|| {
				Core::create(window.app_handle(), &self.bridge, window)
					.inspect_err(|error| eprintln!("[player] could not start: {error}"))
			})
			.clone()
	}

	fn started(&self) -> Option<Arc<Core>> {
		self
			.core
			.lock()
			.unwrap()
			.as_ref()
			.and_then(|core| core.clone().ok())
	}
}

/// What mpv is told for a track remembered from the last time: its number, `no` for 0 (subtitles
/// off), or the file's own choice when nothing is remembered.
fn track_choice(remembered: Option<u32>) -> String {
	match remembered {
		None => "auto".into(),
		Some(0) => "no".into(),
		Some(number) => number.to_string(),
	}
}

/// Play a media session opened by the page. `size` is the file's size the session reported;
/// `start`, `audio` and `subtitles` are what was remembered when the file was played before.
#[tauri::command]
pub fn player_open(
	window: WebviewWindow,
	player: tauri::State<'_, Player>,
	session_id: String,
	size: u64,
	start: Option<f64>,
	audio: Option<u32>,
	subtitles: Option<u32>,
) -> Result<(), String> {
	require_main(&window)?;
	if session_id.is_empty()
		|| !session_id
			.bytes()
			.all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
		|| start.is_some_and(|start| !start.is_finite() || start < 0.0)
		|| audio == Some(0)
	{
		return Err("INVALID_INPUT_TYPE".into());
	}
	let core = player.core(&window)?;
	*core.playing.lock().unwrap() = Some(Playing {
		session_id,
		size,
		start,
		reopens: 0,
		started: false,
		no_picture_since: None,
		stood_at: 0.0,
		software: false,
	});
	core.set_property("pause", "no");
	// Set for every file: a track chosen in the file before would otherwise be taken in this one too.
	core.set_property("aid", &track_choice(audio));
	core.set_property("sid", &track_choice(subtitles));
	core.choose_decoding();
	if core.ready.load(Ordering::SeqCst) {
		core.load(None);
	}
	Ok(())
}

#[tauri::command]
pub fn player_seek(
	window: WebviewWindow,
	player: tauri::State<'_, Player>,
	seconds: f64,
) -> Result<(), String> {
	require_main(&window)?;
	if let Some(core) = player
		.started()
		.filter(|_| seconds.is_finite() && seconds >= 0.0)
	{
		core.seek(seconds);
	}
	Ok(())
}

/// Change one of the few things the controls may change; the value is checked by mpv.
#[tauri::command]
pub fn player_set(
	window: WebviewWindow,
	player: tauri::State<'_, Player>,
	name: String,
	value: String,
) -> Result<(), String> {
	require_main(&window)?;
	if !["pause", "volume", "mute", "aid", "sid"].contains(&name.as_str()) {
		return Err("INVALID_INPUT_TYPE".into());
	}
	match player.started() {
		Some(core) if core.set_property(&name, &value) < 0 => Err("INVALID_INPUT_TYPE".into()),
		_ => Ok(()),
	}
}

#[tauri::command]
pub fn player_close(window: WebviewWindow, player: tauri::State<'_, Player>) -> Result<(), String> {
	require_main(&window)?;
	if let Some(core) = player.started() {
		*core.playing.lock().unwrap() = None;
		core.command(0, &["stop"]);
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn pending(seeking: &Seeking) -> bool {
		seeking.pending.load(Ordering::SeqCst)
	}

	fn generation(seeking: &Seeking) -> u64 {
		seeking.generation.load(Ordering::SeqCst)
	}

	#[test]
	fn a_remembered_track_is_asked_for_by_number_and_nothing_remembered_leaves_the_choice_to_the_file()
	{
		assert_eq!(track_choice(None), "auto");
		assert_eq!(track_choice(Some(0)), "no");
		assert_eq!(track_choice(Some(3)), "3");
	}

	#[test]
	fn a_seek_served_from_the_cache_leaves_the_reads_alone() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let asked = seek.ask(start, 1.0, &seeking);
		seek.answered(asked, false, &seeking);
		seek.restarted(&seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 3, &seeking);
		assert!(!pending(&seeking));
		assert_eq!(generation(&seeking), 0);
	}

	#[test]
	fn a_seek_that_waits_behind_a_read_releases_it_until_playback_restarts() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let asked = seek.ask(start, 1.0, &seeking);
		seek.answered(asked, false, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT / 2, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (false, 0));
		seek.watch(start + SEEK_RESTART_WAIT, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (true, 1));
		// Released once: the same seek does not release again.
		seek.watch(start + SEEK_RESTART_WAIT * 2, &seeking);
		assert_eq!(generation(&seeking), 1);
		seek.restarted(&seeking);
		assert!(!pending(&seeking));
	}

	#[test]
	fn a_seek_after_which_mpv_moved_the_stream_keeps_its_reads() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let asked = seek.ask(start, 1.0, &seeking);
		seek.answered(asked, false, &seeking);
		// mpv went for the index at the end of the file and waits there for its download.
		seeking.moved.store(true, Ordering::SeqCst);
		seek.watch(start + SEEK_RESTART_WAIT * 10, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (false, 0));
		// The next seek starts from a stream that has not moved for it yet.
		let next = seek.ask(start + SEEK_RESTART_WAIT * 20, 2.0, &seeking);
		seek.answered(next, false, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 30, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (true, 1));
	}

	#[test]
	fn a_seek_mpv_has_not_answered_yet_releases_nothing() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		seek.ask(start, 1.0, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 5, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (false, 0));
	}

	#[test]
	fn a_restart_of_an_earlier_seek_does_not_settle_the_latest_one() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let first = seek.ask(start, 1.0, &seeking);
		let second = seek.ask(start + Duration::from_millis(50), 2.0, &seeking);
		seek.answered(first, false, &seeking);
		// This restart belongs to the first seek; the second is still on its way.
		seek.restarted(&seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 2, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (false, 0));
		seek.answered(second, false, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 2, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (true, 1));
		seek.restarted(&seeking);
		assert!(!pending(&seeking));
	}

	#[test]
	fn a_refused_seek_waits_for_nothing() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let asked = seek.ask(start, 1.0, &seeking);
		seek.answered(asked, true, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT * 2, &seeking);
		assert_eq!((pending(&seeking), generation(&seeking)), (false, 0));
	}

	#[test]
	fn a_seek_refused_after_the_reads_were_released_lets_them_wait_again() {
		let (mut seek, seeking, start) = (SeekState::default(), Seeking::default(), Instant::now());
		let asked = seek.ask(start, 1.0, &seeking);
		seek.answered(asked, false, &seeking);
		seek.watch(start + SEEK_RESTART_WAIT, &seeking);
		assert!(pending(&seeking));
		seek.answered(asked, true, &seeking);
		assert!(!pending(&seeking));
	}
}
