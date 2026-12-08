import { setFullscreenLocked } from './input/keyboard.ts';

/** Switch the window of the desktop app, or the page in a browser, between full screen and back. */
export function toggleFullscreen(): void {
	const tauri = (window as any).__TAURI_INTERNALS__;
	if (tauri) {
		tauri.invoke('app_fullscreen');
		return;
	}
	const kb = (navigator as any).keyboard;
	if (!document.fullscreenElement) {
		setFullscreenLocked(true);
		document.documentElement
			.requestFullscreen()
			.then(() => {
				// Chrome/Edge/Opera: lock Escape key so it doesn't exit fullscreen
				kb?.lock?.(['Escape']).catch(() => {});
			})
			.catch(() => {
				setFullscreenLocked(false);
			});
	} else {
		kb?.unlock?.();
		setFullscreenLocked(false);
		document.exitFullscreen().catch(() => {});
	}
}
