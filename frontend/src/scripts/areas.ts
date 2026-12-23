import { writable, get } from 'svelte/store';
import { play } from './audio.ts';
import { type Position } from './navigationLayout.ts';
// Types
export type Direction = 'up' | 'down' | 'left' | 'right';
export type InputAction = Direction | 'pageUp' | 'pageDown' | 'home' | 'end' | 'confirmDown' | 'confirmUp' | 'confirmCancel' | 'back';
export type AreaHandlers = {
	up?: () => boolean;
	down?: () => boolean;
	left?: () => boolean;
	right?: () => boolean;
	pageUp?: () => void;
	pageDown?: () => void;
	home?: () => void;
	end?: () => void;
	typedChar?: (char: string) => void;
	confirmDown?: () => void;
	confirmUp?: () => void;
	confirmCancel?: () => void;
	back?: () => void;
	onActivate?: () => void;
};
// Stores
export const areaLayout = writable<Record<string, Position>>({});
export const activeArea = writable<string | null>(null);
// Internal handlers map
const areaHandlers = new Map<string, AreaHandlers>();
// The handlers that got a confirm press which has not ended yet. An ID is not enough, because a page and
// the menu it returns to use the same one.
let pressed: AreaHandlers | null = null;

function cancelConfirm(): void {
	pressed?.confirmCancel?.();
	pressed = null;
}

// Clear all areas (used on navigation/page change)
export function clearLayout(): void {
	areaLayout.set({});
	areaHandlers.clear();
	activeArea.set(null);
}

/**
 * Register an area with handlers and position.
 * This is the ONLY way to register areas - ensures consistency.
 *
 * @param areaID - Unique identifier for the area
 * @param handlers - Navigation handlers for this area
 * @param position - Position in the spatial layout (required)
 * @returns Cleanup function that removes the area
 */
export function useArea(areaID: string, handlers: AreaHandlers, position: Position): () => void {
	// Register handlers
	areaHandlers.set(areaID, handlers);
	// Register position
	areaLayout.update(layout => ({ ...layout, [areaID]: position }));
	// Return cleanup function - only unregister if our handlers are still the active ones
	// (prevents race conditions when components sharing the same areaID overlap during transitions)
	return () => {
		if (areaHandlers.get(areaID) === handlers) {
			areaHandlers.delete(areaID);
			areaLayout.update(layout => {
				const { [areaID]: _, ...rest } = layout;
				return rest;
			});
			if (get(activeArea) === areaID) activeArea.set(null);
		}
	};
}

// Activation
export function activateArea(areaID: string): void {
	const handlers = areaHandlers.get(areaID);
	if (handlers) {
		const wasActive = get(activeArea) === areaID;
		// A press belongs to the area it began in. Released here, it would confirm something the user did not choose.
		if (pressed !== handlers) cancelConfirm();
		activeArea.set(areaID);
		// Only fire onActivate when actually transitioning into this area.
		// Re-activating the already-active area would re-trigger scrollIntoView,
		// which is jarring for mouse hover (one mouseenter per row in a long list).
		if (!wasActive) handlers.onActivate?.();
	}
}

// Navigation
export function areaNavigate(direction: Direction): boolean {
	const layout = get(areaLayout);
	const current = get(activeArea);
	if (!current || !(current in layout)) return false;
	const currentPos = layout[current]!;
	const target = findAreaInDirection(layout, currentPos, direction);
	if (target) {
		activateArea(target);
		return true;
	}
	return false;
}

function findAreaInDirection(layout: Record<string, Position>, currentPos: Position, direction: Direction): string | null {
	const { x, y } = currentPos;
	if (direction === 'left' || direction === 'right') {
		// Horizontal - must stay on same Y, find closest X in direction
		let closest: string | null = null;
		let closestX = direction === 'left' ? -Infinity : Infinity;
		for (const [id, pos] of Object.entries(layout)) {
			if (pos.y !== y) continue;
			if (direction === 'left') {
				if (pos.x < x && pos.x > closestX) {
					closestX = pos.x;
					closest = id;
				}
			} else {
				if (pos.x > x && pos.x < closestX) {
					closestX = pos.x;
					closest = id;
				}
			}
		}
		return closest;
	} else {
		// Vertical - find closest Y in direction, then closest X
		let closest: string | null = null;
		let closestY = direction === 'up' ? -Infinity : Infinity;
		let closestDistance = Infinity;
		for (const [id, pos] of Object.entries(layout)) {
			const validDirection = direction === 'up' ? pos.y < y : pos.y > y;
			if (!validDirection) continue;
			const betterY = direction === 'up' ? pos.y > closestY : pos.y < closestY;
			const sameY = pos.y === closestY;
			const distance = Math.abs(pos.x - x);
			if (betterY || (sameY && distance < closestDistance)) {
				closestY = pos.y;
				closestDistance = distance;
				closest = id;
			}
		}
		return closest;
	}
}

// Input emission - called by input system
export function emit(action: InputAction): void {
	const current = get(activeArea);
	if (!current) return;
	const handlers = areaHandlers.get(current);
	if (!handlers) return;
	// Handle confirm state
	if (action === 'confirmDown') {
		pressed = handlers;
		handlers.confirmDown?.();
		return;
	}
	if (action === 'confirmUp') {
		if (pressed !== handlers) return cancelConfirm();
		pressed = null;
		play('confirm');
		handlers.confirmUp?.();
		return;
	}
	if (action === 'confirmCancel') {
		cancelConfirm();
		return;
	}
	if (action === 'pageUp' || action === 'pageDown' || action === 'home' || action === 'end') {
		handlers[action]?.();
		return;
	}
	if (action === 'back') {
		cancelConfirm();
		play('back');
		handlers.back?.();
		return;
	}
	// Direction actions
	cancelConfirm();
	const directionHandler = handlers[action as Direction];
	// Handler returns true only if it actually handled the navigation (moved to next item inside)
	// If handler returns false or doesn't exist, automatically navigate to next area
	const handled = directionHandler ? directionHandler() : false;
	if (!handled) {
		const navigated = areaNavigate(action as Direction);
		// Only play move sound if we actually moved somewhere
		if (navigated) play('move');
	} else play('move');
}

export function emitTypedChar(char: string): void {
	const current = get(activeArea);
	if (!current) return;
	const handlers = areaHandlers.get(current);
	handlers?.typedChar?.(char);
}
