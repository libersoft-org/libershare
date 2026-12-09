import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

// Library images are shown from blob: addresses (catalogImageURL); a policy without them shows nothing in the app.
it('lets the desktop app show pictures from blob addresses', () => {
	const template = readFileSync(new URL('../../../app/tauri.conf.json.template', import.meta.url), 'utf8');
	const images = /img-src([^;"]*)/.exec(template)?.[1]?.trim().split(/\s+/);
	expect(images).toContain('blob:');
	expect(images).toContain("'self'");
});
