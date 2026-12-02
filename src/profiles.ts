import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export type ProviderId = 'codex' | 'claude';

export interface AccountProfile {
	provider: ProviderId;
	name: string;
	directory?: string;
}

const directoryPrefix = 'account-';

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

export function terminalLaunch(profile: AccountProfile, action: 'open' | 'login'): {
	command: string;
	env?: Record<string, string | null>;
} {
	if (profile.provider === 'codex') {
		return {
			command: action === 'login' ? 'codex login' : 'codex',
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
