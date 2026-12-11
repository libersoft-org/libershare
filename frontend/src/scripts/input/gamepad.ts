import { get, writable } from 'svelte/store';
import { inputInitialDelay, inputRepeatDelay, gamepadDeadzone, increaseVolume, decreaseVolume } from '../settings.ts';
import { addNotification } from '../notifications.ts';
import { tt } from '../language.ts';
import { windowActive } from './focus.ts';
import { mergeGamepads } from './gamepad-merge.ts';
type GamepadCallback = () => void;
const SELECT_DIRECTIONS: Record<string, string> = { up: 'pageUp', down: 'pageDown', left: 'home', right: 'end' };
let globalGamepadManager: GamepadManager | null = null;
export const gamepadConnected = writable(false);

export class GamepadManager {
	private animationID: number | null = null;
	private deadzone: number;
	private callbacks: Map<string, GamepadCallback> = new Map();
	// Repeat tracking
	private firstInputTime = 0;
	private lastInputTime = 0;
	private volumeFirstTime = 0;
	private volumeLastTime = 0;
	private volumeButtonHeld: number | null = null;
	// Button state tracking (for A/B press/release)
	private previousButtons: boolean[] = [];
	// Per-button flag: was SELECT held at the moment this button went down? Used to suppress
	// normal release events (e.g. aUp) when the press was actually a SELECT+button combo.
	private pressWithSelect: boolean[] = [];
	// Indexes of the gamepads the previous poll read, to notice one that went away.
	private previousIndexes: number[] = [];
	// A gamepad was unplugged since the last poll. Kept apart from the indexes: another gamepad
	// may take the freed index before the next poll, and the two lists would then look the same.
	private unplugged = false;
	// Connection state
	private isConnected = false;
	private started = false;
	// Window-focus state from the shared windowActive store. Polling pauses when false.
	private active = false;
	private activeUnsub: (() => void) | null = null;
	private boundHandleConnect: (e: GamepadEvent) => void;
	private boundHandleDisconnect: (e: GamepadEvent) => void;

	constructor() {
		this.deadzone = get(gamepadDeadzone);
		gamepadDeadzone.subscribe(value => (this.deadzone = value));
		this.boundHandleConnect = this.handleConnect.bind(this);
		this.boundHandleDisconnect = this.handleDisconnect.bind(this);
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		// Listen for gamepad connection events
		window.addEventListener('gamepadconnected', this.boundHandleConnect);
		window.addEventListener('gamepaddisconnected', this.boundHandleDisconnect);
		// Pause/resume polling based on window focus so we don't react when the app is
		// defocused or minimized. Uses the shared windowActive store.
		this.activeUnsub = windowActive.subscribe(active => {
			this.active = active;
			if (active) {
				if (this.isConnected) this.startPolling();
			} else this.stopPolling();
		});
		// Check if gamepad is already connected
		if (navigator.getGamepads().some(Boolean)) {
			this.isConnected = true;
			gamepadConnected.set(true);
			if (this.active) this.startPolling();
		}
	}

	stop(): void {
		if (!this.started) return;
		this.started = false;
		window.removeEventListener('gamepadconnected', this.boundHandleConnect);
		window.removeEventListener('gamepaddisconnected', this.boundHandleDisconnect);
		this.activeUnsub?.();
		this.activeUnsub = null;
		this.stopPolling();
	}

	private handleConnect(e: GamepadEvent): void {
		addNotification(tt('common.gamepadConnected', { name: e.gamepad.id }), 'success');
		this.isConnected = true;
		gamepadConnected.set(true);
		if (this.started && this.active) this.startPolling();
	}

	private handleDisconnect(e: GamepadEvent): void {
		addNotification(tt('common.gamepadDisconnected', { name: e.gamepad.id }), 'warning');
		this.unplugged = true;
		// Another gamepad may still be plugged in; navigation stops only with the last one.
		if (navigator.getGamepads().some(gamepad => gamepad && gamepad.index !== e.gamepad.index)) return;
		this.isConnected = false;
		gamepadConnected.set(false);
		this.stopPolling();
	}

	private startPolling(): void {
		if (this.animationID !== null) return;
		this.poll();
	}

	private stopPolling(): void {
		if (this.animationID !== null) {
			cancelAnimationFrame(this.animationID);
			this.animationID = null;
		}
		// Nobody is left to see A released, so a press still open is cancelled: the last gamepad
		// going away, or the window losing focus, must not leave it waiting to confirm.
		if (this.previousButtons[0] && !this.pressWithSelect[0]) this.emit('aCancel');
		this.firstInputTime = 0;
		this.lastInputTime = 0;
		this.previousButtons = [];
		this.pressWithSelect = [];
		this.previousIndexes = [];
		this.unplugged = false;
	}

	on(key: string, callback: GamepadCallback): void {
		this.callbacks.set(key, callback);
	}

	off(key: string): void {
		this.callbacks.delete(key);
	}

	private emit(key: string): void {
		const callback = this.callbacks.get(key);
		if (callback) callback();
	}

	private poll = (): void => {
		if (!this.isConnected) return;
		const gamepads = navigator.getGamepads().filter((gamepad): gamepad is Gamepad => gamepad !== null);
		if (gamepads.length === 0) {
			// The last gamepad disappeared unexpectedly
			this.isConnected = false;
			gamepadConnected.set(false);
			this.animationID = null;
			this.stopPolling();
			return;
		}
		const { buttons, stickX: leftStickX, stickY: leftStickY } = mergeGamepads(gamepads);
		const now = Date.now();
		const indexes = gamepads.map(gamepad => gamepad.index);
		const gamepadLost = this.unplugged || this.previousIndexes.some(index => !indexes.includes(index));
		this.previousIndexes = indexes;
		this.unplugged = false;
		// A/B button press/release events
		this.handleButtons(buttons, gamepadLost);
		// Direction handling (D-pad + analog stick) with repeat
		this.handleDirections(buttons, leftStickX, leftStickY, now);
		// Volume handling (Y = decrease, X = increase) with repeat
		this.handleVolume(buttons, now);
		this.animationID = requestAnimationFrame(this.poll);
	};

