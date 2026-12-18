import { expect, spyOn, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { runVerification } from '../../../src/lish/lish.ts';
import type { IStoredLISH } from '@shared';

const FILES = 6;

/** How many times a verification of FILES files loads the whole manifest. */
async function manifestLoads(dataset: 'whole' | 'empty' | 'no directory'): Promise<number> {
	const base = await mkdtemp(join(tmpdir(), 'lish-verify-reads-'));
	const directory = join(base, 'dataset');
	const contents = Array.from({ length: FILES }, (_, index) => `DAT${index}`);
	const checksums = contents.map(content => new Bun.CryptoHasher('sha256').update(content).digest('hex'));
	const db = openDatabase(base);
	const data = new DataServer(db);
	const manifest: IStoredLISH = { id: crypto.randomUUID(), created: '2026-01-01T00:00:00Z', directory, chunkSize: 4, checksumAlgo: 'sha256', files: checksums.map((checksum, index) => ({ path: `file-${index}.bin`, size: 4, checksums: [checksum] })), chunks: checksums };
	data.add(manifest);
	try {
		if (dataset !== 'no directory') await mkdir(directory);
		if (dataset === 'whole') for (const [index, content] of contents.entries()) await writeFile(join(directory, `file-${index}.bin`), content);
		data.resetVerification(manifest.id);
		const loads = spyOn(data, 'get');
		await runVerification(data, manifest.id, () => {});
		expect(data.isVerified(manifest.id)).toBe(dataset === 'whole');
		return loads.mock.calls.length;
	} finally {
		db.close();
		await rm(base, { recursive: true, force: true });
	}
}

for (const dataset of ['whole', 'empty', 'no directory'] as const) {
	test(`a verification loads the whole manifest once, not once for each file (dataset: ${dataset})`, async () => {
		expect(await manifestLoads(dataset)).toBe(1);
	});
}
