import * as assert from 'node:assert/strict';
import childProcess = require('node:child_process');
import { resolve } from 'node:path';
import { mock } from 'node:test';
import { readClaudeAccount, verifyClaudeAccount } from '../claudePlan';

suite('Claude Code account preflight', () => {
	const directory = resolve('fixture-claude-profile');
	const profile = { provider: 'claude' as const, name: 'Work', directory };
	const defaultProfile = { provider: 'claude' as const, name: 'Claude Code' };
	const cwd = resolve('fixture-workspace');
	const bundled = resolve('fixture-claude.exe');

	teardown(() => mock.restoreAll());

	function simulateCLI(stdout: string, failure?: { code?: number | string; killed?: boolean }, stderr = '') {
		const launches: { executable: string; args: readonly string[]; options: childProcess.ExecFileOptions }[] = [];
		mock.method(childProcess, 'execFile', ((executable, args, options, callback) => {
			launches.push({ executable, args, options });
			queueMicrotask(() => callback(failure ? Object.assign(new Error('fixture-credential-output'), failure) : null, stdout, stderr));
			return {} as childProcess.ChildProcess;
		}) as (executable: string, args: readonly string[], options: childProcess.ExecFileOptions, callback: (error: Error | null, stdout: string, stderr: string) => void) => childProcess.ChildProcess);
		return launches;
	}

	test('checks the selected config directory and returns the reported identity without usage data', async () => {
		const launches = simulateCLI(`\uFEFF${JSON.stringify({
			loggedIn: true, authMethod: 'claude.ai', configDirectory: directory, email: ' work@example.com ', subscriptionType: 'max', planTier: 'max_5x',
		})}`);
		const oldKey = process.env.ANTHROPIC_API_KEY;
		process.env.ANTHROPIC_API_KEY = 'fixture-unrelated-key';
		try {
			assert.deepEqual(await verifyClaudeAccount(profile, cwd, bundled, resolve('fixture-default-claude')), {
				loggedIn: true, accountName: 'work@example.com', plan: 'Max 5x',
			});
		} finally {
			if (oldKey === undefined) {
				delete process.env.ANTHROPIC_API_KEY;
			} else {
				process.env.ANTHROPIC_API_KEY = oldKey;
			}
		}
		assert.equal(launches[0].executable, bundled);
		assert.deepEqual(launches[0].args, ['auth', 'status', '--json']);
		assert.equal(launches[0].options.cwd, cwd);
		assert.equal(launches[0].options.env?.CLAUDE_CONFIG_DIR, directory);
		assert.equal(launches[0].options.env?.ANTHROPIC_API_KEY, undefined);
	});

	test('supports older Claude Code versions that omit the config directory and expiration', async () => {
		const launches = simulateCLI(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', displayName: 'Work' }));
		assert.equal((await verifyClaudeAccount(profile)).accountName, 'Work');
		assert.deepEqual(launches[0].args, process.platform === 'win32' ? ['/d', '/c', 'claude', 'auth', 'status', '--json'] : ['auth', 'status', '--json']);
	});

	test('recognizes a logged in account even when Claude reports no name or plan', async () => {
		simulateCLI('{"loggedIn":true,"authMethod":"oauth_token","email":null}');
		const account = await readClaudeAccount(defaultProfile);
		assert.equal(account.loggedIn, true);
		assert.equal(account.accountName, undefined);
		assert.equal(account.plan, undefined);
	});

	test('probes the configured default Claude account in its effective config directory', async () => {
		const launches = simulateCLI(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', configDirectory: directory }));
		assert.equal((await readClaudeAccount(defaultProfile, cwd, bundled, directory)).loggedIn, true);
		assert.equal(launches[0].options.env?.CLAUDE_CONFIG_DIR, directory);
		await assert.rejects(verifyClaudeAccount(defaultProfile, cwd, bundled, resolve('fixture-other-profile')), /不同的設定目錄/);
	});

	test('handles the documented signed-out JSON response with exit code 1', async () => {
		simulateCLI('{"loggedIn":false,"authMethod":"none"}', { code: 1 });
		await assert.rejects(verifyClaudeAccount(profile), /尚未登入/);
		assert.deepEqual(await readClaudeAccount(profile), {});
	});

	test('rejects a different reported config directory', async () => {
		simulateCLI(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', configDirectory: resolve('fixture-other-profile') }));
		await assert.rejects(verifyClaudeAccount(profile), /不同的設定目錄/);
	});

	test('rejects a known expiration even if the CLI retained its login state', async () => {
		simulateCLI(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2000-01-01T00:00:00.000Z' }));
		await assert.rejects(verifyClaudeAccount(profile), /登入已過期/);
	});

	test('reports a missing executable', async () => {
		simulateCLI('', { code: 'ENOENT' });
		await assert.rejects(verifyClaudeAccount(profile, cwd, bundled), /找不到 Claude Code CLI/);
	});

	test('reports timeout without leaking raw CLI details', async () => {
		simulateCLI('', { killed: true }, 'fixture-credential-output');
		await assert.rejects(verifyClaudeAccount(profile), error =>
			error instanceof Error && error.message.includes('逾時') && !error.message.includes('fixture-credential-output'));
	});

	test('rejects a malformed successful response', async () => {
		simulateCLI('{"loggedIn":"true","email":"fixture-credential-output"}');
		await assert.rejects(verifyClaudeAccount(profile), error =>
			error instanceof Error && error.message.includes('格式無法辨識') && !error.message.includes('fixture-credential-output'));
	});
});
