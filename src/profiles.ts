import { lstat, mkdir, readdir, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

export const providerIds = ['codex', 'claude'] as const;
export type ProviderId = typeof providerIds[number];
export const providerLabels: Record<ProviderId, string> = { codex: 'Codex', claude: 'Claude Code' };

export interface AccountProfile {
	provider: ProviderId;
	name: string;
	directory?: string;
}

export const directoryPrefix = 'account-';

export function validateProfileName(name: string): string | undefined {
	if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _-]{0,39}$/u.test(name.trim().normalize())) {
		return 'Enter 1–40 characters, starting with a letter or number. Use letters, numbers, spaces, hyphens, or underscores.';
	}
	return undefined;
}

export async function createProfile(storagePath: string, provider: ProviderId, name: string): Promise<AccountProfile> {
	const validationError = validateProfileName(name);
	if (validationError) {
		throw new Error(validationError);
	}

	const profileName = name.trim().normalize();
	const providerDirectory = join(storagePath, 'profiles', provider);
	const directory = join(providerDirectory, directoryPrefix + profileName);
	await mkdir(providerDirectory, { recursive: true, mode: 0o700 });
	try {
		await mkdir(directory, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
			throw new Error(`An account named “${profileName}” already exists for this provider.`);
		}
		throw error;
	}
	return { provider, name: profileName, directory };
}

export async function listProfiles(storagePath: string, provider: ProviderId): Promise<AccountProfile[]> {
	const providerDirectory = join(storagePath, 'profiles', provider);
	try {
		const entries = await readdir(providerDirectory, { withFileTypes: true });
		return entries
			.filter(entry => entry.isDirectory() && entry.name.startsWith(directoryPrefix))
			.map(entry => ({
				provider,
				name: entry.name.slice(directoryPrefix.length),
				directory: join(providerDirectory, entry.name),
			}))
			.sort((left, right) => left.name.localeCompare(right.name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return [];
		}
		throw error;
	}
}

export async function deleteProfile(
	storagePath: string,
	profile: AccountProfile,
	remove: (directory: string) => Promise<void>,
): Promise<void> {
	if (!profile.directory || !providerIds.includes(profile.provider)
		|| validateProfileName(profile.name) || profile.name !== profile.name.trim().normalize()) {
		throw new Error('Choose a named profile to delete.');
	}
	const storageDirectory = resolve(storagePath);
	const segments = ['profiles', profile.provider, directoryPrefix + profile.name];
	if (relative(join(storageDirectory, ...segments), resolve(profile.directory)) !== '') {
		throw new Error('The profile directory does not match this account.');
	}

	let target: string;
	try {
		if (!(await lstat(storageDirectory)).isDirectory()) {
			throw new Error('The profile storage must be a directory.');
		}
		const canonicalStorage = await realpath(storageDirectory);
		let directory = canonicalStorage;
		for (const segment of segments) {
			directory = join(directory, segment);
			if (!(await lstat(directory)).isDirectory()) {
				throw new Error('The profile path must contain only directories.');
			}
		}
		target = await realpath(directory);
		if (relative(join(canonicalStorage, ...segments), target) !== '') {
			throw new Error('The profile directory is outside its expected storage path.');
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return;
		}
		throw error;
	}
	await remove(target);
}

export function terminalLaunch(profile: AccountProfile, action: 'open' | 'login'): {
	command: string;
	env?: Record<string, string | null>;
} {
	if (profile.provider === 'codex') {
		return {
			command: action === 'login' ? 'codex login --device-auth' : 'codex',
			env: profile.directory ? {
				CODEX_HOME: profile.directory,
				CODEX_SQLITE_HOME: null,
				CODEX_ACCESS_TOKEN: null,
				CODEX_API_KEY: null,
				OPENAI_API_KEY: null,
			} : undefined,
		};
	}

	return {
		command: action === 'login' ? 'claude auth login' : 'claude',
		env: profile.directory ? {
			CLAUDE_CONFIG_DIR: profile.directory,
			ANTHROPIC_API_KEY: null,
			ANTHROPIC_AUTH_TOKEN: null,
			ANTHROPIC_PROFILE: null,
			CLAUDE_CODE_OAUTH_TOKEN: null,
			CLAUDE_CODE_OAUTH_REFRESH_TOKEN: null,
		} : undefined,
	};
}
