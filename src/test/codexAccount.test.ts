import * as assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';
import { readCodexAccount } from '../codexAccount';
import appServer = require('../codexAppServer');

suite('Codex account preflight', () => {
	const profile = { provider: 'codex' as const, name: 'Work', directory: 'C:\\Profiles\\Work' };

	teardown(() => mock.restoreAll());

	function replyToAccountRead(response: object) {
		const stdin = new PassThrough();
		const stdout = new PassThrough();
		const child = Object.assign(new EventEmitter(), { stdin, stdout });
		const launch = mock.method(appServer, 'startCodexAppServer', () => child as unknown as ReturnType<typeof appServer.startCodexAppServer>);
		const calls: { id?: number; method: string; params?: unknown }[] = [];
		stdin.on('data', (data: Buffer) => {
			const message = JSON.parse(data.toString());
			calls.push(message);
			if (message.method === 'initialize') {
				stdout.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
			} else if (message.method === 'account/read') {
				stdout.write(`${JSON.stringify({ id: 100, result: { account: null } })}\n`);
				stdout.write(`${JSON.stringify({ id: message.id, ...response })}\n`);
			}
		});
		stdin.once('finish', () => child.emit('close', 0));
		return { launch, calls };
	}

	test('checks the selected login without refreshing tokens or requesting quotas', async () => {
		const { launch, calls } = replyToAccountRead({ result: { account: { type: 'chatgpt', email: '  work@example.com  ' } } });
		const options = { inheritedEnvironment: true, executable: 'C:\\Bundled Codex\\codex.exe' };
		assert.deepEqual(await readCodexAccount(profile, null, options), { type: 'chatgpt', name: 'work@example.com' });
		assert.deepEqual(launch.mock.calls[0].arguments, [profile, null, options]);
		assert.deepEqual(calls.slice(1), [
			{ method: 'initialized' },
			{ id: 2, method: 'account/read', params: { refreshToken: false } },
		]);
	});

	test('preserves a canonical user ID when the ChatGPT account has no email', async () => {
		replyToAccountRead({ result: { account: { type: 'chatgpt', email: null }, userId: 'user-test-profile' } });
		assert.deepEqual(await readCodexAccount(profile), { type: 'chatgpt', userId: 'user-test-profile' });
	});

	test('returns no identity when the selected profile is signed out', async () => {
		replyToAccountRead({ result: { account: null, requiresOpenaiAuth: true } });
		assert.equal(await readCodexAccount(profile), undefined);
	});

	test('distinguishes an API key login from a named ChatGPT login', async () => {
		replyToAccountRead({ result: { account: { type: 'apiKey' } } });
		assert.deepEqual(await readCodexAccount(profile), { type: 'apiKey' });
	});

	test('reports CLI errors instead of interpreting them as signed out', async () => {
		replyToAccountRead({ error: { code: -32601, message: 'fixture-internal-diagnostic' } });
		await assert.rejects(readCodexAccount(profile), error =>
			error instanceof Error && error.message.includes('更新 CLI') && !error.message.includes('fixture-internal-diagnostic'));
	});
});
