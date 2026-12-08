import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileCredentialStore, readTextFile, writeTextFile, type CredentialLocation, type CredentialStore } from './claudeCredentialStore';
import { withLocks, type LockSpec } from './claudeLocks';
import { keychainServiceName } from './macKeychain';

/**
 * Switches the Claude Code login that every Claude Code client on this machine
 * uses (the VS Code panel included) by swapping the OAuth credential and the
 * `oauthAccount` entry, the same approach as realiti4/claude-swap. Each Switcher
 * profile directory is the backup slot of one account.
 */

type Json = Record<string, unknown>;

export interface ClaudeHome extends CredentialLocation {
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
	/** Where credentials live: files by default, the Keychain on macOS. */
	store?: CredentialStore;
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
	undo(): Promise<unknown>;
}

interface Io {
	store: CredentialStore;
	live: ClaudeHome;
	journal: Journal[];
}

const defaultLockTimeoutMs = 9_000;
const credentialStaleMs = 60_000;
const configStaleMs = 10_000;

export function claudeHome(configDirectory?: string, home = homedir(), platform: NodeJS.Platform = process.platform): ClaudeHome {
	const keychain = platform === 'darwin' ? { keychainService: keychainServiceName(configDirectory) } : {};
	if (configDirectory) {
		return {
			credentialsFile: join(configDirectory, '.credentials.json'),
			configFile: join(configDirectory, '.claude.json'),
			configHome: configDirectory,
			...keychain,
		};
	}
	const configHome = join(home, '.claude');
	return { credentialsFile: join(configHome, '.credentials.json'), configFile: join(home, '.claude.json'), configHome, ...keychain };
}

