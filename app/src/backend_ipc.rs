use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{self, BufRead, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager, WebviewWindow};

const MAX_PAYLOAD: usize = 128 * 1024 * 1024;
const MAX_BODY: usize = MAX_PAYLOAD + 5;
const MAX_QUEUED: usize = 32;
/// Version of the pipe's framing, which the backend names when it is ready.
const VERSION: u8 = 2;
/// The most payload one piece on the pipe carries. A longer frame goes in several pieces, and
/// pieces of other frames may come between them.
const FRAGMENT: usize = 256 * 1024;
/// Set in the kind byte of a piece that is not the last one of its frame.
const MORE: u8 = 0x80;
/// Frames that may be under way at once from the backend; it needs two.
const MAX_UNFINISHED: usize = 4;
const ACK_TIMEOUT: Duration = Duration::from_secs(15);
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const EXIT_TIMEOUT: Duration = Duration::from_secs(35);
const READY: u8 = 1;
const OPEN: u8 = 2;
const OPENED: u8 = 3;
const TEXT: u8 = 4;
const BINARY: u8 = 5;
const CLOSE: u8 = 6;
/// The backend asks the app for work only this process may do; the session field is the request id.
#[cfg(target_os = "macos")]
const HOST_REQUEST: u8 = 7;
const HOST_REPLY: u8 = 8;
/// The player asks for bytes of a media session; the session field is the id of the read.
const MEDIA_READ: u8 = 9;
/// The answer to a read: one status byte, 0 with the bytes (none at the end of the file) or 1 with an error code.
const MEDIA_DATA: u8 = 10;
/// The player gave up a read that still waits.
const MEDIA_CANCEL: u8 = 11;
/// How often a waiting read looks at whether its player still wants it.
const MEDIA_POLL: Duration = Duration::from_millis(50);

type Completion = mpsc::Sender<Result<(), &'static str>>;

struct WriteJob {
	body: Vec<u8>,
	done: Option<Completion>,
}

struct Session {
	id: u32,
	open_sent: bool,
	opened: bool,
	next_sequence: u32,
	pending: BTreeMap<u32, (usize, Instant)>,
	pending_bytes: usize,
}

#[derive(Default)]
struct BridgeState {
	ready: bool,
	exited: bool,
	failed: bool,
	shutdown: Option<Instant>,
	finalizing: bool,
	exit_code: i32,
	next_session: u32,
	session: Option<Session>,
	queue: VecDeque<WriteJob>,
	queued_bytes: usize,
	queued_frames: usize,
	next_read: u32,
	/// Reads of the player: `None` until the backend answers.
	reads: HashMap<u32, Option<Result<Vec<u8>, String>>>,
}

