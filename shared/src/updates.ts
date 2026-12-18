import product from './product.json';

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

// All installers must represent the same version, including MSI.
export function isReleaseVersion(value: unknown): value is string {
	if (typeof value !== 'string' || value === '0.0.0') return false;
	const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,4})$/.exec(value);
	return match?.[0] === value && Number(match[1]) <= 255 && Number(match[2]) <= 255 && Number(match[3]) <= 65535;
}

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
export const productRelease: Release | null = release && isReleaseVersion(product.version) && release.tag === 'v' + product.version && typeof release.sha === 'string' && /^[a-f0-9]{40}$/.test(release.sha) ? release : null;
