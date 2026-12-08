//! macOS: a CAOpenGLLayer below the web view, fed by the libmpv render API (`player_macos.m`).

use super::{Core, Handle, RenderParam};
use std::ffi::{c_int, c_void};
use std::sync::Arc;
use tauri::WebviewWindow;

#[repr(C)]
struct PlayerApi {
	mpv: Handle,
	create: unsafe extern "C" fn(*mut *mut c_void, Handle, *mut RenderParam) -> c_int,
	render: unsafe extern "C" fn(*mut c_void, *mut RenderParam) -> c_int,
	on_update:
		unsafe extern "C" fn(*mut c_void, Option<unsafe extern "C" fn(*mut c_void)>, *mut c_void),
	update: unsafe extern "C" fn(*mut c_void) -> u64,
	report_swap: unsafe extern "C" fn(*mut c_void),
	ready: unsafe extern "C" fn(*mut c_void),
	user: *mut c_void,
}

extern "C" {
	fn player_macos_attach(window: *mut c_void, api: *const PlayerApi) -> c_int;
}

unsafe extern "C" fn ready(user: *mut c_void) {
	(*(user as *const Core)).view_ready();
}

pub fn before_start(_window: &WebviewWindow, core: &Core) -> Result<(), String> {
	core.option("vo", "libmpv");
	Ok(())
}

pub fn after_start(window: &WebviewWindow, core: &Arc<Core>) -> Result<(), String> {
	let window = window.ns_window().map_err(|error| error.to_string())?;
	let api = PlayerApi {
		mpv: core.mpv,
		create: core.api.render_context_create,
		render: core.api.render_context_render,
		on_update: core.api.render_context_set_update_callback,
		update: core.api.render_context_update,
		report_swap: core.api.render_context_report_swap,
		ready,
		// The layer lives as long as the window, and so does the player it draws for.
		user: Arc::into_raw(core.clone()) as *mut c_void,
	};
	if unsafe { player_macos_attach(window, &api) } < 0 {
		return Err("the window has no web view".into());
	}
	Ok(())
}
