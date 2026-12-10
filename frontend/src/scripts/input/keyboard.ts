import { get } from 'svelte/store';
import { inputInitialDelay, inputRepeatDelay, increaseVolume, decreaseVolume } from '../settings.ts';
type KeyboardAction = 'up' | 'down' | 'left' | 'right' | 'pageUp' | 'pageDown' | 'home' | 'end' | 'typedChar' | 'confirmDown' | 'confirmUp' | 'back' | 'reload';
type KeyboardCallback = () => void;
const ARROW_KEYS: Record<string, KeyboardAction> = {
	ArrowUp: 'up',
	ArrowDown: 'down',
	ArrowLeft: 'left',
	ArrowRight: 'right',
};
const VOLUME_KEYS: Record<string, () => void> = {
	'+': increaseVolume,
	'-': decreaseVolume,
};
const CONFIRM_KEYS = ['Enter', ' '];

// Fullscreen lock: prevents Escape from triggering back navigation while in fullscreen.
// Chrome/Edge/Opera use Keyboard.lock(['Escape']) to fully block Escape (set in toggleFullscreen).
// Firefox/Safari fallback: Escape exits fullscreen but doesn't navigate back.
let fullscreenLocked = false;

export function setFullscreenLocked(locked: boolean): void {
	fullscreenLocked = locked;
}

/** Switch fullscreen on or off: the desktop app asks its window, a browser uses the Fullscreen API. */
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

// Detect when browser exits fullscreen (Firefox Escape bypass) to suppress back navigation
let fullscreenJustExited = false;
document.addEventListener('fullscreenchange', () => {
	if (fullscreenLocked && !document.fullscreenElement) {
		fullscreenJustExited = true;
		fullscreenLocked = false;
		setTimeout(() => {
			fullscreenJustExited = false;
		}, 200);
	}
});

class KeyboardManager {
	private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
	private keyupHandler: ((e: KeyboardEvent) => void) | null = null;
	private fullscreenHandler: ((e: KeyboardEvent) => void) | null = null;
	private callbacks: Map<string, KeyboardCallback> = new Map();
	private typedCharCallback: ((char: string) => void) | null = null;
	private heldKey: string | null = null;
	private repeatTimer: ReturnType<typeof setTimeout> | null = null;
	private repeatInterval: ReturnType<typeof setInterval> | null = null;
	private confirmKeyHeld = false;

	start(): void {
		if (this.keydownHandler) return;

		const clearRepeat = (): void => {
			if (this.repeatTimer) clearTimeout(this.repeatTimer);
			if (this.repeatInterval) clearInterval(this.repeatInterval);
			this.repeatTimer = null;
			this.repeatInterval = null;
			this.heldKey = null;
		};

		const setupRepeat = (key: string, action: () => void): void => {
			if (this.heldKey === key) return;
			clearRepeat();
			action();
			this.heldKey = key;
			this.repeatTimer = setTimeout(() => {
				this.repeatInterval = setInterval(() => {
					if (this.heldKey === key) action();
				}, get(inputRepeatDelay));
			}, get(inputInitialDelay));
		};

		this.keydownHandler = (e: KeyboardEvent) => {
			if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
			if (e.repeat) return;
			// Arrow keys (with repeat)
			const arrowAction = ARROW_KEYS[e.key];
			if (arrowAction) {
				e.preventDefault();
				setupRepeat(e.key, () => this.emit(arrowAction));
				return;
			}
			// Volume keys (with repeat)
			const volumeAction = VOLUME_KEYS[e.key];
			if (volumeAction) {
				e.preventDefault();
				setupRepeat(e.key, volumeAction);
				return;
			}
			// Page up/down (single press, no repeat)
			if (e.key === 'PageUp') {
				e.preventDefault();
				this.emit('pageUp');
				return;
			}
			if (e.key === 'PageDown') {
				e.preventDefault();
				this.emit('pageDown');
				return;
			}
			if (e.key === 'Home') {
				e.preventDefault();
				this.emit('home');
				return;
			}
			if (e.key === 'End') {
				e.preventDefault();
				this.emit('end');
				return;
			}
			// Confirm keys (with keyup)
			if (CONFIRM_KEYS.includes(e.key)) {
				e.preventDefault();
				if (this.confirmKeyHeld) return;
				this.confirmKeyHeld = true;
				this.emit('confirmDown');
				return;
			}
			// Back keys (single press)
			if (e.key === 'Escape' || e.key === 'Backspace') {
				e.preventDefault();
				// If Escape just caused browser fullscreen exit, suppress back navigation
				if (e.key === 'Escape' && (fullscreenLocked || fullscreenJustExited)) return;
				this.emit('back');
				return;
			}
			// F2 - reload
			if (e.key === 'F2') {
				e.preventDefault();
				this.emit('reload');
				return;
			}
			// Printable character — type-ahead search
			if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
				this.typedCharCallback?.(e.key);
				return;
			}
		};

		this.keyupHandler = (e: KeyboardEvent) => {
			if (this.heldKey === e.key) clearRepeat();
			if (CONFIRM_KEYS.includes(e.key) && this.confirmKeyHeld) {
				this.confirmKeyHeld = false;
				this.emit('confirmUp');
			}
		};
		// Alt+Enter toggles fullscreen from anywhere and is never a confirm. Fields, switches and tabs
		// handle Enter themselves before a key press reaches the window, so this one is taken on its
		// way down and goes no further.
		this.fullscreenHandler = (e: KeyboardEvent) => {
			if (e.key !== 'Enter' || !e.altKey) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			if (!e.repeat) toggleFullscreen();
		};
		window.addEventListener('keydown', this.fullscreenHandler, true);
		window.addEventListener('keydown', this.keydownHandler);
		window.addEventListener('keyup', this.keyupHandler);
	}

	stop(): void {
		if (this.fullscreenHandler) {
			window.removeEventListener('keydown', this.fullscreenHandler, true);
			this.fullscreenHandler = null;
		}
		if (this.keydownHandler) {
			window.removeEventListener('keydown', this.keydownHandler);
			this.keydownHandler = null;
		}
		if (this.keyupHandler) {
			window.removeEventListener('keyup', this.keyupHandler);
			this.keyupHandler = null;
		}
		if (this.repeatTimer) clearTimeout(this.repeatTimer);
		if (this.repeatInterval) clearInterval(this.repeatInterval);
		this.repeatTimer = null;
		this.repeatInterval = null;
		this.heldKey = null;
		this.confirmKeyHeld = false;
	}

	on(action: string, callback: KeyboardCallback): void {
		this.callbacks.set(action, callback);
	}

	onTypedChar(callback: (char: string) => void): void {
		this.typedCharCallback = callback;
	}

	off(action: string): void {
		this.callbacks.delete(action);
	}

	private emit(action: KeyboardAction): void {
		const callback = this.callbacks.get(action);
		if (callback) callback();
	}
}

let globalKeyboardManager: KeyboardManager | null = null;

export function getKeyboardManager(): KeyboardManager {
	if (!globalKeyboardManager) globalKeyboardManager = new KeyboardManager();
	return globalKeyboardManager;
}