impl BridgeState {
	fn check_running(&self) -> Result<(), &'static str> {
		if self.exited || self.failed {
			Err("BACKEND_FAILED")
		} else if self.shutdown.is_some() {
			Err("BACKEND_CLOSING")
		} else if !self.ready {
			Err("BACKEND_STARTING")
		} else {
			Ok(())
		}
	}

	fn queue_control(&mut self, kind: u8, session: u32, done: Option<Completion>) {
		let mut body = vec![kind];
		body.extend_from_slice(&session.to_be_bytes());
		self.queued_bytes += body.len();
		self.queued_frames += 1;
		self.queue.push_back(WriteJob { body, done });
	}

	fn invalidate(&mut self, notify_backend: bool) -> Option<u32> {
		let old = self.session.take()?;
		let mut kept = VecDeque::new();
		while let Some(job) = self.queue.pop_front() {
			// The id of a host reply or of a media read is unrelated to window sessions.
			if !matches!(job.body[0], HOST_REPLY | MEDIA_READ | MEDIA_CANCEL)
				&& frame_session(&job.body) == old.id
			{
				self.queued_bytes -= job.body.len();
				self.queued_frames -= 1;
				if let Some(done) = job.done {
					let _ = done.send(Err("IPC_SESSION_CLOSED"));
				}
			} else {
				kept.push_back(job);
			}
		}
		self.queue = kept;
		if notify_backend && old.open_sent && !self.exited && !self.failed {
			self.queue_control(CLOSE, old.id, None);
		}
		Some(old.id)
	}

	fn fail_queued(&mut self) {
		while let Some(job) = self.queue.pop_front() {
			self.queued_bytes -= job.body.len();
			self.queued_frames -= 1;
			if let Some(done) = job.done {
				let _ = done.send(Err("BACKEND_FAILED"));
			}
		}
	}

	fn enqueue_data(&mut self, body: &[u8], done: Completion) -> Result<(), &'static str> {
		self.check_running()?;
		if !(5..=MAX_BODY).contains(&body.len()) || !matches!(body[0], TEXT | BINARY) {
			return Err("IPC_INVALID_FRAME");
		}
		if body[0] == TEXT && std::str::from_utf8(&body[5..]).is_err() {
			return Err("IPC_INVALID_FRAME");
		}
		let id = frame_session(body);
		if !self
			.session
			.as_ref()
			.is_some_and(|s| s.id == id && s.opened)
		{
			return Err("IPC_SESSION_CLOSED");
		}
		if self.queued_frames >= MAX_QUEUED || self.queued_bytes + body.len() > MAX_BODY {
			return Err("IPC_BACKPRESSURE");
		}
		self.queued_bytes += body.len();
		self.queued_frames += 1;
		self.queue.push_back(WriteJob {
			body: body.to_vec(),
			done: Some(done),
		});
		Ok(())
	}

	#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
	fn queue_host_reply(&mut self, id: u32, reply: &[u8]) {
		if self.exited || self.failed {
			return;
		}
		let mut body = vec![HOST_REPLY];
		body.extend_from_slice(&id.to_be_bytes());
		body.extend_from_slice(reply);
		self.queued_bytes += body.len();
		self.queued_frames += 1;
		self.queue.push_back(WriteJob { body, done: None });
	}

	fn queue_media(&mut self, kind: u8, id: u32, payload: &[u8]) {
		let mut body = vec![kind];
		body.extend_from_slice(&id.to_be_bytes());
		body.extend_from_slice(payload);
		self.queued_bytes += body.len();
		self.queued_frames += 1;
		self.queue.push_back(WriteJob { body, done: None });
	}

	/// Start a read of the player and return its id.
	fn start_read(&mut self, request: &str) -> Result<u32, &'static str> {
		self.check_running()?;
		self.next_read = self.next_read.wrapping_add(1).max(1);
		let id = self.next_read;
		self.reads.insert(id, None);
		self.queue_media(MEDIA_READ, id, request.as_bytes());
		Ok(id)
	}

	/// Keep the answer of a read that still waits; an answer nobody waits for is dropped.
	fn answer_read(&mut self, id: u32, status: u8, data: &[u8]) {
		if let Some(slot) = self.reads.get_mut(&id) {
			*slot = Some(if status == 0 {
				Ok(data.to_vec())
			} else {
				Err(String::from_utf8_lossy(data).into_owned())
			});
		}
	}

	fn acknowledge(&mut self, id: u32, sequence: u32) {
		if let Some(current) = self.session.as_mut().filter(|s| s.id == id) {
			if let Some((bytes, _)) = current.pending.remove(&sequence) {
				current.pending_bytes -= bytes;
			}
		}
	}

	/// The frame to write a piece of next, and how much of its payload is out. What the player
	/// asks goes first: it passes between the pieces of the long frame under way (`current`)
	/// instead of waiting behind all of it.
	fn next_write(&mut self, current: &mut Option<(WriteJob, usize)>) -> Option<(WriteJob, usize)> {
		let asked = |job: &WriteJob| matches!(job.body[0], MEDIA_READ | MEDIA_CANCEL);
		if let Some(index) = self.queue.iter().position(asked) {
			return self.queue.remove(index).map(|job| (job, 0));
		}
		if current.is_some() {
			return current.take();
		}
		let job = self.queue.pop_front()?;
		if job.body[0] == OPEN {
			let id = frame_session(&job.body);
			if let Some(session) = self.session.as_mut().filter(|s| s.id == id) {
				session.open_sent = true;
			}
		}
		Some((job, 0))
	}
}

struct Inner {
	app: tauri::AppHandle,
	state: Mutex<BridgeState>,
	changed: Condvar,
	child: Mutex<Child>,
}

#[derive(Clone)]
pub struct BackendBridge(Arc<Inner>);

fn frame_session(body: &[u8]) -> u32 {
	u32::from_be_bytes(body[1..5].try_into().expect("validated frame header"))
}

fn read_frame(reader: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
	let mut prefix = [0u8; 4];
	loop {
		match reader.read(&mut prefix[..1]) {
			Ok(0) => return Ok(None),
			Ok(_) => break,
			Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
			Err(error) => return Err(error),
		}
	}
	reader.read_exact(&mut prefix[1..])?;
	let length = u32::from_be_bytes(prefix) as usize;
	if !(5..=5 + FRAGMENT).contains(&length) {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"invalid IPC frame length",
		));
	}
	let mut body = vec![0; length];
	reader.read_exact(&mut body)?;
	Ok(Some(body))
}

/// Puts a piece read from the pipe to the frame it belongs to and gives the frame out once its
/// last piece is in. Pieces of different frames may alternate.
fn join_piece(
	unfinished: &mut HashMap<(u8, u32), Vec<u8>>,
	mut piece: Vec<u8>,
) -> io::Result<Option<Vec<u8>>> {
	let more = piece[0] & MORE != 0;
	piece[0] &= !MORE;
	let key = (piece[0], frame_session(&piece));
	let body = match unfinished.remove(&key) {
		Some(mut body) => {
			body.extend_from_slice(&piece[5..]);
			body
		}
		None => piece,
	};
	if body.len() > MAX_BODY || (more && unfinished.len() >= MAX_UNFINISHED) {
		return Err(io::Error::new(
			io::ErrorKind::InvalidData,
			"invalid IPC frame pieces",
		));
	}
	if more {
		unfinished.insert(key, body);
		return Ok(None);
	}
	Ok(Some(body))
}

