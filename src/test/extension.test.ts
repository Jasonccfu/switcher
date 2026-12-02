import * as assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { clearClaudeUsage, readClaudeUsage } from '../claudeUsage';
import { parseClaudeStatusLine } from '../claudeUsageCapture';
import { parseCodexUsage } from '../codexUsage';
import { createProfile, deleteProfile, listProfiles, terminalLaunch, validateProfileName } from '../profiles';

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

	test('deletes only the matching named profile and accepts a repeated deletion', async () => {
		const work = await createProfile(storagePath, 'codex', 'Work');
		const personal = await createProfile(storagePath, 'codex', 'Personal');
		const claude = await createProfile(storagePath, 'claude', 'Work');
		const remove = (directory: string) => rm(directory, { recursive: true });
		await assert.rejects(deleteProfile(storagePath, { ...work, directory: personal.directory }, remove));
		await assert.rejects(deleteProfile(storagePath, { provider: 'codex', name: 'Existing login' }, remove));
		await deleteProfile(storagePath, work, remove);
		await deleteProfile(storagePath, work, remove);
		assert.deepEqual(await listProfiles(storagePath, 'codex'), [personal]);
		assert.deepEqual(await listProfiles(storagePath, 'claude'), [claude]);
	});

	test('opens and signs in with the same managed Codex directory', async () => {
		const profile = await createProfile(storagePath, 'codex', 'Work');
		const open = terminalLaunch(profile, 'open');
		const login = terminalLaunch(profile, 'login');
		assert.equal(open.command, 'codex');
		assert.equal(login.command, 'codex login --device-auth');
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
		assert.equal(terminalLaunch(codex, 'login').command, 'codex login --device-auth');
		assert.equal(terminalLaunch(claude, 'open').command, 'claude');
		assert.equal(terminalLaunch(claude, 'login').command, 'claude auth login');
		for (const profile of [codex, claude]) {
			assert.equal(terminalLaunch(profile, 'open').env, undefined);
			assert.equal(terminalLaunch(profile, 'login').env, undefined);
		}
	});
});

suite('Switcher sidebar', () => {
	let extension: vscode.Extension<unknown>;

	suiteSetup(async () => {
		const installed = vscode.extensions.getExtension('jasonccfu.switcher');
		assert.ok(installed, 'Switcher extension was not loaded');
		extension = installed;
		await extension.activate();
	});

	test('places the Accounts view in the Switcher Activity Bar container', () => {
		const { viewsContainers, views } = extension.packageJSON.contributes;
		assert.ok(viewsContainers.activitybar.some(({ id }: { id: string }) => id === 'switcher'));
		assert.ok(views.switcher.some(({ id, type }: { id: string; type: string }) =>
			id === 'switcher.accounts' && type === 'webview'));
	});

	test('registers the account commands in the Command Palette', async () => {
		const commands = await vscode.commands.getCommands(true);
		for (const command of ['switcher.switchAccount', 'switcher.addAccount', 'switcher.signIn']) {
			assert.ok(commands.includes(command), `Missing VS Code command ${command}`);
		}
	});
});

suite('Claude Code usage', () => {
	test('extracts reported percentages and reset timestamps from the official status-line input', () => {
		const now = 1_800_000_000_000;
		const snapshot = parseClaudeStatusLine(JSON.stringify({
			unrelated: 'excluded',
			rate_limits: {
				five_hour: { used_percentage: 27.5, resets_at: 1_800_003_600 },
				seven_day: { used_percentage: 61, resets_at: 1_800_086_400 },
			},
			context_window: { used_percentage: 35, current_usage: { input_tokens: 1000 } },
		}), now);
		assert.deepEqual(snapshot, {
			updatedAt: now,
			windows: [
				{ label: '5-hour', usedPercent: 27.5, resetAt: 1_800_003_600_000 },
				{ label: 'Weekly', usedPercent: 61, resetAt: 1_800_086_400_000 },
				{ label: 'Current context', usedPercent: 35 },
			],
		});
	});

	test('keeps cached quotas separate and discards prior session data after signing in again', async () => {
		const storage = await mkdtemp(join(tmpdir(), 'switcher-usage-test-'));
		try {
			const work = await createProfile(storage, 'claude', 'Work');
			const personal = await createProfile(storage, 'claude', 'Personal');
			assert.ok(work.directory);
			const oldSnapshot = join(work.directory, '.switcher-usage.json');
			const sampleUsage = JSON.stringify({
				updatedAt: Date.now(),
				windows: [{ label: 'Weekly', usedPercent: 25, resetAt: Date.now() + 60_000 }],
			});
			await writeFile(oldSnapshot, sampleUsage);
			assert.equal((await readClaudeUsage(work)).status, 'ready');
			assert.equal((await readClaudeUsage(personal)).status, 'unavailable');
			await clearClaudeUsage(work);
			await writeFile(oldSnapshot, sampleUsage);
			assert.equal((await readClaudeUsage(work)).status, 'unavailable');
		} finally {
			await rm(storage, { recursive: true, force: true });
		}
	});
});

suite('Codex usage and plans', () => {
	test('keeps a weekly-only quota without inventing a five-hour window', () => {
		const usage = parseCodexUsage({
			rateLimits: {
				planType: 'promax',
				primary: null,
				secondary: { usedPercent: 24, windowDurationMins: 10080 },
			},
		});
		assert.equal(usage.plan, 'Pro 500');
		assert.equal(usage.status, 'ready');
		assert.deepEqual(usage.windows.map(window => window.label), ['Weekly']);
	});

	test('reports a known plan even when no quota is available', () => {
		for (const [planType, expected] of [['plus', 'Plus'], ['prolite', 'Pro 100'], ['pro', 'Pro 200']]) {
			const usage = parseCodexUsage({ rateLimits: { planType: 'unknown' } }, planType);
			assert.equal(usage.status, 'unavailable');
			assert.equal(usage.plan, expected);
		}
	});
});
