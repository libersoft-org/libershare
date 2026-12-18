/** Answers a backend could give, shared by the tests of the commands. */

/** A LISH that is all here and shared. */
export const FILM = { id: 'aaaa1111-0000-4000-8000-000000000001', name: 'Film', created: '2026-03-01T10:00:00.000Z', totalSize: 1_610_612_736, fileCount: 3, directoryCount: 1, verifiedChunks: 1536, totalChunks: 1536, totalUploadedBytes: 5_242_880, totalDownloadedBytes: 0 };

/** A LISH that is being downloaded and shared meanwhile. */
export const ARCHIVE = { id: 'bbbb2222-0000-4000-8000-000000000002', name: 'Archive', created: '2026-04-02T08:30:00.000Z', totalSize: 20_971_520, fileCount: 1, directoryCount: 0, verifiedChunks: 8, totalChunks: 20, totalUploadedBytes: 0, totalDownloadedBytes: 8_388_608 };

/** A LISH without a name whose download stopped on an error. */
export const BROKEN = { id: 'bbbb3333-0000-4000-8000-000000000003', created: '2026-05-03T12:00:00.000Z', totalSize: 1024, fileCount: 2, directoryCount: 0, verifiedChunks: 0, totalChunks: 1, totalUploadedBytes: 0, totalDownloadedBytes: 0, errorCode: 'IO_NOT_FOUND', errorDetail: 'missing directory' };

/** What `lishs.list` answers for the three of them. */
export const LIST = { items: [FILM, ARCHIVE, BROKEN], verifying: null, pendingVerification: [], moving: [], uploadEnabled: [FILM.id, ARCHIVE.id], downloadEnabled: [ARCHIVE.id] };

/** What `lishs.get` answers for {@link ARCHIVE}. */
export const ARCHIVE_DETAIL = {
	...ARCHIVE,
	description: 'Backups of the lab',
	chunkSize: 1_048_576,
	checksumAlgo: 'sha256',
	directory: '/data/temp/Archive',
	publisher: '12D3KooWPublisher',
	files: [
		{ path: 'archive.tar', size: 20_971_520, permissions: '644', verifiedChunks: 8, totalChunks: 20 },
		{ path: 'empty.txt', size: 0, verifiedChunks: 0, totalChunks: 0 },
	],
	directories: [],
	checks: { signed: true, signatureValid: true, idMatchesPublisher: true },
};

/** What `settings.list` answers, cut down to what the commands read. */
export const SETTINGS = { storage: { downloadPath: '/data/finished' }, network: { autoStartSharing: true, autoStartDownloading: true } };

/** The detail an error of an unsigned LISH carries. */
export const UNSIGNED_DETAIL = JSON.stringify({ checks: { signed: false }, token: 'offer-token' });

/** What `transfer.getActiveTransfers` answers while the archive downloads and the film is being sent. */
export const TRANSFERS = [
	{ lishID: ARCHIVE.id, type: 'downloading', peers: 3, bytesPerSecond: 1_572_864 },
	{ lishID: FILM.id, type: 'uploading', peers: 2, bytesPerSecond: 524_288 },
	{ lishID: ARCHIVE.id, type: 'upload-enabled', peers: 0, bytesPerSecond: 0 },
];