	private handleButtons(buttons: boolean[], gamepadLost: boolean): void {
		const selectHeld = !!buttons[8];
		const startHeld = !!buttons[9];
		// A (0) - confirm, or pageDown when SELECT is held
		if (buttons[0] && !this.previousButtons[0]) {
			if (selectHeld) this.emit('pageDown');
			else if (!startHeld) this.emit('aDown');
		}
		// Emit aUp on release only if aDown was emitted on press (i.e. not a combo press).
		// previousSelectOnPress[n] tracks whether SELECT was held at the moment the button went down.
		// When a gamepad went away since the last poll, the button was not released by the user: the
		// press is cancelled, so unplugging a gamepad that holds A never confirms anything.
		if (!buttons[0] && this.previousButtons[0] && !this.pressWithSelect[0]) this.emit(gamepadLost ? 'aCancel' : 'aUp');
		// B (1) - back, or pageUp when SELECT is held
		if (buttons[1] && !this.previousButtons[1]) {
			if (selectHeld) this.emit('pageUp');
			else if (!startHeld) this.emit('bDown');
		}
		// X (3) - SELECT+X = end (X alone is handled in handleVolume as decrease volume)
		if (buttons[3] && !this.previousButtons[3] && selectHeld) this.emit('end');
		// Y (4) - SELECT+Y = home, START+Y = reload (Y alone is handled in handleVolume as increase volume)
		if (buttons[4] && !this.previousButtons[4]) {
			if (selectHeld) this.emit('home');
			else if (startHeld) this.emit('reload');
		}
		// Remember which buttons were pressed WITH select/start held (so release suppresses normal release events)
		for (let i = 0; i < buttons.length; i++) {
			if (buttons[i] && !this.previousButtons[i]) this.pressWithSelect[i] = selectHeld || startHeld;
			else if (!buttons[i]) this.pressWithSelect[i] = false;
		}
		this.previousButtons = [...buttons];
	}

	private handleDirections(buttons: boolean[], stickX: number, stickY: number, now: number): void {
		const directions: string[] = [];
		// D-pad (buttons 12-15)
		if (buttons[12]) directions.push('up');
		if (buttons[13]) directions.push('down');
		if (buttons[14]) directions.push('left');
		if (buttons[15]) directions.push('right');
		// Analog stick. With SELECT held a direction pages, and a stick pushed diagonally would move by a
		// page and jump to an end in the same step: only the axis pushed further counts then.
		const vertical = !buttons[8] || Math.abs(stickY) >= Math.abs(stickX);
		const horizontal = !buttons[8] || !vertical;
		if (vertical && stickY < -this.deadzone) directions.push('up');
		else if (vertical && stickY > this.deadzone) directions.push('down');
		if (horizontal && stickX < -this.deadzone) directions.push('left');
		else if (horizontal && stickX > this.deadzone) directions.push('right');
		// Deduplicate
		const uniqueDirections = [...new Set(directions)];
		if (uniqueDirections.length === 0) {
			this.firstInputTime = 0;
			return;
		}
		// Check repeat timing
		const delay = this.firstInputTime > 0 && now - this.firstInputTime > get(inputInitialDelay) ? get(inputRepeatDelay) : get(inputInitialDelay);
		if (now - this.lastInputTime >= delay) {
			// SELECT turns a direction into paging: up / down move by a page, left / right jump to the start / end.
			// One direction at a time then: two at once (a diagonal on the D-pad, or the D-pad with the
			// stick) would move by a page and jump to an end in the same step. The D-pad comes first.
			if (buttons[8]) this.emit(SELECT_DIRECTIONS[uniqueDirections[0]!]!);
			else for (const dir of uniqueDirections) this.emit(dir);
			this.lastInputTime = now;
			if (this.firstInputTime === 0) this.firstInputTime = now;
		}
	}

	private handleVolume(buttons: boolean[], now: number): void {
		// While SELECT or START is held, X/Y act as combo modifiers — suppress volume.
		if (buttons[8] || buttons[9]) {
			this.volumeButtonHeld = null;
			this.volumeFirstTime = 0;
			return;
		}
		const currentButton = buttons[4] ? 4 : buttons[3] ? 3 : null;
		if (currentButton === null) {
			this.volumeButtonHeld = null;
			this.volumeFirstTime = 0;
			return;
		}

		// New button or same held?
		if (this.volumeButtonHeld !== currentButton) {
			this.volumeButtonHeld = currentButton;
			this.volumeFirstTime = now;
			this.volumeLastTime = now;
			this.triggerVolume(currentButton);
			return;
		}

		// Check repeat timing
		const delay = now - this.volumeFirstTime > get(inputInitialDelay) ? get(inputRepeatDelay) : get(inputInitialDelay);
		if (now - this.volumeLastTime >= delay) {
			this.triggerVolume(currentButton);
			this.volumeLastTime = now;
		}
	}

	private triggerVolume(button: number): void {
		if (button === 4) increaseVolume();
		else if (button === 3) decreaseVolume();
	}
}

export function getGamepadManager(): GamepadManager {
	if (!globalGamepadManager) globalGamepadManager = new GamepadManager();
	return globalGamepadManager;
}
