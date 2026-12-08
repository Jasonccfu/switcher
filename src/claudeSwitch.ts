import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withLocks, type LockSpec } from './claudeLocks';

/**
 * Switches the Claude Code login that every Claude Code client on this machine
 * uses (the VS Code panel included) by swapping the OAuth credential and the
 * `oauthAccount` entry, the same approach as realiti4/claude-swap. Each Switcher
 * profile directory is the backup slot of one account.
 */

type Json = Record<string, unknown>;

export interface ClaudeHome {
	credentialsFile: string;
	configFile: string;
	configHome: string;
}

export interface OAuthAccount {
	accountUuid?: string;
	emailAddress?: string;
	displayName?: string;
	[key: string]: unknown;
}

export interface SwitchOptions {
	live: ClaudeHome;
	/** Profile directory of the account to activate. */
	target: string;
	/** Every profile directory, used to find the slot that owns the outgoing login. */
	slots: readonly string[];
	/** Creates a slot for an outgoing login that no profile owns, so its refresh token is kept. */
	adoptSlot(owner: OAuthAccount | undefined): Promise<string>;
	lockTimeoutMs?: number;
}

export interface SwitchResult {
	email?: string;
	backedUp?: string;
	alreadyActive?: true;
}

interface Login {
	credentials: Json;
	config: Json;
}

interface Journal {
	file: string;
	original?: string;
}

const defaultLockTimeoutMs = 9_000;
const credentialStaleMs = 60_000;
const configStaleMs = 10_000;

export function claudeHome(configDirectory?: string, home = homedir()): ClaudeHome {
	if (configDirectory) {
		return {
			credentialsFile: join(configDirectory, '.credentials.json'),
			configFile: join(configDirectory, '.claude.json'),
			configHome: configDirectory,
		};
	}
	const configHome = join(home, '.claude');
	return { credentialsFile: join(configHome, '.credentials.json'), configFile: join(home, '.claude.json'), configHome };
}

function slotHome(directory: string): ClaudeHome {
	return claudeHome(directory);
}

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readText(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

async function readJson(file: string): Promise<Json> {
	const text = await readText(file);
	if (text === undefined || !text.trim()) {
		return {};
	}
	let value: unknown;
	try {
		value = JSON.parse(text.replace(/^﻿/, ''));
	} catch {
		// File contents may hold tokens, so they stay out of the error.
		throw new Error(`無法讀取 Claude Code 檔案 ${file}，格式不是有效的 JSON。`);
	}
	if (!isObject(value)) {
		throw new Error(`無法讀取 Claude Code 檔案 ${file}，格式不正確。`);
	}
	return value;
}

async function readLogin(home: ClaudeHome): Promise<Login> {
	const [credentials, config] = await Promise.all([readJson(home.credentialsFile), readJson(home.configFile)]);
	return { credentials, config };
}

function oauthOf(login: Login): Json | undefined {
	const oauth = login.credentials.claudeAiOauth;
	return isObject(oauth) && (typeof oauth.refreshToken === 'string' || typeof oauth.accessToken === 'string') ? oauth : undefined;
}

function accountOf(login: Login): OAuthAccount | undefined {
	return isObject(login.config.oauthAccount) ? login.config.oauthAccount as OAuthAccount : undefined;
}

function uuidOf(login: Login): string | undefined {
	const fromToken = oauthOf(login)?.accountUuid;
	if (typeof fromToken === 'string' && fromToken) {
		return fromToken;
	}
	const fromConfig = accountOf(login)?.accountUuid;
	return typeof fromConfig === 'string' && fromConfig ? fromConfig : undefined;
}

function expiresOf(oauth: Json | undefined): number {
	return typeof oauth?.expiresAt === 'number' ? oauth.expiresAt : 0;
}

function withKey(source: Json, key: string, value: unknown): Json {
	const { [key]: _removed, ...rest } = source;
	return value === undefined ? rest : { ...rest, [key]: value };
}

function organizationOf(login: Login): unknown {
	return login.credentials.organizationUuid ?? oauthOf(login)?.organizationUuid ?? accountOf(login)?.organizationUuid;
}

async function writeJson(file: string, value: Json, journal: Journal[]): Promise<void> {
	journal.push({ file, original: await readText(file) });
	const text = `${JSON.stringify(value, null, 2)}\n`;
	const temporary = `${file}.switcher-${randomBytes(6).toString('hex')}.tmp`;
	try {
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, file);
	} catch {
		await rm(temporary, { force: true }).catch(() => {});
		// Windows refuses to rename over a file another process holds open.
		await writeFile(file, text, { mode: 0o600 });
	}
}

async function rollback(journal: readonly Journal[]): Promise<void> {
	for (const { file, original } of [...journal].reverse()) {
		await (original === undefined ? rm(file, { force: true }) : writeFile(file, original)).catch(() => {});
	}
}

function liveLocks(live: ClaudeHome): LockSpec[] {
	return [
		{ path: join(live.configHome, '.oauth_refresh.lock'), staleMs: credentialStaleMs },
		{ path: `${live.configHome}.lock`, staleMs: credentialStaleMs },
		{ path: `${live.configFile}.lock`, staleMs: configStaleMs },
	];
}

