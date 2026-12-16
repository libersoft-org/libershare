//! Windows: mpv draws into the app window itself, the transparent WebView2 lies above it.

use super::Core;
use tauri::WebviewWindow;

pub fn before_start(window: &WebviewWindow, core: &Core) -> Result<(), String> {
	let window = window.hwnd().map_err(|error| error.to_string())?;
	core.option("wid", &(window.0 as isize).to_string());
	core.option("vo", "gpu");
	Ok(())
}

pub fn after_start(_window: &WebviewWindow, core: &std::sync::Arc<Core>) -> Result<(), String> {
	core.view_ready();
	Ok(())
}
