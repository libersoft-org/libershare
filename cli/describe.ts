import type { NetworkMutationResponse, SetLISHNetworkEnabledResponse, UnverifiedLISH, UnverifiedLISHCode } from '@shared';

/** One line saying why a LISH is not verified. */
export function unverifiedReason(unverified: UnverifiedLISH & { code: UnverifiedLISHCode }): string {
	if (unverified.code === 'LISH_INVALID_SIGNATURE') return `the signature does not match: the content changed after signing, or ${unverified.publisher ?? 'the stated publisher'} did not sign it`;
	if (unverified.code === 'LISH_ID_MISMATCH') return `the ID does not belong to ${unverified.publisher ?? 'the publisher'}, who signed it`;
	return 'it is not signed, so nobody vouches for what is in it';
}

/** One line about a network write: done, saved but not applied, or nothing saved. */
export function describeMutation(response: NetworkMutationResponse<unknown>, done: string): string {
	if ('legacy' in response) return response.value ? `✓ Network ${done} (the server did not report whether it was applied)` : '✗ Network not found';
	if (!response.stored) return '✗ Network not found';
	return response.applied ? `✓ Network ${done}` : `! Network saved as ${done}, but the running node has not applied it yet`;
}

/** One line about turning a network on or off: done, saved but not applied, or not confirmed. */
export function describeEnabled(response: SetLISHNetworkEnabledResponse, done: string): string {
	if (response.stored === undefined && !(response.success && response.applied)) return `! Network change to ${done} was not confirmed by the server`;
	if (response.stored === false) return '✗ Network not found';
	return response.applied ? `✓ Network ${done}` : `! Network saved as ${done}, but the running node has not applied it yet`;
}
