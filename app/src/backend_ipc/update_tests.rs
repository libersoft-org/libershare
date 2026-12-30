use super::*;
use tauri::test::{mock_app, MockRuntime};

// A pipe peer with no access to the user's data directory. It checks every write
// that the bridge accepted before shutdown and reports an error on truncation.
const PEER: &str = r#"
import { writeSync } from 'node:fs';
const mode = process.env.TEST_PEER;
if (mode === 'crash') process.exit(8);
if (mode !== 'silent') writeSync(1, Uint8Array.of(0,0,0,6,1,0,0,0,0,1));
let bytes = 0;
let opened = false;
process.stdin.on('data', chunk => {
    bytes += chunk.length;
    if (!opened && bytes >= 9) {
        opened = true;
        if (mode === 'no-opened') return;
        writeSync(1, Uint8Array.of(0,0,0,5,3,0,0,0,1));
    }
});
process.stdin.on('end', () => {
    if (mode === 'silent' || mode === 'no-opened') process.exit(0);
    if (bytes !== 9 + 16 * (4 + 256 * 1024)) process.exit(12);
    if (mode === 'stuck') setTimeout(() => process.exit(13), 45000);
    else process.exit(mode === 'save-error' ? 7 : 0);
});
"#;

type Peer = BackendBridge<MockRuntime>;

fn spawn(mode: &str) -> Peer {
	let app = mock_app();
	// Target the executable directly so the timeout kills the peer, not an npm wrapper.
	let resolve = |bin| Command::new(bin).args(["-p", "process.execPath"]).output();
	let bun = resolve("bun").or_else(|_| resolve("bun.cmd")).unwrap();
	assert!(bun.status.success());
	let mut cmd = Command::new(String::from_utf8(bun.stdout).unwrap().trim());
	cmd.args(["-e", PEER]).env("TEST_PEER", mode);
	Peer::spawn(app.handle().clone(), &mut cmd, false).unwrap()
}

fn wait(bridge: &Peer, condition: impl Fn(&BridgeState) -> bool) {
	let state = bridge.0.state.lock().unwrap();
	let (state, _) = bridge.0.changed.wait_timeout_while(
		state, Duration::from_secs(8), |s| !condition(s)
	).unwrap();
	assert!(condition(&state));
}

fn start_session(bridge: &Peer) -> u32 {
	wait(bridge, |s| s.ready || s.failed);
	let (id, reply) = bridge.open().unwrap();
	assert_eq!(reply.recv_timeout(OPEN_TIMEOUT).unwrap(), Ok(()));
	id
}

fn shutdown(mode: &str, expected: i32) {
	let bridge = spawn(mode);
	let id = start_session(&bridge);
	bridge.wait_opened(id, Instant::now() + OPEN_TIMEOUT).unwrap();
	assert_eq!(bridge.update_readiness(), Ok((true, true)));
	let mut frame = vec![0; 256 * 1024];
	frame[0] = BINARY;
	frame[1..5].copy_from_slice(&id.to_be_bytes());
	let mut replies = Vec::new();
	{
		let mut state = bridge.0.state.lock().unwrap();
		for _ in 0..16 {
			let (done, reply) = mpsc::channel();
			state.enqueue_data(&frame, done).unwrap();
			replies.push(reply);
		}
	}
	let started = Instant::now();
	assert_eq!(bridge.finish_shutdown(), expected);
	if mode == "stuck" {
		assert!(started.elapsed() >= EXIT_TIMEOUT);
	}
	for reply in replies {
		assert_eq!(reply.try_recv().unwrap(), Ok(()));
	}
	assert_eq!(bridge.update_readiness(), Err(()));
	assert_eq!(bridge.shutdown_exit_code(), Some(expected));
	assert!(bridge.0.child.lock().unwrap().try_wait().unwrap().is_some());
	assert!(bridge.0.state.lock().unwrap().finalizing);
}

#[test]
fn shutdown_drains_queued_writes_and_reports_backend_failure() {
	shutdown("ok", 0);
	shutdown("save-error", 7);
}

#[test]
fn stalled_backend_is_reaped_after_the_real_shutdown_deadline() {
	shutdown("stuck", 1);
}

#[test]
fn missing_backend_failed_process_and_unready_sessions_do_not_confirm_startup() {
	let app = mock_app();
	let dir = tempfile::tempdir().unwrap();
	let mut cmd = Command::new(dir.path().join("missing-backend"));
	let error = Peer::spawn(app.handle().clone(), &mut cmd, false).err().unwrap();
	assert_eq!(error.kind(), io::ErrorKind::NotFound);

	let crashed = spawn("crash");
	wait(&crashed, |s| s.exited);
	assert_eq!(crashed.update_readiness(), Err(()));
	assert!(!crashed.closing());
	assert_ne!(crashed.finish_shutdown(), 0);
	assert!(crashed.closing());

	let silent = spawn("silent");
	assert_eq!(silent.open().unwrap_err(), "BACKEND_STARTING");
	assert_eq!(silent.update_readiness(), Ok((false, false)));
	assert_eq!(silent.finish_shutdown(), 0);

	let unresponsive = spawn("no-opened");
	let id = start_session(&unresponsive);
	let deadline = Instant::now() + OPEN_TIMEOUT;
	assert_eq!(unresponsive.wait_opened(id, deadline), Err("IPC_OPEN_TIMEOUT"));
	assert!(Instant::now() >= deadline);
	assert_eq!(unresponsive.update_readiness(), Ok((true, false)));
	assert_eq!(unresponsive.finish_shutdown(), 0);
}

#[test]
fn debug_window_cannot_operate_updates() {
	let app = mock_app();
	let window = tauri::WebviewWindowBuilder::new(&app, "debug", tauri::WebviewUrl::App("index.html".into()))
		.build().unwrap();
	assert_eq!(require_main(&window), Err("IPC_NOT_ALLOWED".to_owned()));
}
