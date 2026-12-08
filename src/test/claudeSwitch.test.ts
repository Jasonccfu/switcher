import * as assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeLockTimeout } from '../claudeLocks';
import { activeClaudeSlot, claudeHome, switchClaudeAccount, type ClaudeHome } from '../claudeSwitch';

interface Fixture {
	root: string;
	live: ClaudeHome;
	slot(name: string, uuid: string, token: string, expiresAt?: number): Promise<string>;
	setLive(uuid: string, token: string, expiresAt?: number): Promise<void>;
}

function oauth(uuid: string, token: string, expiresAt = Date.now() + 3_600_000) {
	return { accessToken: `access-${token}`, refreshToken: `refresh-${token}`, expiresAt, accountUuid: uuid };
}

function account(uuid: string) {
	return { accountUuid: uuid, emailAddress: `${uuid}@example.com`, organizationUuid: `org-${uuid}` };
}

async function readJson(file: string): Promise<Record<string, any>> {
	return JSON.parse(await readFile(file, 'utf8'));
}

suite('Claude Code account switching', () => {
	let fixture: Fixture;

	setup(async () => {
		const root = await mkdtemp(join(tmpdir(), 'switcher-claude-'));
		const home = join(root, 'home');
		await mkdir(join(home, '.claude'), { recursive: true });
		const live = claudeHome(undefined, home);
		fixture = {
			root,
			live,
			async slot(name, uuid, token, expiresAt) {
				const directory = join(root, 'slots', name);
				await mkdir(directory, { recursive: true });
				await writeFile(join(directory, '.credentials.json'), JSON.stringify({ claudeAiOauth: oauth(uuid, token, expiresAt), mcpOAuth: { slot: name } }));
				await writeFile(join(directory, '.claude.json'), JSON.stringify({ oauthAccount: account(uuid), numStartups: 1 }));
				return directory;
			},
			async setLive(uuid, token, expiresAt) {
				await writeFile(live.credentialsFile, JSON.stringify({ claudeAiOauth: oauth(uuid, token, expiresAt), mcpOAuth: { live: true }, organizationUuid: `org-${uuid}` }));
				await writeFile(live.configFile, JSON.stringify({ oauthAccount: account(uuid), projects: { keep: true }, mcpServers: { a: 1 } }));
			},
		};
	});

	teardown(async () => {
		await chmod(fixture.live.configFile, 0o644).catch(() => {});
		await rm(fixture.root, { recursive: true, force: true });
	});

	test('resolves the default and custom Claude Code locations', () => {
		const home = join('fixture', 'home');
		assert.deepEqual(claudeHome(undefined, home), {
			credentialsFile: join(home, '.claude', '.credentials.json'),
			configFile: join(home, '.claude.json'),
			configHome: join(home, '.claude'),
		});
		const custom = join('fixture', 'custom');
		assert.deepEqual(claudeHome(custom, home), {
			credentialsFile: join(custom, '.credentials.json'),
			configFile: join(custom, '.claude.json'),
			configHome: custom,
		});
	});

	test('replaces only the login and keeps shared live state', async () => {
		await fixture.setLive('a', 'a1');
		const slotA = await fixture.slot('a', 'a', 'a0', Date.now());
		const slotB = await fixture.slot('b', 'b', 'b1');
		const result = await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected') });
		assert.equal(result.email, 'b@example.com');

		const credentials = await readJson(fixture.live.credentialsFile);
		assert.equal(credentials.claudeAiOauth.refreshToken, 'refresh-b1');
		assert.deepEqual(credentials.mcpOAuth, { live: true });
		assert.equal(credentials.organizationUuid, 'org-b');
		const config = await readJson(fixture.live.configFile);
		assert.equal(config.oauthAccount.accountUuid, 'b');
		assert.deepEqual(config.projects, { keep: true });
		assert.deepEqual(config.mcpServers, { a: 1 });

		const handedOff = await readJson(join(slotB, '.credentials.json'));
		assert.equal(handedOff.claudeAiOauth.refreshToken, undefined, 'the live copy alone owns the single-use refresh token');
		assert.equal(handedOff.claudeAiOauth.accountUuid, 'b');
		assert.equal(await activeClaudeSlot(fixture.live, [slotA, slotB]), slotB);
	});

	test('restores the refresh token to a handed-off slot when switching back', async () => {
		await fixture.setLive('a', 'a1');
		const slotA = await fixture.slot('a', 'a', 'a0', Date.now());
		const slotB = await fixture.slot('b', 'b', 'b1');
		const options = { live: fixture.live, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected') };
		await switchClaudeAccount({ ...options, target: slotB });
		const refreshed = await readJson(fixture.live.credentialsFile);
		await writeFile(fixture.live.credentialsFile, JSON.stringify({
			...refreshed, claudeAiOauth: { ...oauth('b', 'b2', Date.now() + 7_200_000) },
		}));
		await switchClaudeAccount({ ...options, target: slotA });
		assert.equal((await readJson(join(slotB, '.credentials.json'))).claudeAiOauth.refreshToken, 'refresh-b2');
		assert.equal((await readJson(fixture.live.credentialsFile)).claudeAiOauth.refreshToken, 'refresh-a1');
		assert.equal((await readJson(join(slotA, '.credentials.json'))).claudeAiOauth.refreshToken, undefined);
	});

	test('treats a handed-off slot of another account as signed out', async () => {
		await fixture.setLive('a', 'a1');
		const slotB = await fixture.slot('b', 'b', 'b1');
		const credentials = await readJson(join(slotB, '.credentials.json'));
		const { refreshToken: _dropped, ...rest } = credentials.claudeAiOauth;
		await writeFile(join(slotB, '.credentials.json'), JSON.stringify({ claudeAiOauth: rest }));
		await assert.rejects(switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotB], adoptSlot: () => assert.fail('no adoption expected') }), /尚未登入/);
	});

	test('backs up the outgoing login into the slot that owns it', async () => {
		await fixture.setLive('a', 'a2');
		const slotA = await fixture.slot('a', 'a', 'a1', Date.now());
		const slotB = await fixture.slot('b', 'b', 'b1');
		const result = await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected') });
		assert.equal(result.backedUp, slotA);

		const saved = await readJson(join(slotA, '.credentials.json'));
		assert.equal(saved.claudeAiOauth.refreshToken, 'refresh-a2');
		assert.deepEqual(saved.mcpOAuth, { slot: 'a' });
		assert.equal((await readJson(fixture.live.credentialsFile)).claudeAiOauth.refreshToken, 'refresh-b1');
	});

	test('keeps a newer slot login instead of overwriting it with an older live copy', async () => {
		await fixture.setLive('a', 'a-old', Date.now());
		const slotA = await fixture.slot('a', 'a', 'a-new', Date.now() + 7_200_000);
		const slotB = await fixture.slot('b', 'b', 'b1');
		const result = await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected') });
		assert.equal(result.backedUp, undefined);
		assert.equal((await readJson(join(slotA, '.credentials.json'))).claudeAiOauth.refreshToken, 'refresh-a-new');
	});

	test('saves a live login that no slot owns before replacing it', async () => {
		await fixture.setLive('x', 'x1');
		const slotB = await fixture.slot('b', 'b', 'b1');
		const adopted = join(fixture.root, 'slots', 'adopted');
		const result = await switchClaudeAccount({
			live: fixture.live, target: slotB, slots: [slotB],
			adoptSlot: async owner => {
				assert.equal(owner?.emailAddress, 'x@example.com');
				await mkdir(adopted, { recursive: true });
				return adopted;
			},
		});
		assert.equal(result.backedUp, adopted);
		assert.equal((await readJson(join(adopted, '.credentials.json'))).claudeAiOauth.refreshToken, 'refresh-x1');
		assert.equal((await readJson(join(adopted, '.claude.json'))).oauthAccount.accountUuid, 'x');
		assert.equal(await activeClaudeSlot(fixture.live, [slotB, adopted]), slotB);
	});

	test('does nothing when the selected account is already active', async () => {
		await fixture.setLive('b', 'b2');
		const slotB = await fixture.slot('b', 'b', 'b1', Date.now());
		const before = await readFile(fixture.live.credentialsFile, 'utf8');
		const result = await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotB], adoptSlot: () => assert.fail('no adoption expected') });
		assert.equal(result.alreadyActive, true);
		assert.equal(await readFile(fixture.live.credentialsFile, 'utf8'), before);
		assert.equal(await activeClaudeSlot(fixture.live, [slotB]), slotB);
	});

	test('hands off a refresh token that the active slot still shares with the live login', async () => {
		await fixture.setLive('b', 'b1');
		const slotB = await fixture.slot('b', 'b', 'b1');
		const result = await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotB], adoptSlot: () => assert.fail('no adoption expected') });
		assert.equal(result.alreadyActive, true);
		assert.equal((await readJson(join(slotB, '.credentials.json'))).claudeAiOauth.refreshToken, undefined);
		assert.equal((await readJson(fixture.live.credentialsFile)).claudeAiOauth.refreshToken, 'refresh-b1');
	});

	test('refuses a slot without a Claude login and leaves the live login alone', async () => {
		await fixture.setLive('a', 'a1');
		const empty = join(fixture.root, 'slots', 'empty');
		await mkdir(empty, { recursive: true });
		const before = await readFile(fixture.live.credentialsFile, 'utf8');
		await assert.rejects(switchClaudeAccount({ live: fixture.live, target: empty, slots: [empty], adoptSlot: () => assert.fail('no adoption expected') }), /尚未登入/);
		assert.equal(await readFile(fixture.live.credentialsFile, 'utf8'), before);
	});

	test('rolls back the credential when the config cannot be written', async function () {
		if (process.platform !== 'win32') {
			this.skip();
		}
		await fixture.setLive('a', 'a1');
		const slotA = await fixture.slot('a', 'a', 'a0', Date.now());
		const slotB = await fixture.slot('b', 'b', 'b1');
		const credentialsBefore = await readFile(fixture.live.credentialsFile, 'utf8');
		const slotBefore = await readFile(join(slotA, '.credentials.json'), 'utf8');
		await chmod(fixture.live.configFile, 0o444);
		await assert.rejects(switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected') }));
		assert.equal(await readFile(fixture.live.credentialsFile, 'utf8'), credentialsBefore);
		assert.equal(await readFile(join(slotA, '.credentials.json'), 'utf8'), slotBefore);
	});

	test('waits for Claude Code locks and gives up with a clear error', async () => {
		await fixture.setLive('a', 'a1');
		const slotB = await fixture.slot('b', 'b', 'b1');
		await mkdir(`${fixture.live.configFile}.lock`);
		const before = await readFile(fixture.live.credentialsFile, 'utf8');
		await assert.rejects(
			switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotB], adoptSlot: async () => join(fixture.root, 'unused'), lockTimeoutMs: 300 }),
			(error: unknown) => error instanceof ClaudeLockTimeout,
		);
		assert.equal(await readFile(fixture.live.credentialsFile, 'utf8'), before);
		assert.equal((await stat(`${fixture.live.configHome}.lock`).catch(() => undefined)), undefined, 'earlier locks are released');
	});

	test('takes over a stale Claude Code lock', async () => {
		await fixture.setLive('a', 'a1');
		const slotA = await fixture.slot('a', 'a', 'a0', Date.now());
		const slotB = await fixture.slot('b', 'b', 'b1');
		const lock = `${fixture.live.configFile}.lock`;
		await mkdir(lock);
		const old = new Date(Date.now() - 120_000);
		await utimes(lock, old, old);
		await switchClaudeAccount({ live: fixture.live, target: slotB, slots: [slotA, slotB], adoptSlot: () => assert.fail('no adoption expected'), lockTimeoutMs: 1_000 });
		assert.equal((await readJson(fixture.live.configFile)).oauthAccount.accountUuid, 'b');
		assert.equal(await stat(lock).catch(() => undefined), undefined);
	});
});
