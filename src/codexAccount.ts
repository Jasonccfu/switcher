import { createInterface } from 'node:readline';
import { startCodexAppServer, stopCodexProcess, type CodexAppServerOptions } from './codexAppServer';
import type { AccountProfile } from './profiles';

interface CodexAccount {
	name?: string;
	type: 'chatgpt' | 'apiKey';
	userId?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function trimmedString(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export async function readCodexAccount(
	profile: AccountProfile,
	defaultHome?: string | null,
	options?: CodexAppServerOptions,
): Promise<CodexAccount | undefined> {
	const child = startCodexAppServer(profile, defaultHome, options);
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	return new Promise((resolve, reject) => {
		let requestId = 1;
		let settled = false;
		let forceStop: NodeJS.Timeout | undefined;
		const timeout = setTimeout(() => fail('確認 Codex 帳號逾時，請再試一次。'), 10_000);

		function close(): void {
			settled = true;
			clearTimeout(timeout);
			lines.close();
			child.stdout.resume();
			child.stdin.end();
			forceStop = setTimeout(() => stopCodexProcess(child), 500);
			forceStop.unref();
		}

		function complete(account?: CodexAccount): void {
			close();
			resolve(account);
		}

		function fail(message: string): void {
			if (!settled) {
				close();
				reject(new Error(message));
			}
		}

		function send(message: object): void {
			child.stdin.write(`${JSON.stringify(message)}\n`);
		}

		child.once('error', () => fail('無法啟動 Codex CLI 來確認帳號。請確認 CLI 已安裝。'));
		child.once('close', code => {
			fail(code === 127 || code === 9009
				? '找不到 Codex CLI。請確認 CLI 已安裝並加入 PATH。'
				: 'Codex CLI 在回傳帳號前已結束。');
			clearTimeout(forceStop);
		});
		child.stdin.on('error', () => fail('無法與 Codex CLI 連線來確認帳號。'));
		lines.on('error', () => fail('無法讀取 Codex CLI 的帳號回應。'));
		lines.on('line', line => {
			let message: Record<string, unknown> | undefined;
			try {
				message = asRecord(JSON.parse(line));
			} catch {
				return;
			}
			if (settled || message?.id !== requestId) {
				return;
			}
			const result = asRecord(message.result);
			if (message.error || !result) {
				fail(asRecord(message.error)?.code === -32601
					? '此版本的 Codex CLI 無法確認帳號，請更新 CLI。'
					: 'Codex CLI 無法確認目前帳號。');
				return;
			}
			if (requestId === 1) {
				requestId = 2;
				send({ method: 'initialized' });
				send({ id: requestId, method: 'account/read', params: { refreshToken: false } });
				return;
			}
			const account = asRecord(result.account);
			if (account?.type === 'apiKey') {
				complete({ type: 'apiKey' });
			} else if (account?.type === 'chatgpt') {
				const name = trimmedString(account.email) ?? trimmedString(account.displayName);
				const userId = trimmedString(result.userId);
				complete(name || userId ? { type: 'chatgpt', ...(name && { name }), ...(userId && { userId }) } : undefined);
			} else if (result.account === null || typeof account?.type === 'string') {
				complete();
			} else {
				fail('Codex CLI 回傳的帳號資料格式無法辨識。');
			}
		});
		send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'switcher', title: 'Switcher', version: '1.0.0' } } });
	});
}
