import { getKeyboardManager } from './keyboard.ts';
import { getGamepadManager } from './gamepad.ts';
import { getMouseManager } from './mouse.ts';
import { emit, emitTypedChar } from '../areas.ts';
import { mouseSupportEnabled } from '../settings.ts';

class InputManager {
	private keyboardStarted = false;
	private gamepadStarted = false;
	private mouseStarted = false;
	private mouseSupportUnsub: (() => void) | null = null;

	start(): void {
		this.startKeyboard();
		this.startGamepad();
		// React to the mouseSupportEnabled setting: subscribe once, start/stop
		// the underlying MouseManager whenever the user flips the toggle.
		// `subscribe` fires synchronously with the current value, so this also
		// performs the initial startMouse() (or skips it).
		this.mouseSupportUnsub = mouseSupportEnabled.subscribe(enabled => {
			if (enabled) this.startMouse();
			else this.stopMouse();
		});
	}

	stop(): void {
		this.stopKeyboard();
		this.stopGamepad();
		this.mouseSupportUnsub?.();
		this.mouseSupportUnsub = null;
		this.stopMouse();
	}

	private startKeyboard(): void {
		if (this.keyboardStarted) return;
		const keyboard = getKeyboardManager();
		keyboard.on('up', () => emit('up'));
		keyboard.on('down', () => emit('down'));
		keyboard.on('left', () => emit('left'));
		keyboard.on('right', () => emit('right'));
		keyboard.on('pageUp', () => emit('pageUp'));
		keyboard.on('pageDown', () => emit('pageDown'));
		keyboard.on('home', () => emit('home'));
		keyboard.on('end', () => emit('end'));
		keyboard.on('confirmDown', () => emit('confirmDown'));
		keyboard.on('confirmUp', () => emit('confirmUp'));
		keyboard.on('back', () => emit('back'));
		keyboard.onTypedChar(char => emitTypedChar(char));
		keyboard.on('reload', () => window.location.reload());
		keyboard.start();
		this.keyboardStarted = true;
	}

	private stopKeyboard(): void {
		if (!this.keyboardStarted) return;
		const keyboard = getKeyboardManager();
		keyboard.off('up');
		keyboard.off('down');
		keyboard.off('left');
		keyboard.off('right');
		keyboard.off('confirmDown');
		keyboard.off('confirmUp');
		keyboard.off('back');
		keyboard.off('reload');
		keyboard.stop();
		this.keyboardStarted = false;
	}

	private startGamepad(): void {
		if (this.gamepadStarted) return;
		const gamepad = getGamepadManager();
		gamepad.on('up', () => emit('up'));
		gamepad.on('down', () => emit('down'));
		gamepad.on('left', () => emit('left'));
		gamepad.on('right', () => emit('right'));
		gamepad.on('aDown', () => emit('confirmDown'));
		gamepad.on('aUp', () => emit('confirmUp'));
		gamepad.on('aCancel', () => emit('confirmCancel'));
		gamepad.on('bDown', () => emit('back'));
		// SELECT + A/B/X/Y combos (emitted by gamepad manager only when SELECT is held)
		gamepad.on('pageDown', () => emit('pageDown'));
		gamepad.on('pageUp', () => emit('pageUp'));
		gamepad.on('end', () => emit('end'));
		gamepad.on('home', () => emit('home'));
		// START + Y = reload
		gamepad.on('reload', () => window.location.reload());
		gamepad.start();
		this.gamepadStarted = true;
	}

	private stopGamepad(): void {
		if (!this.gamepadStarted) return;
		const gamepad = getGamepadManager();
		// Stopped first: stopping cancels a press still held, and that has to reach its listener.
		gamepad.stop();
		gamepad.off('up');
		gamepad.off('down');
		gamepad.off('left');
		gamepad.off('right');
		gamepad.off('aDown');
		gamepad.off('aUp');
		gamepad.off('aCancel');
		gamepad.off('bDown');
		gamepad.off('pageDown');
		gamepad.off('pageUp');
		gamepad.off('end');
		gamepad.off('home');
		gamepad.off('reload');
		this.gamepadStarted = false;
	}

	private startMouse(): void {
		if (this.mouseStarted) return;
		const mouse = getMouseManager();
		mouse.on('back', () => emit('back'));
		mouse.start();
		this.mouseStarted = true;
	}

	private stopMouse(): void {
		if (!this.mouseStarted) return;
		const mouse = getMouseManager();
		mouse.off('back');
		mouse.stop();
		this.mouseStarted = false;
	}
}

let globalInputManager: InputManager | null = null;

function getInputManager(): InputManager {
	if (!globalInputManager) globalInputManager = new InputManager();
	return globalInputManager;
}

export function startInput(): void {
	getInputManager().start();
}

export function stopInput(): void {
	getInputManager().stop();
}
