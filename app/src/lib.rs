mod backend_ipc;
mod lifecycle;
mod updates;
// The mock updater also links TaskDialogIndirect in the Windows test harness.
#[cfg(all(test, windows, target_env = "msvc"))]
#[link(name = "resource", kind = "static")]
extern "C" {}

#[cfg(target_os = "macos")]
mod corewlan;

use backend_ipc::{
	backend_ack, backend_close, backend_open, backend_send, require_main, BackendBridge,
};
use lifecycle::{Action, Decision, Lifecycle};
use std::{cell::Cell, rc::Rc};
use tauri::{Manager, RunEvent};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

#[cfg(target_os = "macos")]
const UPDATE_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Set by an AppImage for the app inside it and inherited by everything that app starts.
#[cfg(target_os = "linux")]
const APPIMAGE_ENV: [&str; 14] = [
	"LD_LIBRARY_PATH",
	"LD_PRELOAD",
	"GDK_PIXBUF_MODULEDIR",
	"GDK_PIXBUF_MODULE_FILE",
	"GSETTINGS_SCHEMA_DIR",
	"GTK_PATH",
	"GTK_EXE_PREFIX",
	"GTK_DATA_PREFIX",
	"GTK_IM_MODULE_FILE",
	"GIO_MODULE_DIR",
	"APPDIR",
	"APPIMAGE",
	"OWD",
	"ARGV0",
];

#[cfg(target_os = "linux")]
fn inside(exe: &std::path::Path, appdir: &std::path::Path) -> bool {
	matches!((exe.canonicalize(), appdir.canonicalize()), (Ok(exe), Ok(appdir)) if exe.starts_with(&appdir))
}

/// Tauri restarts and replaces the file in APPIMAGE. When another AppImage started this app, for example
/// a terminal, that file is the other program. Has to run before any other thread starts.
#[cfg(target_os = "linux")]
fn forget_foreign_appimage() {
	if std::env::var_os("APPIMAGE").is_none() {
		return;
	}
	let own = std::env::current_exe().is_ok_and(|exe| std::env::var_os("APPDIR").is_some_and(|dir| inside(&exe, dir.as_ref())));
	if !own {
		if let Some(path) = std::env::var_os("APPIMAGE_ORIGINAL_PATH") {
			std::env::set_var("PATH", path);
		}
		for key in APPIMAGE_ENV {
			std::env::remove_var(key);
		}
	}
}

/// The AppImage runtime removes this switch from the arguments. Without FUSE the app cannot start again
/// without it. It has to come first, because the runtime reads only the first switch.
#[cfg(target_os = "linux")]
fn keep_extracting(mut env: tauri::Env) -> tauri::Env {
	if env.appdir.as_ref().is_some_and(|dir| dir.to_string_lossy().contains("/appimage_extracted_")) {
		env.args_os.insert(1.min(env.args_os.len()), "--appimage-extract-and-run".into());
	}
	env
}

// While an update replaces the app, closing only decides that it stays closed.
fn quit(app: &tauri::AppHandle) -> Result<(), String> {
	let lifecycle = app.state::<Lifecycle>();
	lifecycle.request(app, Action::Quit)?;
	if lifecycle.promises_quit(cfg!(windows)) {
		app.state::<updates::Updates>().closing(app);
	}
	Ok(())
}

#[tauri::command]
fn app_quit(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
	require_main(&window)?;
	quit(&app)
}

fn restart_host() {
	#[cfg(any(target_os = "windows", target_os = "linux"))]
	let pid = std::process::id();
	#[cfg(target_os = "windows")]
	{
		let _ = std::process::Command::new("powershell")
			.args([
				"-WindowStyle",
				"Hidden",
				"-Command",
				&format!(
					"Wait-Process -Id {} -ErrorAction SilentlyContinue; shutdown /r /t 0",
					pid
				),
			])
			.spawn();
	}
	#[cfg(target_os = "linux")]
	{
		let _ = std::process::Command::new("sh")
			.args([
				"-c",
				&format!(
					"tail --pid={} -f /dev/null 2>/dev/null; systemctl reboot 2>/dev/null || shutdown -r now 2>/dev/null || sudo shutdown -r now",
					pid
				),
			])
			.spawn();
	}
	#[cfg(target_os = "macos")]
	{
		let _ = std::process::Command::new("osascript")
			.args(["-e", "tell application \"System Events\" to restart"])
			.output();
	}
}

