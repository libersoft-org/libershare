import product from './product.json';

/** What a server reports about its own version and the newest release. */
export interface UpdateStatus {
	serverVersion: string;
	latestVersion: string | null;
	checkedAt: string | null;
	revision: number;
	state: 'disabled' | 'unknown' | 'checking' | 'ok' | 'error';
	/** A manual check is supported even when automatic checks are off. */
	available: boolean;
	enabled: boolean;
}

/** True for X.Y.Z that every installer can represent, including MSI. Version 0.0.0 marks a build without a version. */
export function isReleaseVersion(value: unknown): value is string {
	if (typeof value !== 'string' || value === '0.0.0') return false;
	const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,4})$/.exec(value);
	return match?.[0] === value && Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 65535;
}

/** False also when either value is not a release version. */
export function isNewerVersion(candidate: string, current: string): boolean {
	if (!isReleaseVersion(candidate) || !isReleaseVersion(current)) return false;
	const parts = current.split('.');
	for (const [index, part] of candidate.split('.').entries()) {
		const difference = Number(part) - Number(parts[index]);
		if (difference) return difference > 0;
	}
	return false;
}

interface Release {
	tag: string;
	sha: string;
}

const release = (product as { release?: Release }).release;
/** Tag and commit of the release this build was made from, null for any other build. */
export const productRelease: Release | null = release && isReleaseVersion(product.version) && release.tag === 'v' + product.version && typeof release.sha === 'string' && /^[a-f0-9]{40}$/.test(release.sha) ? release : null;
