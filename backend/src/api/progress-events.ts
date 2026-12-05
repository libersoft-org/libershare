/** Longest a progress value of one item is held back before it is passed on. */
export const PROGRESS_EVENT_INTERVAL_MS = 100;

/**
 * Pass on at most one progress value per item in `intervalMs`.
 *
 * Hashing and copying report once per chunk, which for a large file is thousands of events a
 * second. Each one is a message a subscribed client has to take in order, and over the desktop
 * app's pipe the reply to an unrelated request waits behind all of them. A progress value
 * replaces the one before it, so the values in between are not needed. The newest value held
 * back is sent before any other event goes out, so every item still ends on its real last value.
 *
 * `itemOf` names the item a value reports on. It returns undefined for an event that is not
 * such a value (a list, a start, an end); those are never held back.
 */
export function coalesceProgress<T>(send: (event: T) => void, itemOf: (event: T) => string | undefined, intervalMs: number = PROGRESS_EVENT_INTERVAL_MS): (event: T) => void {
	let held: T | undefined;
	let heldItem: string | undefined;
	let lastItem: string | undefined;
	let lastSent = 0;
	return event => {
		const item = itemOf(event);
		if (held !== undefined && item !== heldItem) {
			send(held);
			held = undefined;
		}
		const now = Date.now();
		if (item !== undefined && item === lastItem && now - lastSent < intervalMs) {
			held = event;
			heldItem = item;
			return;
		}
		held = undefined;
		if (item !== undefined) {
			lastItem = item;
			lastSent = now;
		}
		send(event);
	};
}