async function findOwner(slots: readonly string[], uuid: string | undefined, exclude?: string): Promise<{ directory: string; login: Login } | undefined> {
	if (!uuid) {
		return undefined;
	}
	for (const directory of slots) {
		if (directory === exclude) {
			continue;
		}
		const login = await readLogin(slotHome(directory)).catch(() => undefined);
		if (login && uuidOf(login) === uuid) {
			return { directory, login };
		}
	}
}

/** Saves the outgoing live login into the slot that owns it. Returns that slot when anything was written. */
async function backUpLive(live: Login, options: SwitchOptions, journal: Journal[]): Promise<string | undefined> {
	const liveOauth = oauthOf(live);
	if (!liveOauth) {
		return undefined;
	}
	const liveUuid = uuidOf(live);
	const liveAccount = accountOf(live);
	const owner = await findOwner(options.slots, liveUuid, options.target);
	if (owner) {
		const slotOauth = oauthOf(owner.login);
		// A newer slot copy means the live token was already superseded; keep the newer one.
		const slotRefresh = slotOauth?.refreshToken;
		if (typeof slotRefresh === 'string' && (expiresOf(slotOauth) > expiresOf(liveOauth) || slotRefresh === liveOauth.refreshToken)) {
			return undefined;
		}
		const home = slotHome(owner.directory);
		await writeJson(home.credentialsFile, withKey({ ...owner.login.credentials, claudeAiOauth: liveOauth }, 'organizationUuid', organizationOf(live)), journal);
		if (liveAccount && liveAccount.accountUuid === liveUuid) {
			await writeJson(home.configFile, { ...owner.login.config, oauthAccount: liveAccount }, journal);
		}
		return owner.directory;
	}
	const directory = await options.adoptSlot(liveAccount);
	const home = slotHome(directory);
	await writeJson(home.credentialsFile, withKey({ claudeAiOauth: liveOauth }, 'organizationUuid', organizationOf(live)), journal);
	await writeJson(home.configFile, withKey({}, 'oauthAccount', liveAccount), journal);
	return directory;
}

/**
 * Refresh tokens are single-use, so only one copy may hold it. Once a slot's login
 * is live, the slot keeps its identity but hands the refresh token to the live copy;
 * the token comes back to the slot when another account is activated.
 */
async function handOff(directory: string, login: Login, journal: Journal[]): Promise<void> {
	const oauth = oauthOf(login);
	if (oauth && 'refreshToken' in oauth) {
		const { refreshToken: _handedOff, ...rest } = oauth;
		await writeJson(slotHome(directory).credentialsFile, { ...login.credentials, claudeAiOauth: rest }, journal);
	}
}

async function inTransaction<T>(task: (journal: Journal[]) => Promise<T>): Promise<T> {
	const journal: Journal[] = [];
	try {
		return await task(journal);
	} catch (error) {
		await rollback(journal);
		throw error;
	}
}

export async function switchClaudeAccount(options: SwitchOptions): Promise<SwitchResult> {
	const locks = liveLocks(options.live);
	return withLocks(locks, options.lockTimeoutMs ?? defaultLockTimeoutMs, () => inTransaction(async journal => {
		// Read under the locks: Claude Code may refresh the live token right up to this point.
		const [target, live] = await Promise.all([readLogin(slotHome(options.target)), readLogin(options.live)]);
		const targetOauth = oauthOf(target);
		const targetUuid = uuidOf(target);
		const targetAccount = accountOf(target);
		const email = typeof targetAccount?.emailAddress === 'string' ? targetAccount.emailAddress : undefined;
		const liveOauth = oauthOf(live);

		if (liveOauth && targetUuid && uuidOf(live) === targetUuid) {
			if (targetOauth?.refreshToken !== undefined && targetOauth.refreshToken === liveOauth.refreshToken) {
				await handOff(options.target, target, journal);
			}
			return { email, alreadyActive: true };
		}
		if (typeof targetOauth?.refreshToken !== 'string') {
			throw new Error('這個 Claude Code profile 尚未登入。請展開帳號並選擇「登入」。');
		}

		const backedUp = await backUpLive(live, options, journal);
		const credentials = withKey({ ...live.credentials, claudeAiOauth: targetOauth }, 'organizationUuid', organizationOf(target));
		await writeJson(options.live.credentialsFile, credentials, journal);
		await writeJson(options.live.configFile, withKey(live.config, 'oauthAccount', targetAccount), journal);
		await handOff(options.target, target, journal);
		return { email, backedUp };
	}));
}

/** Returns the profile directory whose account is the live Claude Code login. */
export async function activeClaudeSlot(live: ClaudeHome, slots: readonly string[]): Promise<string | undefined> {
	const login = await readLogin(live).catch(() => undefined);
	if (!login || !oauthOf(login)) {
		return undefined;
	}
	return (await findOwner(slots, uuidOf(login)))?.directory;
}
