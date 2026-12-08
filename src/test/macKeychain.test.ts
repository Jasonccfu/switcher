import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeClaudeSlot, claudeHome, switchClaudeAccount } from '../claudeSwitch';
import { keychainAccount, keychainServiceName, macKeychainStore, type SecurityRunner } from '../macKeychain';

const account = 'tester';

/** An in-memory stand-in for `/usr/bin/security` with one login keychain. */
function fakeKeychain(options: { failWritesTo?: string; hexOutput?: boolean } = {}) {
	const items = new Map<string, string>();
	const calls: { args: readonly string[]; input?: string }[] = [];
	const add = (service: string, hex: string) => {
		if (service !== options.failWritesTo) {
			items.set(service, Buffer.from(hex, 'hex').toString('utf8'));
		}
	};
	const run: SecurityRunner = async (args, input) => {
		calls.push({ args, input });
		const flag = (name: string) => args[args.indexOf(name) + 1];
		if (args[0] === '-i') {
			const match = /^add-generic-password -U -a "([^"]*)" -s "([^"]*)" -X ([0-9a-f]+)\n$/.exec(input ?? '');
			assert.ok(match, 'stdin write uses the documented command line');
			assert.equal(match[1], account);
			add(match[2], match[3]);
			// Like the real tool, interactive mode reports success even when a command fails.
			return { code: 0, stdout: '', stderr: '' };
		}
		if (args[0] === 'add-generic-password') {
			add(flag('-s'), flag('-X'));
			return { code: 0, stdout: '', stderr: '' };
		}
		const value = items.get(flag('-s'));
		if (args[0] === 'delete-generic-password') {
			return items.delete(flag('-s')) ? { code: 0, stdout: '', stderr: '' } : { code: 44, stdout: '', stderr: '' };
		}
		if (value === undefined) {
			return { code: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.' };
		}
		return { code: 0, stdout: `${options.hexOutput ? Buffer.from(value).toString('hex') : value}\n`, stderr: '' };
	};
	return { items, calls, run, store: macKeychainStore(run, account) };
}

function oauth(uuid: string, token: string, expiresAt = Date.now() + 3_600_000) {
	return { accessToken: `access-${token}`, refreshToken: `refresh-${token}`, expiresAt, accountUuid: uuid };
}

suite('macOS Keychain credentials', () => {
	let root: string;

	setup(async () => {
		root = await mkdtemp(join(tmpdir(), 'switcher-keychain-'));
	});

	teardown(async () => {
		await rm(root, { recursive: true, force: true });
	});

	test('names Keychain items the way Claude Code does', () => {
		assert.equal(keychainServiceName(), 'Claude Code-credentials');
		const directory = '/Users/tester/Library/Application Support/Code/profiles/claude/account-work';
		const digest = createHash('sha256').update(directory).digest('hex').slice(0, 8);
		assert.equal(keychainServiceName(directory), `Claude Code-credentials-${digest}`);
		const composed = String.fromCharCode(0xe9);
		const decomposed = String.fromCharCode(0x65, 0x301);
		assert.equal(keychainServiceName(`/tmp/${decomposed}`), keychainServiceName(`/tmp/${composed}`));
	});

	test('uses the login user name as the Keychain account', () => {
		const user = process.env.USER;
		try {
			process.env.USER = 'jason.c-fu_1';
			assert.equal(keychainAccount(), 'jason.c-fu_1');
			process.env.USER = 'not valid';
			assert.equal(keychainAccount(), 'claude-code-user');
		} finally {
			if (user === undefined) {
				delete process.env.USER;
			} else {
				process.env.USER = user;
			}
		}
	});

	test('keeps macOS credentials in the Keychain and other platforms in files', () => {
		const home = join(root, 'home');
		assert.equal(claudeHome(undefined, home, 'darwin').keychainService, 'Claude Code-credentials');
		assert.equal(claudeHome('/custom', home, 'darwin').keychainService, keychainServiceName('/custom'));
		assert.equal(claudeHome(undefined, home, 'win32').keychainService, undefined);
		assert.equal(claudeHome(undefined, home, 'linux').keychainService, undefined);
	});

	test('writes through stdin, falls back to argv for long values, and reads back', async () => {
		const keychain = fakeKeychain();
		const location = { credentialsFile: join(root, 'missing.json'), keychainService: 'Claude Code-credentials' };
		await keychain.store.write(location, '{"small":true}');
		assert.equal(await keychain.store.read(location), '{"small":true}');
		assert.deepEqual(keychain.calls[0].args, ['-i'], 'short values stay out of the process list');

		const large = JSON.stringify({ data: 'x'.repeat(5_000) });
		await keychain.store.write(location, large);
		assert.equal(await keychain.store.read(location), large);
		assert.ok(keychain.calls.some(call => call.args[0] === 'add-generic-password'));
	});

	test('decodes hex output and falls back to the plaintext file when no item exists', async () => {
		const keychain = fakeKeychain({ hexOutput: true });
		const file = join(root, '.credentials.json');
		await writeFile(file, '{"fromFile":true}');
		const location = { credentialsFile: file, keychainService: 'Claude Code-credentials' };
		assert.equal(await keychain.store.read(location), '{"fromFile":true}');
		await keychain.store.write(location, '{"fromKeychain":true}');
		assert.equal(await keychain.store.read(location), '{"fromKeychain":true}');
	});

	test('treats a write that does not land in the Keychain as a failure', async () => {
		const keychain = fakeKeychain({ failWritesTo: 'Claude Code-credentials' });
		const location = { credentialsFile: join(root, 'missing.json'), keychainService: 'Claude Code-credentials' };
		await assert.rejects(keychain.store.write(location, '{"a":1}'), /鑰匙圈/);
	});

	test('reports a locked or denied Keychain without exposing its output', async () => {
		const store = macKeychainStore(async () => ({ code: 51, stdout: 'secret-ish', stderr: 'User interaction is not allowed.' }), account);
		await assert.rejects(store.read({ credentialsFile: join(root, 'x'), keychainService: 'svc' }), (error: Error) =>
			/鑰匙圈/.test(error.message) && !error.message.includes('secret-ish'));
	});

	suite('switching accounts', () => {
		async function setUp(failWritesTo?: string) {
			const keychain = fakeKeychain({ failWritesTo });
			const home = join(root, 'home');
			await mkdir(join(home, '.claude'), { recursive: true });
			const live = claudeHome(undefined, home, 'darwin');
			const slot = async (name: string, uuid: string, token: string, expiresAt?: number) => {
				const directory = join(root, 'slots', name);
				await mkdir(directory, { recursive: true });
				keychain.items.set(keychainServiceName(directory), JSON.stringify({ claudeAiOauth: oauth(uuid, token, expiresAt) }));
				await writeFile(join(directory, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: uuid, emailAddress: `${uuid}@example.com` } }));
				return directory;
			};
			keychain.items.set(live.keychainService ?? '', JSON.stringify({
				claudeAiOauth: oauth('a', 'a1'), mcpOAuth: { live: true }, keychainOverflow: { slot: 'a', key: 'k' },
			}));
			await writeFile(live.configFile, JSON.stringify({ oauthAccount: { accountUuid: 'a', emailAddress: 'a@example.com' }, projects: { keep: true } }));
			return { keychain, live, slot };
		}

		test('swaps the login in the Keychain and keeps shared Keychain sections', async () => {
			const { keychain, live, slot } = await setUp();
			const slotA = await slot('a', 'a', 'a0', Date.now());
			const slotB = await slot('b', 'b', 'b1');
			const result = await switchClaudeAccount({
				live, target: slotB, slots: [slotA, slotB], store: keychain.store, adoptSlot: () => assert.fail('no adoption expected'),
			});
			assert.equal(result.email, 'b@example.com');
			assert.equal(result.backedUp, slotA);

			const liveItem = JSON.parse(keychain.items.get('Claude Code-credentials') ?? '{}');
			assert.equal(liveItem.claudeAiOauth.refreshToken, 'refresh-b1');
			assert.deepEqual(liveItem.mcpOAuth, { live: true });
			assert.deepEqual(liveItem.keychainOverflow, { slot: 'a', key: 'k' }, 'the overflow pointer belongs to the machine, not the account');
			assert.equal(JSON.parse(keychain.items.get(keychainServiceName(slotA)) ?? '{}').claudeAiOauth.refreshToken, 'refresh-a1');
			assert.equal(JSON.parse(keychain.items.get(keychainServiceName(slotB)) ?? '{}').claudeAiOauth.refreshToken, undefined);
			assert.equal(JSON.parse(await readFile(live.configFile, 'utf8')).oauthAccount.accountUuid, 'b');
			assert.equal(await activeClaudeSlot(live, [slotA, slotB], keychain.store), slotB);
		});

		test('reads only the Keychain items a switch needs, and none to show the active account', async () => {
			const { keychain, live, slot } = await setUp();
			const slotA = await slot('a', 'a', 'a0', Date.now());
			const slotB = await slot('b', 'b', 'b1');
			const slotC = await slot('c', 'c', 'c1');
			const reads = () => keychain.calls.filter(call => call.args[0] === 'find-generic-password').map(call => call.args[call.args.indexOf('-s') + 1]);

			assert.equal(await activeClaudeSlot(live, [slotA, slotB, slotC], keychain.store), slotA);
			assert.deepEqual(reads(), []);

			await switchClaudeAccount({
				live, target: slotB, slots: [slotA, slotB, slotC], store: keychain.store, adoptSlot: () => assert.fail('no adoption expected'),
			});
			assert.ok(!reads().includes(keychainServiceName(slotC)), 'an unrelated account stays untouched');
		});

		test('rolls back the Keychain when a later write fails', async () => {
			const { keychain, live, slot } = await setUp();
			const slotA = await slot('a', 'a', 'a0', Date.now());
			const slotB = await slot('b', 'b', 'b1');
			const failing = fakeKeychain({ failWritesTo: 'Claude Code-credentials' });
			for (const [service, value] of keychain.items) {
				failing.items.set(service, value);
			}
			const before = new Map(failing.items);
			await assert.rejects(switchClaudeAccount({
				live, target: slotB, slots: [slotA, slotB], store: failing.store, adoptSlot: () => assert.fail('no adoption expected'),
			}), /鑰匙圈/);
			assert.deepEqual(failing.items, before);
			assert.equal(JSON.parse(await readFile(live.configFile, 'utf8')).oauthAccount.accountUuid, 'a');
		});

		test('refuses a login whose OAuth section moved to the overflow item', async () => {
			const { keychain, live, slot } = await setUp();
			const slotB = await slot('b', 'b', 'b1');
			keychain.items.set('Claude Code-credentials', JSON.stringify({ keychainOverflow: { slot: 'a', key: 'k' } }));
			await assert.rejects(switchClaudeAccount({
				live, target: slotB, slots: [slotB], store: keychain.store, adoptSlot: () => assert.fail('no adoption expected'),
			}), /溢位/);
			assert.equal(JSON.parse(keychain.items.get(keychainServiceName(slotB)) ?? '{}').claudeAiOauth.refreshToken, 'refresh-b1');
		});
	});
});
