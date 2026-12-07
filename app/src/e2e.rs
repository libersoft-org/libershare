//! End-to-end test hook, compiled only with the `e2e` feature and never part of a release build:
//! it runs a test's script inside the app's page and writes down what the script reports.

use crate::backend_ipc::require_main;
use std::io::Write;
use tauri::WebviewWindow;

/// Run the script named by `LIBERSHARE_E2E_SCRIPT` in the page that has just loaded.
pub fn page_loaded(window: &WebviewWindow) {
	if let Some(script) =
		std::env::var_os("LIBERSHARE_E2E_SCRIPT").and_then(|path| std::fs::read_to_string(path).ok())
	{
		let _ = window.eval(script);
	}
}

/// One line of the script's report, appended to the file named by `LIBERSHARE_E2E_OUT`.
#[tauri::command]
pub fn e2e_report(window: WebviewWindow, line: String) -> Result<(), String> {
	require_main(&window)?;
	let path = std::env::var_os("LIBERSHARE_E2E_OUT").ok_or("LIBERSHARE_E2E_OUT is not set")?;
	let mut file = std::fs::OpenOptions::new()
		.create(true)
		.append(true)
		.open(path)
		.map_err(|error| error.to_string())?;
	writeln!(file, "{line}").map_err(|error| error.to_string())
}