/** A profile directory uses the same kind of credential storage as the live login. */
function slotHome(directory: string, live: ClaudeHome): ClaudeHome {
	return claudeHome(directory, undefined, live.keychainService ? 'darwin' : 'linux');
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isObject(value: unknown): value is Json {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJson(text: string | undefined, source: string): Json {
	if (text === undefined || !text.trim()) {
		return {};
	}
	let value: unknown;
	try {
		value = JSON.parse(stripBom(text));
	} catch {
		// The contents may hold tokens, so they stay out of the error.
		throw new Error(`無法讀取 Claude Code 的 ${source}，格式不是有效的 JSON。`);
	}
	if (!isObject(value)) {
		throw new Error(`無法讀取 Claude Code 的 ${source}，格式不正確。`);
	}
	return value;
}

function credentialSource(home: ClaudeHome): string {
	return home.keychainService ? `鑰匙圈項目「${home.keychainService}」` : `檔案 ${home.credentialsFile}`;
}

async function readLogin(home: ClaudeHome, store: CredentialStore): Promise<Login> {
	const [credentials, config] = await Promise.all([
		store.read(home).then(text => parseJson(text, credentialSource(home))),
		readTextFile(home.configFile).then(text => parseJson(text, `檔案 ${home.configFile}`)),
	]);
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

async function writeConfig(file: string, value: Json, io: Io): Promise<void> {
	const original = await readTextFile(file);
	io.journal.push({ undo: () => original === undefined ? rm(file, { force: true }) : writeTextFile(file, original) });
	await writeTextFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function writeCredentials(home: ClaudeHome, value: Json, io: Io): Promise<void> {
	const original = await io.store.read(home);
	io.journal.push({ undo: () => original === undefined ? io.store.remove(home) : io.store.write(home, original) });
	// Keychain items stay compact like Claude Code's own; files keep their readable layout.
	await io.store.write(home, home.keychainService ? JSON.stringify(value) : `${JSON.stringify(value, null, 2)}\n`);
}

async function rollback(journal: readonly Journal[]): Promise<void> {
	for (const { undo } of [...journal].reverse()) {
		await undo().catch(() => {});
	}
}

function liveLocks(live: ClaudeHome): LockSpec[] {
	return [
		{ path: join(live.configHome, '.oauth_refresh.lock'), staleMs: credentialStaleMs },
		{ path: `${live.configHome}.lock`, staleMs: credentialStaleMs },
		{ path: `${live.configFile}.lock`, staleMs: configStaleMs },
	];
}

async function findOwner(
	slots: readonly string[], uuid: string | undefined, store: CredentialStore, live: ClaudeHome, exclude?: string,
): Promise<{ directory: string; login: Login } | undefined> {
	if (!uuid) {
		return undefined;
	}
	for (const directory of slots) {
		if (directory === exclude) {
			continue;
		}
		const home = slotHome(directory, live);
		// Skip other accounts by their config file, so a Keychain item is read only for a likely owner.
		const known = await configAccountUuid(home.configFile);
		if (known !== undefined && known !== uuid) {
			continue;
		}
		const login = await readLogin(home, store).catch(() => undefined);
		if (login && uuidOf(login) === uuid) {
			return { directory, login };
		}
	}
}

async function configAccountUuid(file: string): Promise<string | undefined> {
	try {
		const uuid = accountOf({ credentials: {}, config: parseJson(await readTextFile(file), `檔案 ${file}`) })?.accountUuid;
		return typeof uuid === 'string' && uuid ? uuid : undefined;
	} catch {
		return undefined;
	}
}

/** Saves the outgoing live login into the slot that owns it. Returns that slot when anything was written. */
async function backUpLive(live: Login, options: SwitchOptions, io: Io): Promise<string | undefined> {
	const liveOauth = oauthOf(live);
	if (!liveOauth) {
		return undefined;
	}
	const liveUuid = uuidOf(live);
	const liveAccount = accountOf(live);
	const owner = await findOwner(options.slots, liveUuid, io.store, io.live, options.target);
	if (owner) {
		const slotOauth = oauthOf(owner.login);
		// A newer slot copy means the live token was already superseded; keep the newer one.
		const slotRefresh = slotOauth?.refreshToken;
		if (typeof slotRefresh === 'string' && (expiresOf(slotOauth) > expiresOf(liveOauth) || slotRefresh === liveOauth.refreshToken)) {
			return undefined;
		}
		const home = slotHome(owner.directory, io.live);
		await writeCredentials(home, withKey({ ...owner.login.credentials, claudeAiOauth: liveOauth }, 'organizationUuid', organizationOf(live)), io);
		if (liveAccount && liveAccount.accountUuid === liveUuid) {
			await writeConfig(home.configFile, { ...owner.login.config, oauthAccount: liveAccount }, io);
		}
		return owner.directory;
	}
	const directory = await options.adoptSlot(liveAccount);
	const home = slotHome(directory, io.live);
	await writeCredentials(home, withKey({ claudeAiOauth: liveOauth }, 'organizationUuid', organizationOf(live)), io);
	await writeConfig(home.configFile, withKey({}, 'oauthAccount', liveAccount), io);
	return directory;
}

/**
 * Refresh tokens are single-use, so only one copy may hold it. Once a slot's login
 * is live, the slot keeps its identity but hands the refresh token to the live copy;
 * the token comes back to the slot when another account is activated.
 */
async function handOff(directory: string, login: Login, io: Io): Promise<void> {
	const oauth = oauthOf(login);
	if (oauth && 'refreshToken' in oauth) {
		const { refreshToken: _handedOff, ...rest } = oauth;
		await writeCredentials(slotHome(directory, io.live), { ...login.credentials, claudeAiOauth: rest }, io);
	}
}

async function inTransaction<T>(store: CredentialStore, live: ClaudeHome, task: (io: Io) => Promise<T>): Promise<T> {
	const io: Io = { store, live, journal: [] };
	try {
		return await task(io);
	} catch (error) {
		await rollback(io.journal);
		throw error;
	}
}

/**
 * A large Keychain credential can move sections into an encrypted overflow item that
 * Switcher does not read. Refuse to touch a login whose OAuth section moved there.
 */
function assertLoginInMainItem(login: Login): void {
	if (login.credentials.keychainOverflow !== undefined && !isObject(login.credentials.claudeAiOauth)) {
		throw new Error('Claude Code 把這個登入的部分資料存在鑰匙圈的溢位項目中，Switcher 無法安全地切換。請在 Claude Code 中執行 /logout 後重新登入，再試一次。');
	}
}

export async function switchClaudeAccount(options: SwitchOptions): Promise<SwitchResult> {
	const locks = liveLocks(options.live);
	const store = options.store ?? fileCredentialStore;
	return withLocks(locks, options.lockTimeoutMs ?? defaultLockTimeoutMs, () => inTransaction(store, options.live, async io => {
		// Read under the locks: Claude Code may refresh the live token right up to this point.
		// Keychain reads run one at a time so macOS shows at most one access prompt at once.
		const live = await readLogin(options.live, store);
		const target = await readLogin(slotHome(options.target, options.live), store);
		assertLoginInMainItem(live);
		assertLoginInMainItem(target);
		const targetOauth = oauthOf(target);
		const targetUuid = uuidOf(target);
		const targetAccount = accountOf(target);
		const email = typeof targetAccount?.emailAddress === 'string' ? targetAccount.emailAddress : undefined;
		const liveOauth = oauthOf(live);

		if (liveOauth && targetUuid && uuidOf(live) === targetUuid) {
			if (targetOauth?.refreshToken !== undefined && targetOauth.refreshToken === liveOauth.refreshToken) {
				await handOff(options.target, target, io);
			}
			return { email, alreadyActive: true };
		}
		if (typeof targetOauth?.refreshToken !== 'string') {
			throw new Error('這個 Claude Code profile 尚未登入。請展開帳號並選擇「登入」。');
		}

		const backedUp = await backUpLive(live, options, io);
		const credentials = withKey({ ...live.credentials, claudeAiOauth: targetOauth }, 'organizationUuid', organizationOf(target));
		await writeCredentials(options.live, credentials, io);
		await writeConfig(options.live.configFile, withKey(live.config, 'oauthAccount', targetAccount), io);
		await handOff(options.target, target, io);
		return { email, backedUp };
	}));
}

/** Returns the profile directory whose account is the live Claude Code login. */
export async function activeClaudeSlot(
	live: ClaudeHome, slots: readonly string[], store: CredentialStore = fileCredentialStore,
): Promise<string | undefined> {
	if (live.keychainService) {
		// Display only: match config files so a refresh never asks for Keychain access.
		const uuid = await configAccountUuid(live.configFile);
		for (const directory of uuid ? slots : []) {
			if (await configAccountUuid(slotHome(directory, live).configFile) === uuid) {
				return directory;
			}
		}
		return undefined;
	}
	const login = await readLogin(live, store).catch(() => undefined);
	if (!login || !oauthOf(login)) {
		return undefined;
	}
	return (await findOwner(slots, uuidOf(login), store, live))?.directory;
}