fn shutdown_host() {
	#[cfg(any(target_os = "windows", target_os = "linux"))]
	let pid = std::process::id();
	#[cfg(target_os = "windows")]
	{
		let _ = std::process::Command::new("powershell")
			.args([
				"-WindowStyle",
				"Hidden",
				"-Command",
				&format!(
					"Wait-Process -Id {} -ErrorAction SilentlyContinue; shutdown /s /t 0",
					pid
				),
			])
			.spawn();
	}
	#[cfg(target_os = "linux")]
	{
		let _ = std::process::Command::new("sh")
			.args([
				"-c",
				&format!(
					"tail --pid={} -f /dev/null 2>/dev/null; systemctl poweroff 2>/dev/null || shutdown -h now 2>/dev/null || sudo shutdown -h now",
					pid
				),
			])
			.spawn();
	}
	#[cfg(target_os = "macos")]
	{
		let _ = std::process::Command::new("osascript")
			.args(["-e", "tell application \"System Events\" to shut down"])
			.output();
	}
}

#[tauri::command]
fn app_restart(
	app: tauri::AppHandle,
	window: tauri::WebviewWindow,
) -> Result<(), String> {
	require_main(&window)?;
	app.state::<Lifecycle>().request(&app, Action::RestartHost)
}

#[tauri::command]
fn app_shutdown(
	app: tauri::AppHandle,
	window: tauri::WebviewWindow,
) -> Result<(), String> {
	require_main(&window)?;
	app.state::<Lifecycle>().request(&app, Action::ShutdownHost)
}

#[tauri::command]
fn app_fullscreen(window: tauri::WebviewWindow) -> Result<(), String> {
	require_main(&window)?;
	let is_fullscreen = window.is_fullscreen().unwrap_or(false);
	let _ = window.set_fullscreen(!is_fullscreen);
	Ok(())
}

