#!/usr/bin/env bun
// Generates app/tauri.conf.json, app/tauri.linux.conf.json and app/Info.plist
// from their committed *.template counterparts, substituting product metadata
// from shared/src/product.json (the single source of truth for branding).
//
// The generated files are gitignored. This script is invoked
// automatically by build.sh / build.bat before bundling and by build.rs
// before the Rust crate is compiled, so the configs always exist and stay
// in sync with product.json without any manual step.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const appDir = import.meta.dir;
const productJsonPath = join(appDir, '..', 'shared', 'src', 'product.json');

interface IProduct {
	name: string;
	version: string;
	identifier: string;
	github?: string;
	release?: { tag: string; sha: string };
}

const product = JSON.parse(readFileSync(productJsonPath, 'utf8')) as IProduct;
const mode = process.env.LISH_UPDATE_MODE || (product.release ? 'notify' : 'off');
if (!['off', 'notify', 'test', 'release'].includes(mode)) throw new Error('Invalid LISH_UPDATE_MODE');
if (mode !== 'off') {
	if (!product.release || product.release.tag !== 'v' + product.version || !/^[a-f0-9]{40}$/.test(product.release.sha)) throw new Error('Release metadata mismatch');
	if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(product.version) || product.version === '0.0.0') throw new Error('Invalid release version');
	if (!product.github || !/^https:\/\/github\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(product.github)) throw new Error('Invalid project repository');
}

function updaterKey(): string {
	const key = readFileSync(join(appDir, 'updater.pub'), 'utf8').trim();
	const [comment, encoded, ...rest] = Buffer.from(key, 'base64').toString('utf8').trim().split(/\r?\n/);
	const bytes = Buffer.from(encoded ?? '', 'base64');
	if (!/^[A-Za-z0-9+/]+=*$/.test(key) || !comment?.startsWith('untrusted comment:') || rest.length || bytes.length !== 42 || bytes.toString('ascii', 0, 2) !== 'Ed') throw new Error('Invalid updater public key');
	return key;
}

function endpoint(): string[] {
	if (mode === 'off') return [];
	if (mode !== 'test') return [product.github + '/releases/latest/download/latest.json'];
	const url = new URL(readFileSync(join(appDir, 'updater-test-url.txt'), 'utf8').trim());
	if (url.protocol !== 'https:' || !url.pathname.endsWith('/latest.json') || url.username || url.password || url.search || url.hash) throw new Error('Expected HTTPS URL of test latest.json');
	return [url.href];
}

const replacements: Record<string, string> = {
	'{{PRODUCT_NAME}}': product.name,
	'{{PRODUCT_NAME_LOWER}}': product.name.toLowerCase(),
	'{{PRODUCT_VERSION}}': product.version,
	'{{PRODUCT_IDENTIFIER}}': product.identifier,
	'{{UPDATER_PUBLIC_KEY}}': mode === 'release' || mode === 'test' ? updaterKey() : '',
	'{{UPDATER_ENDPOINTS}}': JSON.stringify(endpoint()),
};

const targets: Array<[template: string, output: string]> = [
	['tauri.conf.json.template', 'tauri.conf.json'],
	['tauri.linux.conf.json.template', 'tauri.linux.conf.json'],
	['Info.plist.template', 'Info.plist'],
];

/** A value as the text of an XML element: a product name may hold `&`, which would break the plist. */
function xmlText(value: string): string {
	return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function render(text: string, escape: (value: string) => string): string {
	let out = text;
	for (const [token, value] of Object.entries(replacements)) out = out.split(token).join(escape(value));
	return out;
}

let updated = 0;
for (const [templateName, outputName] of targets) {
	const templatePath = join(appDir, templateName);
	const outputPath = join(appDir, outputName);
	const rendered = render(readFileSync(templatePath, 'utf8'), outputName.endsWith('.plist') ? xmlText : value => value);
	const current = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : null;
	if (current === rendered) continue;
	writeFileSync(outputPath, rendered);
	console.log(`[sync-config] wrote ${outputName}`);
	updated++;
}

console.log(`[sync-config] ${product.name} v${product.version} (${product.identifier}) - ${updated} file(s) updated`);
