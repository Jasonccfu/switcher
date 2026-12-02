import * as assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { createProfile, listProfiles, terminalLaunch, validateProfileName } from '../profiles';

suite('Account profiles', () => {
	let storagePath: string;

	setup(async () => {
		storagePath = await mkdtemp(join(tmpdir(), 'switcher-profile-test-'));
	});

	teardown(async () => {
		await rm(storagePath, { recursive: true, force: true });
	});

	test('finds no named profiles when storage is new', async () => {
		assert.deepEqual(await listProfiles(storagePath, 'codex'), []);
		assert.deepEqual(await listProfiles(storagePath, 'claude'), []);
	});

	test('creates and lists separate account directories for both providers', async () => {
		const codexWork = await createProfile(storagePath, 'codex', 'Work');
		const codexPersonal = await createProfile(storagePath, 'codex', '個人');
		const claudeWork = await createProfile(storagePath, 'claude', 'Work');
		const directories = [codexWork.directory, codexPersonal.directory, claudeWork.directory];
		assert.equal(new Set(directories).size, 3);
		for (const directory of directories) {
			assert.ok(directory);
			assert.ok((await stat(directory)).isDirectory());
		}
		assert.deepEqual(new Set(await listProfiles(storagePath, 'codex')), new Set([codexWork, codexPersonal]));
		assert.deepEqual(await listProfiles(storagePath, 'claude'), [claudeWork]);
	});

	test('creates only one profile when the same name is added concurrently', async () => {
		const results = await Promise.allSettled([
			createProfile(storagePath, 'codex', 'Work'),
			createProfile(storagePath, 'codex', 'Work'),
		]);
		assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
		assert.equal((await listProfiles(storagePath, 'codex')).length, 1);
	});

	test('rejects invalid profile names before creating an account directory', async () => {
		assert.equal(validateProfileName('  個人 帳號  '), undefined);
		for (const name of ['', '   ', '../escape', '..\\escape', 'one/two', 'Work; exit', '$(command)']) {
			assert.ok(validateProfileName(name), `Expected an error for ${JSON.stringify(name)}`);
			await assert.rejects(createProfile(storagePath, 'codex', name));
		}
		assert.deepEqual(await listProfiles(storagePath, 'codex'), []);
	});

	test('opens and signs in with the same managed Codex directory', async () => {
		const profile = await createProfile(storagePath, 'codex', 'Work');
		const open = terminalLaunch(profile, 'open');
		const login = terminalLaunch(profile, 'login');
		assert.equal(open.command, 'codex');
		assert.equal(login.command, 'codex login');
		assert.deepEqual(open.env, login.env);
		assert.equal(open.env?.CODEX_HOME, profile.directory);
		assert.equal(open.env?.OPENAI_API_KEY, null);
		assert.equal(open.env?.CODEX_API_KEY, null);
		assert.equal(open.env?.CODEX_ACCESS_TOKEN, null);
		assert.equal(open.env?.CLAUDE_CONFIG_DIR, undefined);
	});

	test('opens and signs in with the same managed Claude Code directory', async () => {
		const profile = await createProfile(storagePath, 'claude', 'Work');
		const open = terminalLaunch(profile, 'open');
		const login = terminalLaunch(profile, 'login');
		assert.equal(open.command, 'claude');
		assert.equal(login.command, 'claude auth login');
		assert.deepEqual(open.env, login.env);
		assert.equal(open.env?.CLAUDE_CONFIG_DIR, profile.directory);
		assert.equal(open.env?.ANTHROPIC_API_KEY, null);
		assert.equal(open.env?.ANTHROPIC_AUTH_TOKEN, null);
		assert.equal(open.env?.CLAUDE_CODE_OAUTH_TOKEN, null);
		assert.equal(open.env?.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, null);
		assert.equal(open.env?.ANTHROPIC_PROFILE, null);
		assert.equal(open.env?.CODEX_HOME, undefined);
	});

	test('keeps the normal terminal environment for existing logins', () => {
		const codex = { provider: 'codex' as const, name: 'Existing login' };
		const claude = { provider: 'claude' as const, name: 'Existing login' };
		assert.equal(terminalLaunch(codex, 'open').command, 'codex');
		assert.equal(terminalLaunch(codex, 'login').command, 'codex login');
		assert.equal(terminalLaunch(claude, 'open').command, 'claude');
		assert.equal(terminalLaunch(claude, 'login').command, 'claude auth login');
		for (const profile of [codex, claude]) {
			assert.equal(terminalLaunch(profile, 'open').env, undefined);
			assert.equal(terminalLaunch(profile, 'login').env, undefined);
		}
	});
});

suite('Switcher commands', () => {
	test('exposes switching, profile creation, and sign-in commands to VS Code', async () => {
		const commands = await vscode.commands.getCommands(true);
		for (const command of ['switcher.switchAccount', 'switcher.addAccount', 'switcher.signIn']) {
			assert.ok(commands.includes(command), `Missing VS Code command ${command}`);
		}
	});
});