/// Ask macOS for Location Services access, which is what unlocks Wi-Fi network names.
///
/// Since macOS 14 an SSID is withheld from any process without this permission —
/// `system_profiler` and `ipconfig getsummary` both substitute `<redacted>` — so
/// without it the network settings screen can list signal strengths but nothing a
/// user could pick. The grant belongs to this process alone: the backend it spawns
/// is a separate program to macOS, so it sends its Wi-Fi work here (see `corewlan`).
///
/// Nothing is done with the location itself. The answer arrives through a delegate
/// this app does not install, because the permission is read back from whether the
/// network names stop being redacted — but the request is still asynchronous, and
/// macOS abandons it if the manager that made it goes away first. The manager is
/// therefore kept for the life of the process rather than dropped at the end of
/// this function, which would race the prompt and could leave it never shown.
#[cfg(target_os = "macos")]
fn request_location_access() {
	use objc2_core_location::{CLAuthorizationStatus, CLLocationManager};

	// CLLocationManager must be created on the main thread; the setup hook is.
	let manager = unsafe { CLLocationManager::new() };
	// Asking again after the user has already answered re-shows nothing, but it
	// also tells us nothing, so a settled answer is left alone.
	if unsafe { manager.authorizationStatus() } == CLAuthorizationStatus::NotDetermined {
		unsafe { manager.requestWhenInUseAuthorization() };
	}
	// One manager per process, held deliberately: it is main-thread bound, so it
	// cannot live in a static, and there is nothing later that would release it.
	std::mem::forget(manager);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
	#[cfg(target_os = "linux")]
	forget_foreign_appimage();
	let debug_mode = std::env::args().any(|a| a == "--debug" || a == "/debug");

	let app = tauri::Builder::default()
		.plugin(tauri_plugin_updater::Builder::new().build())
		.plugin(tauri_plugin_window_state::Builder::default().build())
		.manage(Lifecycle::default())
		.invoke_handler(tauri::generate_handler![
			app_quit,
			app_restart,
			app_shutdown,
			app_fullscreen,
			updates::app_update_status,
			updates::app_update_configure,
			updates::app_update_check,
			updates::app_update_install,
			updates::app_update_cancel,
			updates::app_update_open,
			updates::app_update_retry,
			updates::app_update_continue,
			updates::app_update_confirm,
			backend_open,
			backend_send,
			backend_close,
			backend_ack
		])
		.setup(move |app| {
			#[cfg(target_os = "macos")]
			request_location_access();

			let data_dir = app.path().app_data_dir()?;
			std::fs::create_dir_all(&data_dir)?;
			app.manage(updates::Updates::new(app.handle(), data_dir.clone()));
			let data_dir_str = data_dir.to_string_lossy().to_string();
			let product_name = app.config().product_name.clone().unwrap_or_default();

			// .devtools(debug_mode) enables F12/inspector in debug mode, disables in normal mode
			// Requires "devtools" feature in Cargo.toml for release builds
			let window =
				tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
					.title(&product_name)
					.initialization_script("window.__BACKEND_IPC__ = true;")
					.on_navigation(backend_ipc::is_app_url)
					.on_page_load(|window, payload| {
						if payload.event() == tauri::webview::PageLoadEvent::Started {
							if let Some(bridge) = window.try_state::<BackendBridge>() {
								bridge.invalidate();
							}
						}
					})
					.devtools(debug_mode)
					.visible(false)
					.build()?;

			// Set initial size to 75% of primary monitor (only on first run)
			let state_file = data_dir.join(".window-state.json");
			if !state_file.exists() {
				if let Ok(Some(monitor)) = window.current_monitor() {
					let size = monitor.size();
					let scale = monitor.scale_factor();
					let width: f64 = (size.width as f64 / scale) * 0.75;
					let height: f64 = (size.height as f64 / scale) * 0.75;
					let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize::new(width, height)));
					let x = (size.width as f64 / scale - width) / 2.0;
					let y = (size.height as f64 / scale - height) / 2.0;
					let _ = window.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
				}
			}
			let _ = window.show();

			// Create debug console window if in debug mode
			if debug_mode {
				let _debug_window =
					tauri::WebviewWindowBuilder::new(app, "debug", tauri::WebviewUrl::App("debug.html".into()))
						.title(&format!("{} - Backend Debug Console", product_name))
						.inner_size(900.0, 600.0)
						.build()?;
			}

			// Spawn backend
			let exe_dir = std::env::current_exe()
				.expect("Failed to get current exe path")
				.parent()
				.expect("Failed to get exe parent dir")
				.to_path_buf();

			let backend_name = if cfg!(windows) {
				"lish-backend.exe"
			} else {
				"lish-backend"
			};
			let mut backend_path = exe_dir.join(backend_name);
			if !backend_path.exists() {
				// Installed mode (deb/rpm/AppImage/macOS): check resource directory
				if let Ok(res_dir) = app.path().resource_dir() {
					let res_path = res_dir.join(backend_name);
					if res_path.exists() {
						backend_path = res_path;
					}
				}
			}

			let mut cmd = std::process::Command::new(&backend_path);
			// Ensure backend binary is executable (AppImage resources may lose exec permission)
			#[cfg(unix)]
			{
				use std::os::unix::fs::PermissionsExt;
				if let Ok(metadata) = std::fs::metadata(&backend_path) {
					let mut perms = metadata.permissions();
					let mode = perms.mode();
					if mode & 0o111 == 0 {
						perms.set_mode(mode | 0o755);
						let _ = std::fs::set_permissions(&backend_path, perms);
					}
				}
			}
			cmd.args(["--datadir", &data_dir_str, "--ipc"]);
			cmd.env_remove("LISH_TOKEN");

			// AppImage sets LD_LIBRARY_PATH to bundled GTK/WebKit libs which conflict
			// with Bun standalone binaries, causing SIGSEGV. Restore original env.
			#[cfg(target_os = "linux")]
			if std::env::var("APPIMAGE").is_ok() {
				// Remove all AppImage-injected environment variables
				for key in APPIMAGE_ENV {
					cmd.env_remove(key);
				}
				// Restore original PATH if AppImage saved it
				if let Ok(orig_path) = std::env::var("APPIMAGE_ORIGINAL_PATH") {
					cmd.env("PATH", orig_path);
				}
			}

			#[cfg(target_os = "windows")]
			{
				use std::os::windows::process::CommandExt;
				cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
			}

			let updates = app.state::<updates::Updates>();
			let started = std::time::Instant::now();
			match BackendBridge::spawn(app.handle().clone(), &mut cmd, debug_mode) {
				Ok(bridge) => {
					app.manage(bridge);
					updates.monitor(app.handle(), started);
				}
				Err(_) if updates.pending() => updates.backend_failed(app.handle()),
				Err(error) => return Err(error.into()),
			}

			Ok(())
		})
		.build(tauri::generate_context!())
		.expect("Error while building application");

	let final_exit = Rc::new(Cell::new(None));
	let recorded_exit = Rc::clone(&final_exit);
	let runtime_exit = app.run_return(move |handle, event| match event {
		RunEvent::WindowEvent {
			label,
			event: tauri::WindowEvent::CloseRequested { api, .. },
			..
		} if label == "main" => {
			api.prevent_close();
			let _ = quit(handle);
		}
		RunEvent::ExitRequested { api, .. } => {
			match handle.state::<Lifecycle>().exit_requested(handle) {
				Decision::Prevent => api.prevent_exit(),
				Decision::Shutdown => {
					api.prevent_exit();
					handle.state::<BackendBridge>().shutdown();
				}
				Decision::Allow(Action::RestartHost) => restart_host(),
				Decision::Allow(Action::ShutdownHost) => shutdown_host(),
				Decision::Allow(_) => {}
			}
		}
		RunEvent::Exit => {
			#[cfg(target_os = "macos")]
			handle.state::<Lifecycle>().wait_for_update(
				|| {
					if let Some(bridge) = handle.try_state::<BackendBridge>() {
						bridge.finish_shutdown();
					}
				},
				UPDATE_WAIT,
			);
			let relaunch = handle.state::<Lifecycle>().finish();
			let exit_code = handle
				.try_state::<BackendBridge>()
				.map(|bridge| bridge.finish_shutdown());
			let _ = handle.save_window_state(StateFlags::all());
			recorded_exit.set(exit_code);
			if relaunch {
				let env = handle.env();
				#[cfg(target_os = "linux")]
				let env = keep_extracting(env);
				handle.cleanup_before_exit();
				tauri::process::restart(&env);
			}
			#[cfg(target_os = "macos")]
			{
				// Cocoa Quit can skip ExitRequested and never return from run_return.
				handle.cleanup_before_exit();
				std::process::exit(exit_code.unwrap_or(1));
			}
		}
		_ => {}
	});
	// Wry 2.11 discards RequestExit's code. Use the completed backend result captured
	// before Tauri cleanup, which has now run; no Tauri API is called after cleanup.
	std::process::exit(final_exit.get().unwrap_or(runtime_exit));
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
	#[test]
	fn an_appimage_is_ours_only_when_the_app_runs_from_it() {
		let tmp = tempfile::tempdir().unwrap();
		let mount = tmp.path().join(".mount_Liber");
		let exe = mount.join("usr/bin/libershare");
		std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
		std::fs::write(&exe, "").unwrap();
		let foreign = tmp.path().join(".mount_Editor");
		std::fs::create_dir(&foreign).unwrap();
		let link = tmp.path().join("link");
		std::os::unix::fs::symlink(&mount, &link).unwrap();
		assert!(super::inside(&exe, &mount));
		assert!(super::inside(&exe, &link), "the temporary folder may be a symlink");
		assert!(!super::inside(&exe, &foreign));
		assert!(!super::inside(&exe, &tmp.path().join("gone")));
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn a_restart_repeats_the_switch_of_an_extracted_appimage() {
		for (appdir, expected) in [
			(Some("/tmp/appimage_extracted_0a1b"), vec!["app", "--appimage-extract-and-run", "--debug"]),
			(Some("/tmp/.mount_Liber"), vec!["app", "--debug"]),
			(None, vec!["app", "--debug"]),
		] {
			let mut env = tauri::Env::default();
			env.appdir = appdir.map(Into::into);
			env.args_os = vec!["app".into(), "--debug".into()];
			assert_eq!(super::keep_extracting(env).args_os, expected);
		}
	}
}