/// Writes the piece of a frame that starts at `offset` of its payload and returns where the next
/// piece starts: the length of the payload after the last one.
fn write_piece(writer: &mut impl Write, body: &[u8], offset: usize) -> io::Result<usize> {
	let payload = &body[5..];
	let end = payload.len().min(offset + FRAGMENT);
	let mut piece = Vec::with_capacity(9 + end - offset);
	piece.extend_from_slice(&((5 + end - offset) as u32).to_be_bytes());
	piece.push(body[0] | if end < payload.len() { MORE } else { 0 });
	piece.extend_from_slice(&body[1..5]);
	piece.extend_from_slice(&payload[offset..end]);
	writer.write_all(&piece)?;
	Ok(end)
}

pub fn is_app_url(url: &tauri::Url) -> bool {
	let local = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
		|| (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"));
	local
		&& matches!(url.path(), "" | "/" | "/index.html")
		&& url.username().is_empty()
		&& url.password().is_none()
		&& url.port().is_none()
}

pub fn require_main(window: &WebviewWindow) -> Result<(), String> {
	if window.label() != "main" || !window.url().map(|url| is_app_url(&url)).unwrap_or(false) {
		return Err("IPC_NOT_ALLOWED".into());
	}
	Ok(())
}

impl BackendBridge {
	pub fn spawn(app: tauri::AppHandle, command: &mut Command, debug: bool) -> io::Result<Self> {
		command
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		let mut child = command.spawn()?;
		let stdin = child.stdin.take().expect("piped stdin");
		let stdout = child.stdout.take().expect("piped stdout");
		let stderr = child.stderr.take().expect("piped stderr");
		let bridge = Self(Arc::new(Inner {
			app,
			state: Mutex::new(BridgeState::default()),
			changed: Condvar::new(),
			child: Mutex::new(child),
		}));
		let writer = bridge.clone();
		std::thread::spawn(move || writer.write_loop(stdin));
		let reader = bridge.clone();
		std::thread::spawn(move || reader.read_loop(stdout));
		let supervisor = bridge.clone();
		std::thread::spawn(move || supervisor.supervise());
		let logs = bridge.clone();
		std::thread::spawn(move || {
			let mut reader = io::BufReader::new(stderr);
			let mut line = Vec::new();
			loop {
				let Ok(buffer) = reader.fill_buf() else { break };
				if buffer.is_empty() {
					break;
				}
				let length = buffer
					.iter()
					.position(|byte| *byte == b'\n')
					.map_or(buffer.len(), |i| i + 1);
				let end = buffer[length - 1] == b'\n';
				let keep = length.min(16 * 1024 - line.len());
				line.extend_from_slice(&buffer[..keep]);
				reader.consume(length);
				if end {
					if debug && !logs.0.state.lock().unwrap().finalizing {
						let _ = logs.0.app.emit_to(
							"debug",
							"backend-stderr",
							String::from_utf8_lossy(&line).trim_end(),
						);
					}
					line.clear();
				}
			}
		});
		Ok(bridge)
	}

	fn callback(&self, session: u32, sequence: u32, data: Option<&str>) -> Result<(), ()> {
		if self.0.state.lock().unwrap().finalizing {
			return Ok(());
		}
		let envelope = match data {
			Some(data) => {
				serde_json::json!({ "session": session, "sequence": sequence, "type": "message", "data": data })
			}
			None => serde_json::json!({ "session": session, "sequence": sequence, "type": "closed" }),
		};
		let argument = serde_json::to_string(&envelope).map_err(|_| ())?;
		// Native eval targets this WebView directly; Tauri event targets and channel caches
		// are not an isolation boundary between the main and debug WebViews.
		// URL inspection must run on the UI thread so shutdown never waits on a
		// worker that is itself waiting for the event loop.
		let bridge = self.clone();
		self
			.0
			.app
			.run_on_main_thread(move || {
				if bridge.0.state.lock().unwrap().finalizing {
					return;
				}
				let delivered = bridge
					.0
					.app
					.get_webview_window("main")
					.is_some_and(|window| {
						require_main(&window).is_ok()
							&& window
								.eval(format!("window.__LIBERSHARE_IPC_RECEIVE__?.({argument});"))
								.is_ok()
					});
				if !delivered {
					bridge.close_session(session);
				}
			})
			.map_err(|_| ())
	}

	pub fn invalidate(&self) {
		let old = self.0.state.lock().unwrap().invalidate(true);
		self.0.changed.notify_all();
		if let Some(old) = old {
			let _ = self.callback(old, 0, None);
		}
	}

	fn close_session(&self, id: u32) {
		let old = {
			let mut state = self.0.state.lock().unwrap();
			if state.session.as_ref().is_some_and(|s| s.id == id) {
				state.invalidate(true)
			} else {
				None
			}
		};
		self.0.changed.notify_all();
		if let Some(old) = old {
			let _ = self.callback(old, 0, None);
		}
	}

	fn fatal(&self) {
		let old = {
			let mut state = self.0.state.lock().unwrap();
			state.failed = true;
			state.ready = false;
			let old = state.invalidate(false);
			state.fail_queued();
			old
		};
		self.0.changed.notify_all();
		if let Some(old) = old {
			let _ = self.callback(old, 0, None);
		}
		let _ = self.0.child.lock().unwrap().kill();
	}

	/// The end of a frame's way out: its place in the queue's limits is free and its sender learns how it went.
	fn written(&self, job: WriteJob, sent: bool) {
		{
			let mut state = self.0.state.lock().unwrap();
			state.queued_bytes -= job.body.len();
			state.queued_frames -= 1;
		}
		if let Some(done) = job.done {
			let _ = done.send(if sent { Ok(()) } else { Err("BACKEND_FAILED") });
		}
		self.0.changed.notify_all();
	}

	fn write_loop(&self, mut stdin: std::process::ChildStdin) {
		// The long frame whose pieces are being written, and how much of its payload is out.
		let mut current: Option<(WriteJob, usize)> = None;
		loop {
			let next = {
				let mut state = self.0.state.lock().unwrap();
				while state.queue.is_empty()
					&& current.is_none()
					&& state.shutdown.is_none()
					&& !state.exited
					&& !state.failed
				{
					state = self.0.changed.wait(state).unwrap();
				}
				if state.exited || state.failed {
					None
				} else {
					state.next_write(&mut current)
				}
			};
			let Some((job, offset)) = next else {
				if let Some((job, _)) = current {
					self.written(job, false);
				}
				return;
			};
			let length = job.body.len() - 5;
			let mut end = write_piece(&mut stdin, &job.body, offset);
			// Only a frame of the window is long, and one such frame is under way at a time. What the
			// player asks is a single piece; were it ever longer, it goes out whole before anything else.
			while current.is_some() && matches!(end, Ok(end) if end < length) {
				end = end.and_then(|end| write_piece(&mut stdin, &job.body, end));
			}
			match end {
				Ok(end) if end < length => current = Some((job, end)),
				Ok(_) => self.written(job, true),
				Err(_) => {
					self.written(job, false);
					self.fatal();
					return;
				}
			}
		}
	}

	fn read_loop(&self, mut stdout: std::process::ChildStdout) {
		let mut unfinished = HashMap::new();
		loop {
			let piece = match read_frame(&mut stdout) {
				Ok(Some(piece)) => piece,
				Ok(None) => {
					if self.0.state.lock().unwrap().shutdown.is_none() {
						self.fatal();
					}
					return;
				}
				Err(_) => {
					self.fatal();
					return;
				}
			};
			let body = match join_piece(&mut unfinished, piece) {
				Ok(Some(body)) => body,
				Ok(None) => continue,
				Err(_) => {
					self.fatal();
					return;
				}
			};
			let session = frame_session(&body);
			match body[0] {
				READY if session == 0 && body[5..] == [VERSION] => {
					let mut state = self.0.state.lock().unwrap();
					if state.ready {
						drop(state);
						self.fatal();
						return;
					}
					if state.shutdown.is_none() && !state.failed && !state.exited {
						state.ready = true;
					}
					self.0.changed.notify_all();
				}
				OPENED if session != 0 && body.len() == 5 => {
					let mut state = self.0.state.lock().unwrap();
					if let Some(current) = state
						.session
						.as_mut()
						.filter(|s| s.id == session && s.open_sent)
					{
						current.opened = true;
					}
					self.0.changed.notify_all();
				}
				TEXT if session != 0 => {
					let Ok(text) = std::str::from_utf8(&body[5..]) else {
						self.fatal();
						return;
					};
					self.deliver(session, text);
				}
				#[cfg(target_os = "macos")]
				HOST_REQUEST if session != 0 => {
					let Ok(request) = String::from_utf8(body[5..].to_vec()) else {
						self.fatal();
						return;
					};
					// CoreWLAN blocks for seconds; the pipe keeps flowing meanwhile.
					let bridge = self.clone();
					std::thread::spawn(move || {
						let reply = crate::corewlan::handle(&request);
						bridge
							.0
							.state
							.lock()
							.unwrap()
							.queue_host_reply(session, reply.as_bytes());
						bridge.0.changed.notify_all();
					});
				}
				MEDIA_DATA if session != 0 && body.len() >= 6 && body[5] <= 1 => {
					self
						.0
						.state
						.lock()
						.unwrap()
						.answer_read(session, body[5], &body[6..]);
					self.0.changed.notify_all();
				}
				CLOSE if session != 0 && body.len() == 5 => {
					let old = {
						let mut state = self.0.state.lock().unwrap();
						if state.session.as_ref().is_some_and(|s| s.id == session) {
							state.invalidate(false)
						} else {
							None
						}
					};
					self.0.changed.notify_all();
					if let Some(old) = old {
						let _ = self.callback(old, 0, None);
					}
				}
				_ => {
					self.fatal();
					return;
				}
			}
		}
	}

	fn deliver(&self, id: u32, text: &str) {
		let sequence = {
			let mut state = self.0.state.lock().unwrap();
			loop {
				if state.shutdown.is_some() || state.exited || state.failed {
					return;
				}
				let Some(session) = state.session.as_mut().filter(|s| s.id == id && s.opened) else {
					return;
				};
				if session.pending.len() < MAX_QUEUED && session.pending_bytes + text.len() <= MAX_PAYLOAD {
					let Some(sequence) = session.next_sequence.checked_add(1) else {
						drop(state);
						self.close_session(id);
						return;
					};
					session.next_sequence = sequence;
					session
						.pending
						.insert(sequence, (text.len(), Instant::now()));
					session.pending_bytes += text.len();
					break sequence;
				}
				state = self.0.changed.wait(state).unwrap();
			}
		};
		if self.callback(id, sequence, Some(text)).is_err() {
			self.close_session(id);
		}
	}

	fn supervise(&self) {
		loop {
			let mut outcome = self.0.child.lock().unwrap().try_wait();
			let (force, stale) = {
				let state = self.0.state.lock().unwrap();
				let force = state
					.shutdown
					.is_some_and(|started| started.elapsed() >= EXIT_TIMEOUT);
				let stale = state
					.session
					.as_ref()
					.filter(|s| {
						s.pending
							.values()
							.any(|(_, at)| at.elapsed() >= ACK_TIMEOUT)
					})
					.map(|s| s.id);
				(force, stale)
			};
			if let Some(id) = stale {
				let old = {
					let mut state = self.0.state.lock().unwrap();
					if state.session.as_ref().is_some_and(|s| s.id == id) {
						state.invalidate(true)
					} else {
						None
					}
				};
				self.0.changed.notify_all();
				if let Some(old) = old {
					let _ = self.callback(old, 0, None);
				}
			}
			if force && matches!(outcome, Ok(None)) {
				let mut child = self.0.child.lock().unwrap();
				let _ = child.kill();
				outcome = child.wait().map(Some);
			}
			match outcome {
				Ok(None) => std::thread::sleep(Duration::from_millis(25)),
				result => {
					let (old, shutdown, code) = {
						let mut state = self.0.state.lock().unwrap();
						state.exited = true;
						state.ready = false;
						state.exit_code = if force || state.failed {
							1
						} else {
							result.ok().flatten().and_then(|s| s.code()).unwrap_or(1)
						};
						let old = state.invalidate(false);
						state.fail_queued();
						(
							old,
							state.shutdown.is_some() && !state.finalizing,
							state.exit_code,
						)
					};
					self.0.changed.notify_all();
					if let Some(old) = old {
						let _ = self.callback(old, 0, None);
					}
					if shutdown {
						self.0.app.exit(code);
					}
					return;
				}
			}
		}
	}

	pub fn shutdown_exit_code(&self) -> Option<i32> {
		let state = self.0.state.lock().unwrap();
		(state.shutdown.is_some() && state.exited).then_some(state.exit_code)
	}

	pub fn finish_shutdown(&self) -> i32 {
		let mut state = self.0.state.lock().unwrap();
		state.finalizing = true;
		let started = *state.shutdown.get_or_insert_with(Instant::now);
		state.ready = false;
		state.session = None;
		self.0.changed.notify_all();
		while !state.exited {
			let remaining = EXIT_TIMEOUT.saturating_sub(started.elapsed());
			if remaining.is_zero() {
				state.failed = true;
				drop(state);
				{
					let mut child = self.0.child.lock().unwrap();
					let _ = child.kill();
					let _ = child.wait();
				}
				state = self.0.state.lock().unwrap();
				state.exited = true;
				state.exit_code = 1;
				state.fail_queued();
				self.0.changed.notify_all();
				break;
			}
			state = self.0.changed.wait_timeout(state, remaining).unwrap().0;
		}
		state.exit_code
	}

	pub fn shutdown(&self) {
		let (old, done) = {
			let mut state = self.0.state.lock().unwrap();
			if state.shutdown.is_some() {
				return;
			}
			state.shutdown = Some(Instant::now());
			state.ready = false;
			// Already accepted writes drain before the writer drops stdin and sends EOF.
			let old = state.session.take().map(|s| s.id);
			(old, state.exited.then_some(state.exit_code))
		};
		self.0.changed.notify_all();
		if let Some(old) = old {
			let _ = self.callback(old, 0, None);
		}
		if let Some(code) = done {
			self.0.app.exit(code);
		}
	}

	/// Read bytes of a media session for the player. Blocks the calling (player) thread until the
	/// backend answers, `give_up` says the player no longer wants the read, or the backend is gone.
	/// No bytes mean the end of the file. `give_up` is asked with the time the read has waited.
	pub fn media_read(
		&self,
		session_id: &str,
		offset: u64,
		length: u32,
		give_up: &dyn Fn(Duration) -> bool,
	) -> Result<Vec<u8>, String> {
		let request =
			serde_json::json!({ "sessionID": session_id, "offset": offset, "length": length }).to_string();
		let started = Instant::now();
		let mut state = self.0.state.lock().unwrap();
		let id = state.start_read(&request).map_err(str::to_owned)?;
		self.0.changed.notify_all();
		loop {
			if matches!(state.reads.get(&id), Some(Some(_))) {
				return state.reads.remove(&id).flatten().expect("answered read");
			}
			let gone = state.exited || state.failed || state.shutdown.is_some();
			if gone || give_up(started.elapsed()) {
				state.reads.remove(&id);
				if !gone {
					// The backend still waits for the bytes and would hold their place in the download.
					state.queue_media(MEDIA_CANCEL, id, &[]);
					self.0.changed.notify_all();
				}
				return Err(
					if gone {
						"BACKEND_FAILED"
					} else {
						"MEDIA_READ_CANCELLED"
					}
					.into(),
				);
			}
			state = self.0.changed.wait_timeout(state, MEDIA_POLL).unwrap().0;
		}
	}

	fn open(&self) -> Result<(u32, mpsc::Receiver<Result<(), &'static str>>), &'static str> {
		let (done, completion) = mpsc::channel();
		let (id, old) = {
			let mut state = self.0.state.lock().unwrap();
			state.check_running()?;
			let id = state
				.next_session
				.checked_add(1)
				.ok_or("IPC_SESSION_EXHAUSTED")?;
			let old = state.invalidate(true);
			state.next_session = id;
			state.session = Some(Session {
				id,
				open_sent: false,
				opened: false,
				next_sequence: 0,
				pending: BTreeMap::new(),
				pending_bytes: 0,
			});
			state.queue_control(OPEN, id, Some(done));
			(id, old)
		};
		self.0.changed.notify_all();
		if let Some(old) = old {
			let _ = self.callback(old, 0, None);
		}
		Ok((id, completion))
	}

	fn wait_opened(&self, id: u32, deadline: Instant) -> Result<(), &'static str> {
		let mut state = self.0.state.lock().unwrap();
		loop {
			state.check_running()?;
			let session = state
				.session
				.as_ref()
				.filter(|s| s.id == id)
				.ok_or("IPC_SESSION_CLOSED")?;
			if session.opened {
				return Ok(());
			}
			let Some(wait) = deadline.checked_duration_since(Instant::now()) else {
				return Err("IPC_OPEN_TIMEOUT");
			};
			state = self.0.changed.wait_timeout(state, wait).unwrap().0;
		}
	}
}

#[tauri::command]
pub async fn backend_open(
	window: WebviewWindow,
	bridge: tauri::State<'_, BackendBridge>,
) -> Result<u32, String> {
	require_main(&window)?;
	let bridge = bridge.inner().clone();
	let deadline = Instant::now() + OPEN_TIMEOUT;
	let (id, completion) = bridge.open().map_err(str::to_owned)?;
	tauri::async_runtime::spawn_blocking(move || {
		let result = completion
			.recv_timeout(deadline.saturating_duration_since(Instant::now()))
			.map_err(|_| "IPC_OPEN_TIMEOUT")
			.and_then(|r| r)
			.and_then(|_| bridge.wait_opened(id, deadline))
			.map(|_| id);
		if result.is_err() {
			bridge.close_session(id);
		}
		result
	})
	.await
	.map_err(|_| "BACKEND_FAILED".to_string())?
	.map_err(str::to_owned)
}

#[tauri::command]
pub async fn backend_send(
	window: WebviewWindow,
	bridge: tauri::State<'_, BackendBridge>,
	request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
	require_main(&window)?;
	let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
		return Err("IPC_INVALID_FRAME".into());
	};
	if !(5..=MAX_BODY).contains(&body.len()) || !matches!(body[0], TEXT | BINARY) {
		return Err("IPC_INVALID_FRAME".into());
	}
	let id = frame_session(body);
	let (done, completion) = mpsc::channel();
	{
		let mut state = bridge.0.state.lock().unwrap();
		state.enqueue_data(body, done).map_err(str::to_owned)?;
	}
	bridge.0.changed.notify_all();
	let bridge = bridge.inner().clone();
	tauri::async_runtime::spawn_blocking(move || {
		let result = completion
			.recv_timeout(ACK_TIMEOUT)
			.unwrap_or(Err("IPC_WRITE_TIMEOUT"));
		if result.is_err() {
			bridge.close_session(id);
		}
		result
	})
	.await
	.map_err(|_| "BACKEND_FAILED".to_string())?
	.map_err(str::to_owned)
}

