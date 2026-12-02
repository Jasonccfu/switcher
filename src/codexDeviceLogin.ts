import { createInterface } from 'node:readline';
import { startCodexAppServer, stopCodexProcess } from './codexAppServer';
import { AccountProfile } from './profiles';

export interface CodexDeviceCode {
	verificationUrl: string;
	userCode: string;
}

export class CodexAppServerShutdownError extends Error {
	constructor(readonly closed: Promise<void>) {
		super('無法確認 Codex 配對程序已結束。請稍後再試。');
		this.name = 'CodexAppServerShutdownError';
	}
}

interface AppServerMessage {
	id?: number;
	method?: string;
	result?: {
		type?: string;
		loginId?: string;
		verificationUrl?: string;
		userCode?: string;
	};
	error?: unknown;
	params?: { loginId?: string; success?: boolean };
}

function verificationPage(value: unknown): string | undefined {
	const url = typeof value === 'string' ? URL.parse(value) : null;
	if (url?.origin === 'https://auth.openai.com' && url.pathname === '/codex/device' &&
		!url.username && !url.password && !url.search && !url.hash) {
		return url.href;
	}
}

function canceledLogin(): Error {
	const error = new Error('已取消 Codex 裝置配對。');
	error.name = 'AbortError';
	return error;
}

export async function signInCodexDevice(
	profile: AccountProfile,
	onCode: (code: CodexDeviceCode) => void,
	signal: AbortSignal,
	defaultHome?: string | null,
	executable?: string,
): Promise<void> {
	if (signal.aborted) {
		throw canceledLogin();
	}
	const child = startCodexAppServer(profile, defaultHome, { executable });
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
	return new Promise<void>((resolve, reject) => {
		let phase: 'initializing' | 'requesting' | 'pairing' | 'closing' = 'initializing';
		let loginId: string | undefined;
		let resultError: Error | undefined;
		let forceStop: NodeJS.Timeout | undefined;
		let shutdownDeadline: NodeJS.Timeout | undefined;
		let timeout = setTimeout(() => {
			finish(new Error('等待 Codex 配對碼逾時。請確認連線後再試。'));
		}, 30_000);

		function send(message: object): void {
			if (child.stdin.writable) {
				child.stdin.write(`${JSON.stringify(message)}\n`);
			}
		}

		function finish(error?: Error, cancel = false): void {
			if (phase === 'closing') {
				return;
			}
			phase = 'closing';
			resultError = error;
			clearTimeout(timeout);
			signal.removeEventListener('abort', abort);
			forceStop = setTimeout(() => stopCodexProcess(child), 500);
			shutdownDeadline = setTimeout(() => reject(new CodexAppServerShutdownError(closed)), 5000);
			if (cancel && loginId) {
				send({ id: 3, method: 'account/login/cancel', params: { loginId } });
			}
			lines.close();
			child.stdout.resume();
			child.stdin.end();
		}

		function abort(): void {
			finish(canceledLogin(), true);
		}

		child.stdin.on('error', () => finish(new Error('無法連線到 Codex。請確認 Codex CLI 已安裝。')));
		lines.on('error', () => finish(new Error('無法讀取 Codex 裝置配對狀態。')));
		child.on('error', () => finish(new Error('無法啟動 Codex。請確認 Codex CLI 已安裝。')));
		child.once('close', () => {
			finish(new Error('Codex 已結束，裝置配對未完成。'));
			clearTimeout(forceStop);
			clearTimeout(shutdownDeadline);
			if (resultError) {
				reject(resultError);
			} else {
				resolve();
			}
		});
		signal.addEventListener('abort', abort, { once: true });
		lines.on('line', (line: string) => {
			let message: AppServerMessage | null;
			try {
				message = JSON.parse(line);
			} catch {
				return;
			}
			if (phase === 'initializing' && message?.id === 1) {
				if (message.error || !message.result) {
					finish(new Error('無法初始化 Codex。請更新 Codex CLI 後再試。'));
					return;
				}
				phase = 'requesting';
				send({ method: 'initialized' });
				send({ id: 2, method: 'account/login/start', params: { type: 'chatgptDeviceCode' } });
			} else if (phase === 'requesting' && message?.id === 2) {
				const result = message.result;
				if (message.error || result?.type !== 'chatgptDeviceCode') {
					finish(new Error('Codex 無法開始裝置配對。請確認 CLI 版本與帳號的裝置驗證設定。'));
					return;
				}
				loginId = typeof result.loginId === 'string' ? result.loginId : undefined;
				const verificationUrl = verificationPage(result.verificationUrl);
				const userCode = result.userCode;
				if (!loginId || !verificationUrl || typeof userCode !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(userCode)) {
					finish(new Error('Codex 回傳的配對資訊無效。'), true);
					return;
				}
				phase = 'pairing';
				clearTimeout(timeout);
				timeout = setTimeout(() => finish(new Error('Codex 裝置配對逾時，請重新取得配對碼。'), true), 15 * 60_000);
				try {
					onCode({ verificationUrl, userCode });
				} catch {
					finish(new Error('無法顯示 Codex 配對碼。'), true);
				}
			} else if (phase === 'pairing' && message?.method === 'account/login/completed' && message.params?.loginId === loginId) {
				finish(message.params?.success === true ? undefined : new Error('Codex 裝置配對未完成，請重新取得配對碼。'));
			}
		});
		send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'switcher', title: 'Switcher', version: '1.0.0' } } });
	});
}
