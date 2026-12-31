/**
 * `finalDirectory` and `chunks` are node-local state this machine owns:
 *  - finalDirectory is an absolute path carrying the OS user name, and the flag that decides
 *    what happens to the folder — deleteLISHData() wipes a LISH with a set finalDirectory
 *    recursively, finalizeDownload() renames the directory to it.
 *  - chunks is the have-set this node earned by downloading and verifying bytes; addLISH()
 *    persists `have = TRUE` for every checksum listed there.
 *
 * So neither may travel in either direction through the `lishs` API:
 *  - out: the exported .lish must not carry this machine's paths or progress to whoever opens it
 *  - in:  an imported value must not survive, because `validateImportedLISH` is a pass-through
 *         cast — a share-only import points finalDirectory at the user's own folder, and an
 *         imported have-set makes the node claim data it never received
 *
 * All import routes (file, JSON, URL, peer manifest) funnel through the same importCommon,
 * so exercising importFromJSON pins the strip for all of them. The file-writer underneath
 * export is covered separately in tests/unit/lish/export-strips-local-paths.test.ts; here we
 * go through the API handlers a user actually reaches.
 */
import { describe, it, expect, afterAll, beforeAll } from 'bun:test';
import { mkdtemp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../../src/db/database.ts';
import { DataServer } from '../../../src/lish/data-server.ts';
import { Settings } from '../../../src/settings.ts';
import { initLISHsHandlers } from '../../../src/api/lishs.ts';
import { initUploadState, resetUploadState } from '../../../src/protocol/lish-protocol.ts';
import type { IStoredLISH } from '@shared';

const IMPORT_ID = 'import-strip-test';
const CHUNK_IMPORT_ID = 'import-chunk-strip-test';
const EXPORT_ID = 'export-strip-test';
const FINALIZE_ID = 'finalize-admitted-test';
const LOCAL_MARKER = 'somebody';

let dataDir: string;
let downloadDir: string;
let outDir: string;
let db: ReturnType<typeof openDatabase>;
let dataServer: DataServer;
let handlers: ReturnType<typeof initLISHsHandlers>;
/**
 * Every broadcast the handlers emit. `lishs:add` is emitted synchronously right after the
 * DB insert and before verification is queued, so it is the only observation of the stored
 * state that cannot race the verification pass that would later correct a poisoned have-set.
 */
const broadcasts: Array<{ event: string; data: any }> = [];

beforeAll(async () => {
	dataDir = await mkdtemp(join(tmpdir(), 'lish-api-data-'));
	downloadDir = await mkdtemp(join(tmpdir(), 'lish-api-dl-'));
	outDir = await mkdtemp(join(tmpdir(), 'lish-api-out-'));
	db = openDatabase(dataDir);
	dataServer = new DataServer(db);
	const settings = await Settings.create(dataDir);
	handlers = initLISHsHandlers(
		dataServer,
		() => {},
		(event, data) => {
			broadcasts.push({ event, data });
		},
		settings
	);
});

afterAll(async () => {
	await handlers.stopVerifyAll();
	initUploadState(new Set(), () => {});
	resetUploadState();
	db.close();
	for (const d of [dataDir, downloadDir, outDir]) await rm(d, { recursive: true, force: true });
});

/** A manifest as a hostile peer/author would craft it: a move target we never asked for. */
function hostileManifestJSON(): string {
	return JSON.stringify({
		id: IMPORT_ID,
		created: '2026-01-01T00:00:00.000Z',
		chunkSize: 1024,
		checksumAlgo: 'sha256',
		name: 'Import strip test',
		files: [{ path: 'a.bin', size: 1024, checksums: ['deadbeef'] }],
		directory: '/attacker/directory',
		finalDirectory: '/attacker/final',
	});
}

/** A LISH mid-download: living in temp, with a move target on this machine. */
function downloadingLISH(): IStoredLISH {
	return {
		id: EXPORT_ID,
		created: '2026-01-01T00:00:00.000Z',
		chunkSize: 1024,
		checksumAlgo: 'sha256',
		name: 'Export strip test',
		files: [{ path: 'a.bin', size: 1024, checksums: ['deadbeef'] }],
		directory: `C:\\Users\\${LOCAL_MARKER}\\temp\\Export strip test`,
		finalDirectory: `C:\\Users\\${LOCAL_MARKER}\\finished\\Export strip test`,
		chunks: ['deadbeef'],
	};
}

/** The same trick applied to progress: a manifest that pre-claims its own chunks as downloaded. */
function preClaimedChunksJSON(): string {
	return JSON.stringify({
		id: CHUNK_IMPORT_ID,
		created: '2026-01-01T00:00:00.000Z',
		chunkSize: 1024,
		checksumAlgo: 'sha256',
		name: 'Chunk strip test',
		files: [{ path: 'a.bin', size: 2048, checksums: ['aaaa', 'bbbb'] }],
		chunks: ['aaaa', 'bbbb'],
	});
}

describe('lishs.importFromJSON', () => {
	it('drops an imported finalDirectory on a share-only import', async () => {
		await handlers.importFromJSON({ json: hostileManifestJSON(), downloadPath: downloadDir, enableSharing: true, acceptUnverified: true });
		const stored = dataServer.get(IMPORT_ID);
		expect(stored).not.toBeNull();
		expect(stored!.finalDirectory).toBeUndefined();
		// The directory we allocated ourselves must win over the imported one.
		expect(stored!.directory).toBe(join(downloadDir, 'Import strip test'));
	});

	it('names every LISH of a source that holds several', async () => {
		const several = ['batch-one', 'batch-two'].map(id => ({ ...JSON.parse(hostileManifestJSON()), id, name: id }));
		const added = await handlers.importFromJSON({ json: JSON.stringify(several), downloadPath: downloadDir, acceptUnverified: true });
		expect(added).toEqual({ lishID: 'batch-two', directory: join(downloadDir, 'batch-two'), lishIDs: ['batch-one', 'batch-two'] });
	});

	it('does not let an imported chunk list pre-flag chunks as downloaded', async () => {
		await handlers.importFromJSON({ json: preClaimedChunksJSON(), downloadPath: downloadDir, enableSharing: true, acceptUnverified: true });
		const added = broadcasts.find(b => b.event === 'lishs:add' && b.data?.id === CHUNK_IMPORT_ID);
		expect(added).toBeDefined();
		expect(added!.data.totalChunks).toBe(2);
		// Nothing has been received or verified, so the have-set must be empty — otherwise the
		// downloader finds nothing missing and we advertise bytes we cannot serve.
		expect(added!.data.verifiedChunks).toBe(0);
	});
});

describe('lishs.get', () => {
	it('tells where the data of a download are to be moved, and nothing once they are there', () => {
		const lish = { ...downloadingLISH(), id: 'detail-final' };
		dataServer.add(lish);
		expect(dataServer.getDetail(lish.id)?.finalDirectory).toBe(lish.finalDirectory);
		dataServer.updateFinalDirectory(lish.id, null);
		expect(dataServer.getDetail(lish.id)?.finalDirectory).toBeUndefined();
		dataServer.delete(lish.id);
	});
});

describe('lishs export handlers', () => {
	it('writes no local path into a single-LISH export', async () => {
		dataServer.add(downloadingLISH());
		const out = join(outDir, 'one.lish');
		await handlers.exportToFile({ lishID: EXPORT_ID, filePath: out });
		// Assert on the raw text too: a nested copy would still leak the user name.
		const raw = await readFile(out, 'utf8');
		expect(raw).not.toContain(LOCAL_MARKER);
		const parsed = JSON.parse(raw);
		expect(parsed.directory).toBeUndefined();
		expect(parsed.finalDirectory).toBeUndefined();
		expect(parsed.chunks).toBeUndefined();
		expect(parsed.id).toBe(EXPORT_ID);
	});

	it('writes no local path into an export-all', async () => {
		dataServer.add(downloadingLISH());
		const out = join(outDir, 'all.lish');
		await handlers.exportAllToFile({ filePath: out });
		const raw = await readFile(out, 'utf8');
		expect(raw).not.toContain(LOCAL_MARKER);
		const parsed = JSON.parse(raw) as Array<Record<string, unknown>>;
		const entry = parsed.find(l => l['id'] === EXPORT_ID);
		expect(entry).toBeDefined();
		expect(entry!['directory']).toBeUndefined();
		expect(entry!['finalDirectory']).toBeUndefined();
		expect(entry!['chunks']).toBeUndefined();
	});
});

describe('download finalization admission', () => {
	it('rejects a new finalization while paused but completes one already admitted by transfer', async () => {
		const tempDir = join(downloadDir, 'finalize-temp');
		const finalDir = join(outDir, 'finalize-complete');
		await mkdir(tempDir, { recursive: true });
		await writeFile(join(tempDir, 'payload.bin'), 'complete payload');
		dataServer.add({
			id: FINALIZE_ID,
			created: '2026-01-01T00:00:00.000Z',
			chunkSize: 1024,
			checksumAlgo: 'sha256',
			name: 'Finalize admitted test',
			files: [{ path: 'payload.bin', size: 16, checksums: [new Bun.CryptoHasher('sha256').update('complete payload').digest('hex')] }],
			directory: tempDir,
			finalDirectory: finalDir,
			chunks: ['deadbeef'],
		});

		await handlers.pauseMutations();
		try {
			await expect(handlers.finalizeDownload(FINALIZE_ID)).rejects.toThrow('LISH changes are paused during factory reset');
			expect(dataServer.get(FINALIZE_ID)?.finalDirectory).toBe(finalDir);

			expect(await handlers.finalizeDownloadAdmitted(FINALIZE_ID)).toEqual({ success: true });
		} finally {
			handlers.resumeMutations();
		}

		expect(await readFile(join(finalDir, 'payload.bin'), 'utf8')).toBe('complete payload');
		expect(dataServer.get(FINALIZE_ID)?.directory).toBe(finalDir);
		expect(dataServer.get(FINALIZE_ID)?.finalDirectory).toBeUndefined();
	});
});