#[tauri::command]
pub fn backend_close(
	window: WebviewWindow,
	bridge: tauri::State<'_, BackendBridge>,
	session: u32,
) -> Result<(), String> {
	require_main(&window)?;
	bridge.close_session(session);
	Ok(())
}

#[tauri::command]
pub fn backend_ack(
	window: WebviewWindow,
	bridge: tauri::State<'_, BackendBridge>,
	session: u32,
	sequence: u32,
) -> Result<(), String> {
	require_main(&window)?;
	let mut state = bridge.0.state.lock().unwrap();
	state.acknowledge(session, sequence);
	bridge.0.changed.notify_all();
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn frames_reject_short_large_and_truncated_bodies() {
		// A piece is at most one fragment: anything longer is refused before its body is read.
		for length in [0, 4, 5 + FRAGMENT + 1, MAX_BODY + 1] {
			assert!(read_frame(&mut io::Cursor::new((length as u32).to_be_bytes())).is_err());
		}
		let mut largest = ((5 + FRAGMENT) as u32).to_be_bytes().to_vec();
		largest.extend([TEXT, 0, 0, 0, 1]);
		largest.resize(4 + 5 + FRAGMENT, b'x');
		assert_eq!(
			read_frame(&mut io::Cursor::new(largest))
				.unwrap()
				.unwrap()
				.len(),
			5 + FRAGMENT
		);
		assert!(read_frame(&mut io::Cursor::new([0, 0])).is_err());
		assert!(read_frame(&mut io::Cursor::new([0, 0, 0, 5, TEXT])).is_err());
		assert!(read_frame(&mut io::Cursor::new([])).unwrap().is_none());
	}

	#[test]
	fn a_long_frame_goes_in_pieces_and_is_joined_with_another_frame_between_them() {
		let mut long = vec![TEXT, 0, 0, 0, 4];
		long.extend((0..2 * FRAGMENT + 3).map(|index| (index % 251) as u8));
		let short = [MEDIA_DATA, 0, 0, 0, 4, 0, 7];
		let mut pipe = Vec::new();
		let first = write_piece(&mut pipe, &long, 0).unwrap();
		assert_eq!(first, FRAGMENT);
		assert_eq!(pipe[4], TEXT | MORE);
		assert_eq!(write_piece(&mut pipe, &short, 0).unwrap(), 2);
		let second = write_piece(&mut pipe, &long, first).unwrap();
		assert_eq!(
			write_piece(&mut pipe, &long, second).unwrap(),
			long.len() - 5
		);
		assert_eq!(pipe.len(), long.len() + short.len() + 4 * 4 + 2 * 5);

		let mut reader = io::Cursor::new(pipe);
		let mut unfinished = HashMap::new();
		let mut frames = Vec::new();
		while let Some(piece) = read_frame(&mut reader).unwrap() {
			assert!(piece.len() <= 5 + FRAGMENT);
			frames.extend(join_piece(&mut unfinished, piece).unwrap());
		}
		assert!(unfinished.is_empty());
		assert_eq!(frames.len(), 2);
		assert_eq!(frames[0], short);
		assert!(frames[1] == long);
	}

	#[test]
	fn pieces_of_more_frames_than_the_backend_sends_at_once_are_refused() {
		let mut unfinished = HashMap::new();
		for session in 1..=MAX_UNFINISHED as u8 {
			assert!(
				join_piece(&mut unfinished, vec![TEXT | MORE, 0, 0, 0, session, b'x'])
					.unwrap()
					.is_none()
			);
		}
		assert!(join_piece(&mut unfinished, vec![TEXT | MORE, 0, 0, 0, 9, b'x']).is_err());
		// A piece of a frame that is already under way is still taken.
		assert_eq!(
			join_piece(&mut unfinished, vec![TEXT, 0, 0, 0, 1, b'y']).unwrap(),
			Some(vec![TEXT, 0, 0, 0, 1, b'x', b'y'])
		);
	}

	#[test]
	fn what_the_player_asks_passes_the_long_frame_under_way() {
		let mut state = active_state();
		let (done, _receiver) = mpsc::channel();
		let mut long = vec![TEXT, 0, 0, 0, 2];
		long.resize(5 + 3 * FRAGMENT, b'a');
		state.enqueue_data(&long, done).unwrap();
		let mut current = None;
		let (job, offset) = state.next_write(&mut current).unwrap();
		assert_eq!((job.body[0], offset), (TEXT, 0));
		// Its first piece is out; the player asks while the rest waits.
		current = Some((job, FRAGMENT));
		let read = state.start_read("{}").unwrap();
		state.queue_media(MEDIA_CANCEL, read, &[]);
		for kind in [MEDIA_READ, MEDIA_CANCEL] {
			let (job, offset) = state.next_write(&mut current).unwrap();
			assert_eq!((job.body[0], offset), (kind, 0));
			assert!(current.is_some());
		}
		let (job, offset) = state.next_write(&mut current).unwrap();
		assert_eq!((job.body[0], offset), (TEXT, FRAGMENT));
		assert!(current.is_none());
		assert!(state.next_write(&mut current).is_none());
	}

	#[test]
	fn frames_keep_binary_bytes_and_session() {
		let bytes = [0, 0, 0, 8, BINARY, 0, 0, 1, 2, 0, 255, 10];
		let frame = read_frame(&mut io::Cursor::new(bytes)).unwrap().unwrap();
		assert_eq!(frame_session(&frame), 258);
		assert_eq!(&frame[5..], &[0, 255, 10]);
	}

	#[test]
	fn only_the_main_application_document_is_local() {
		for url in [
			"tauri://localhost",
			"tauri://localhost/index.html",
			"http://tauri.localhost/",
			"https://tauri.localhost/index.html",
		] {
			assert!(is_app_url(&url.parse().unwrap()));
		}
		for url in [
			"tauri://localhost/debug.html",
			"http://tauri.localhost/debug.html",
			"https://example.com/",
			"http://localhost/",
			"http://tauri.localhost:80/evil",
			"tauri://evil/index.html",
		] {
			assert!(!is_app_url(&url.parse().unwrap()));
		}
	}

	#[test]
	fn invalidation_rejects_queued_work_and_keeps_close_after_an_open_was_sent() {
		let mut state = BridgeState::default();
		state.session = Some(Session {
			id: 1,
			open_sent: true,
			opened: true,
			next_sequence: 0,
			pending: BTreeMap::new(),
			pending_bytes: 0,
		});
		let (done, completion) = mpsc::channel();
		state.queue_control(TEXT, 1, Some(done));
		assert_eq!(state.invalidate(true), Some(1));
		assert_eq!(completion.recv().unwrap(), Err("IPC_SESSION_CLOSED"));
		assert_eq!(state.queue.len(), 1);
		assert_eq!(state.queue.front().unwrap().body, [CLOSE, 0, 0, 0, 1]);
		assert_eq!(state.queued_bytes, 5);
		assert_eq!(state.queued_frames, 1);
	}

	#[test]
	fn a_closed_window_session_keeps_a_host_reply_that_shares_its_number() {
		let mut state = active_state();
		state.queue_host_reply(2, b"{}");
		assert_eq!(state.invalidate(true), Some(2));
		assert_eq!(
			state.queue.front().unwrap().body,
			[HOST_REPLY, 0, 0, 0, 2, b'{', b'}']
		);
		assert_eq!(state.queue.back().unwrap().body, [CLOSE, 0, 0, 0, 2]);
		assert_eq!(state.queued_frames, 2);
	}

	#[test]
	fn a_closed_window_session_keeps_a_media_read_that_shares_its_number() {
		let mut state = active_state();
		state.next_read = 1;
		assert_eq!(state.start_read("{}"), Ok(2));
		state.queue_media(MEDIA_CANCEL, 2, &[]);
		let (done, _receiver) = mpsc::channel();
		state.enqueue_data(&[TEXT, 0, 0, 0, 2, b'x'], done).unwrap();
		assert_eq!(state.invalidate(true), Some(2));
		let kinds: Vec<u8> = state.queue.iter().map(|job| job.body[0]).collect();
		assert_eq!(kinds, [MEDIA_READ, MEDIA_CANCEL, CLOSE]);
	}

	#[test]
	fn a_read_keeps_only_the_answer_it_waits_for() {
		let mut state = active_state();
		let id = state.start_read("{}").unwrap();
		state.answer_read(id + 1, 0, b"other");
		assert_eq!(state.reads.len(), 1);
		assert_eq!(state.reads[&id], None);
		state.answer_read(id, 1, b"MEDIA_SESSION_NOT_FOUND");
		assert_eq!(
			state.reads[&id],
			Some(Err("MEDIA_SESSION_NOT_FOUND".into()))
		);
		state.ready = false;
		assert_eq!(state.start_read("{}"), Err("BACKEND_STARTING"));
	}

	fn active_state() -> BridgeState {
		BridgeState {
			ready: true,
			next_session: 2,
			session: Some(Session {
				id: 2,
				open_sent: true,
				opened: true,
				next_sequence: 0,
				pending: BTreeMap::new(),
				pending_bytes: 0,
			}),
			..BridgeState::default()
		}
	}

	#[test]
	fn input_requires_a_live_session_and_rejects_control_and_invalid_text_frames() {
		let mut state = active_state();
		for body in [
			vec![OPEN, 0, 0, 0, 2],
			vec![TEXT, 0, 0, 0, 1],
			vec![TEXT, 0, 0, 0, 2, 255],
			vec![TEXT],
		] {
			let (done, _) = mpsc::channel();
			assert!(state.enqueue_data(&body, done).is_err());
		}
		assert_eq!(state.queued_bytes, 0);
		assert!(state.queue.is_empty());
		let (done, _) = mpsc::channel();
		assert!(state.enqueue_data(&[BINARY, 0, 0, 0, 2, 255], done).is_ok());
	}

	#[test]
	fn input_queue_is_limited_by_count_and_bytes() {
		let mut state = active_state();
		for _ in 0..MAX_QUEUED {
			let (done, _) = mpsc::channel();
			state.enqueue_data(&[TEXT, 0, 0, 0, 2], done).unwrap();
		}
		let (done, _) = mpsc::channel();
		assert_eq!(
			state.enqueue_data(&[TEXT, 0, 0, 0, 2], done),
			Err("IPC_BACKPRESSURE")
		);
		let mut state = active_state();
		// The budget includes a frame already removed from the queue by the writer.
		state.queued_bytes = MAX_BODY - 4;
		let (done, _) = mpsc::channel();
		assert_eq!(
			state.enqueue_data(&[TEXT, 0, 0, 0, 2], done),
			Err("IPC_BACKPRESSURE")
		);
	}

	#[test]
	fn stale_or_duplicate_ack_cannot_release_another_sessions_credit() {
		let mut state = active_state();
		let session = state.session.as_mut().unwrap();
		session.pending.insert(1, (42, Instant::now()));
		session.pending_bytes = 42;
		state.acknowledge(1, 1);
		assert_eq!(state.session.as_ref().unwrap().pending_bytes, 42);
		state.acknowledge(2, 2);
		assert_eq!(state.session.as_ref().unwrap().pending_bytes, 42);
		state.acknowledge(2, 1);
		state.acknowledge(2, 1);
		assert_eq!(state.session.as_ref().unwrap().pending_bytes, 0);
	}

	#[test]
	fn reload_keeps_the_session_counter_and_drops_unsent_open_without_a_close() {
		let mut state = active_state();
		state.session.as_mut().unwrap().open_sent = false;
		state.queue_control(OPEN, 2, None);
		assert_eq!(state.invalidate(true), Some(2));
		assert_eq!(state.next_session, 2);
		assert_eq!(state.queued_bytes, 0);
		assert!(state.queue.is_empty());
	}
}
