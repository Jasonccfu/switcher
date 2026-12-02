import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { terminalLaunch, type AccountProfile } from './profiles';

interface AuthStatus {
	loggedIn: boolean;
	authMethod?: unknown;
	configDirectory?: unknown;
	loginExpiresAt?: unknown;
	subscriptionType?: unknown;
	planTier?: unknown;
	displayName?: unknown;
	email?: unknown;
}

export interface ClaudeAccount {
	loggedIn?: true;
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

function parseAuthStatus(stdout: string): AuthStatus | undefined {
	try {
		const status: unknown = JSON.parse(stdout.replace(/^\uFEFF/, ''));
		if (status && typeof status === 'object' && 'loggedIn' in status && typeof status.loggedIn === 'boolean') {
			return status as AuthStatus;
		}
	} catch {
		// CLI diagnostics and credential details stay out of errors.
	}
}

function authFailure(error: { code?: unknown; killed?: unknown; stderr?: unknown }): Error {
	if (error.code === 'ENOENT' || error.code === 9009 || error.code === 127) {
		return new Error('找不到 Claude Code CLI。請確認已安裝，並重新開啟 VS Code 以讀取 PATH。');
	}
	if (error.killed === true) {
		return new Error('確認 Claude Code 帳號逾時，請再試一次。');
	}
	if (typeof error.stderr === 'string' && /CLAUDE_CODE_GIT_BASH_PATH|requires Git Bash|requires Git for Windows/i.test(error.stderr)) {
		return new Error('Claude Code 找不到 Git Bash。請安裝 Git for Windows，或設定 CLAUDE_CODE_GIT_BASH_PATH。');
	}
	return new Error('Claude Code 無法確認登入狀態。請確認 CLI 版本和這個 profile 的設定。');
}

function runClaudeCommand(executable: string, args: string[], options: ExecFileOptionsWithStringEncoding): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(executable, args, options, (error, stdout, stderr) => {
			if (error) {
				reject(Object.assign(error, { stdout, stderr }));
			} else {
				resolve(stdout);
			}
		});
	});
}

async function readAuthStatus(profile: AccountProfile, cwd: string, executable?: string, configDirectory?: string): Promise<AuthStatus> {
	const windows = process.platform === 'win32';
	const env = { ...process.env };
	const overrides = terminalLaunch(profile, 'open').env ?? {};
	if (configDirectory) {
		overrides.CLAUDE_CONFIG_DIR = configDirectory;
	}
	for (const [key, value] of Object.entries(overrides)) {
		for (const inheritedKey of Object.keys(env)) {
			if ((windows ? inheritedKey.toUpperCase() : inheritedKey) === key) {
				delete env[inheritedKey];
			}
		}
		if (value !== null) {
			env[key] = value;
		}
	}
	const args = ['auth', 'status', '--json'];
	const options: ExecFileOptionsWithStringEncoding = { cwd, env, windowsHide: true, timeout: 10_000, maxBuffer: 64 * 1024, encoding: 'utf8' };
	// Use the terminal's Windows command resolution for both native installs and npm shims.
	const useCmd = windows && !executable;
	const command = executable ?? (useCmd ? process.env.ComSpec || 'cmd.exe' : 'claude');
	let stdout: string;
	try {
		stdout = await runClaudeCommand(command, useCmd ? ['/d', '/c', 'claude', ...args] : args, options);
	} catch (error) {
		const failure = error as { code?: unknown; killed?: unknown; stderr?: unknown; stdout?: unknown };
		if (failure.code === 1 && typeof failure.stdout === 'string') {
			const status = parseAuthStatus(failure.stdout);
			if (status?.loggedIn === false) {
				return status;
			}
		}
		throw authFailure(failure);
	}
	const status = parseAuthStatus(stdout);
	if (!status) {
		throw new Error('Claude Code 回傳的登入狀態格式無法辨識。請更新 Claude Code CLI 後再試。');
	}
	return status;
}

async function sameDirectory(expected: string, actual: string): Promise<boolean> {
	const normalized = (directory: string) => process.platform === 'win32' ? resolve(directory).toLowerCase() : resolve(directory);
	if (normalized(expected) === normalized(actual)) {
		return true;
	}
	try {
		return normalized(await realpath(expected)) === normalized(await realpath(actual));
	} catch {
		return false;
	}
}

export async function verifyClaudeAccount(
	profile: AccountProfile,
	cwd = homedir(),
	executable?: string,
	defaultConfigDirectory?: string,
): Promise<ClaudeAccount> {
	const configDirectory = profile.directory ?? defaultConfigDirectory;
	const status = await readAuthStatus(profile, cwd, executable, configDirectory);
	if (!status.loggedIn || status.authMethod === 'none') {
		throw new Error('這個 Claude Code profile 尚未登入。請展開帳號並選擇「登入」。');
	}
	if (configDirectory && status.configDirectory !== undefined &&
		(typeof status.configDirectory !== 'string' || !status.configDirectory || !await sameDirectory(configDirectory, status.configDirectory))) {
		throw new Error('Claude Code 使用了不同的設定目錄。請檢查 CLAUDE_CONFIG_DIR 設定後再試。');
	}
	if (typeof status.loginExpiresAt === 'string' && Date.parse(status.loginExpiresAt) <= Date.now()) {
		throw new Error('這個 Claude Code profile 的登入已過期。請展開帳號並選擇「登入」。');
	}
	return {
		loggedIn: true,
		plan: subscriptionPlan(status),
		accountName: identityText(status.email) ?? identityText(status.displayName),
	};
}

export async function readClaudeAccount(
	profile: AccountProfile,
	cwd?: string,
	executable?: string,
	defaultConfigDirectory?: string,
): Promise<ClaudeAccount> {
	return verifyClaudeAccount(profile, cwd, executable, defaultConfigDirectory).catch(() => ({}));
}
