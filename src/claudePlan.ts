import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { terminalLaunch, type AccountProfile } from './profiles';

const run = promisify(execFile);

interface AuthStatus {
	loggedIn?: unknown;
	authMethod?: unknown;
	subscriptionType?: unknown;
	planTier?: unknown;
	displayName?: unknown;
	email?: unknown;
}

export interface ClaudeAccount {
	plan?: string;
	accountName?: string;
}

const subscriptionNames = new Map([
	['free', 'Free'],
	['pro', 'Pro'],
	['max', 'Max'],
	['ultra', 'Ultra'],
	['team', 'Team'],
	['enterprise', 'Enterprise'],
]);

function subscriptionPlan({ authMethod, subscriptionType, planTier }: AuthStatus): string | undefined {
	if (authMethod === 'api_key' || authMethod === 'api_key_helper') {
		return 'API Key';
	}
	if (authMethod !== 'claude.ai') {
		return undefined;
	}
	if (planTier === 'max_5x') {
		return 'Max 5x';
	}
	if (planTier === 'max_20x') {
		return 'Max 20x';
	}
	if (planTier === 'pro') {
		return 'Pro';
	}
	return typeof subscriptionType === 'string' ? subscriptionNames.get(subscriptionType) : undefined;
}

function identityText(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export async function readClaudeAccount(profile: AccountProfile): Promise<ClaudeAccount> {
	const windows = process.platform === 'win32';
	const env = { ...process.env };
	for (const [key, value] of Object.entries(terminalLaunch(profile, 'open').env ?? {})) {
		const inheritedKey = windows ? Object.keys(env).find(name => name.toUpperCase() === key) : key;
		if (inheritedKey) {
			delete env[inheritedKey];
		}
		if (value !== null) {
			env[key] = value;
		}
	}
	const args = ['auth', 'status', '--json'];
	const options = { cwd: homedir(), env, windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 };
	try {
		const { stdout } = await run('claude', args, options).catch((error: NodeJS.ErrnoException) => {
			if (!windows || error.code !== 'ENOENT') {
				throw error;
			}
			// Windows npm installations can expose Claude through a command shim.
			return run(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'claude', ...args], options);
		});
		const status = JSON.parse(stdout.replace(/^\uFEFF/, '')) as AuthStatus | null;
		if (status?.loggedIn !== true) {
			return {};
		}
		return {
			plan: subscriptionPlan(status),
			accountName: identityText(status.email) ?? identityText(status.displayName),
		};
	} catch {
		return {};
	}
}
