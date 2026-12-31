import { JSON_NOTES, Refusal, shellJSON, type Command } from '../command.ts';
import { json, print } from '../output.ts';

/** `call`: any method of the API, for what no command covers. */
export const call: Command = {
	name: 'call',
	summary: 'Call any method of the backend API and print its answer as JSON',
	args: ['<method>', '[params-json]'],
	notes: [`The parameters are one JSON object, such as ${shellJSON('{"lishID":"..."}')}; without them the method gets none.`, process.platform === 'win32' ? 'An example for cmd: libershare-cli call lishs.get "{\\"lishID\\":\\"<id>\\"}"' : 'An example: libershare-cli call lishs.get \'{"lishID":"<id>"}\'', ...JSON_NOTES],
	run: async invocation => {
		const method = invocation.args[0]!;
		const typed = invocation.args[1];
		let params: Record<string, unknown> | undefined;
		if (typed !== undefined) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(typed);
			} catch {
				parsed = undefined;
			}
			if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Refusal(`The parameters must be a JSON object, such as ${shellJSON('{"lishID":"..."}')}${JSON_NOTES.length > 0 ? '; the help shows how its quotes are typed' : ''}`, 'call');
			params = parsed as Record<string, unknown>;
		}
		const { api, redact } = await invocation.connect();
		const answer = await api.call<unknown>(method, params);
		// An answer without a result is `undefined` here, which JSON has no word for.
		print(json(answer, 2, redact));
	},
};
