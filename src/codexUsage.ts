import { createInterface } from 'node:readline';
import { startCodexAppServer, stopCodexProcess } from './codexAppServer';
import { AccountProfile } from './profiles';
import type { AccountUsage, UsageWindow } from './usage';

// Match the account labels shown by the Codex CLI's status view.
const planLabels = new Map<string, string>([
	['free', 'Free'],
	['go', 'Go'],
	['plus', 'Plus'],
	['pro', 'Pro 200'],
	['prolite', 'Pro 100'],
	['promax', 'Pro 500'],
	['team', 'Business'],
	['self_serve_business_prolite', 'Business Premium'],
	['self_serve_business_usage_based', 'Business'],
	['business', 'Enterprise'],
	['ent26', 'Enterprise'],
	['enterprise_cbp_automation', 'Enterprise (Automation)'],
	['enterprise_cbp_usage_based', 'Enterprise'],
	['enterprise', 'Enterprise'],
	['edu', 'Edu'],
	['edu_plus', 'Edu Plus'],
	['edu_pro', 'Edu Pro'],
	['sci', 'Academic Researchers'],
	['sci_plus', 'Academic Researchers Plus'],
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function planLabel(value: unknown): string | undefined {
	return typeof value === 'string' ? planLabels.get(value) : undefined;
}

function displayName(value: unknown): string | undefined {
	return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function unavailable(message: string, plan?: string): AccountUsage {
	return plan ? { status: 'unavailable', message, plan } : { status: 'unavailable', message };
}

function windowLabel(duration: number | undefined, fallbackLabel: string): string {
	if (duration === 10080) {
		return 'Weekly';
	}
	if (duration === undefined) {
		return fallbackLabel;
	}
	if (duration % 1440 === 0) {
		return `${duration / 1440}-day`;
	}
	return duration % 60 === 0 ? `${duration / 60}-hour` : `${duration}-minute`;
}

export function parseCodexUsage(result: Record<string, unknown>, accountPlan?: string): AccountUsage {
	const buckets = asRecord(result.rateLimitsByLimitId);
	const bucket = asRecord(buckets?.codex) ?? asRecord(result.rateLimits);
	const plan = planLabel(bucket?.planType) ?? planLabel(accountPlan);
	const windows: { window: UsageWindow; order: number }[] = [];
	for (const [key, fallbackLabel] of [['primary', 'Primary window'], ['secondary', 'Secondary window']]) {
		const value = asRecord(bucket?.[key]);
		const usedPercent = value?.usedPercent;
		if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) {
			continue;
		}
		const length = value?.windowDurationMins;
		const duration = typeof length === 'number' && Number.isInteger(length) && length > 0 ? length : undefined;
		const resetTime = typeof value?.resetsAt === 'number' ? value.resetsAt * 1000 : Number.NaN;
		windows.push({
			window: {
				label: windowLabel(duration, fallbackLabel),
				usedPercent,
				resetAt: resetTime > 0 && resetTime <= 8.64e15 ? resetTime : undefined,
			},
			order: duration === 300 ? 0 : duration === 10080 ? 1 : 2,
		});
	}
	if (windows.length === 0) {
		return unavailable('Codex 尚未回傳這個帳號的訂閱額度。', plan);
	}
	return {
		status: 'ready',
		windows: windows.sort((left, right) => left.order - right.order).map(({ window }) => window),
		updatedAt: Date.now(),
		plan,
		source: 'live',
	};
}

export async function readCodexUsage(profile: AccountProfile, defaultHome?: string | null, executable?: string): Promise<AccountUsage> {
	const child = startCodexAppServer(profile, defaultHome, { executable });
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

	return new Promise<AccountUsage>(resolve => {
		let settled = false;
		let requestId = 1;
		let accountPlan: string | undefined;
		let accountName: string | undefined;
		let cleanup: NodeJS.Timeout | undefined;
		const timeout = setTimeout(() => finish(unavailable('讀取 Codex 用量逾時。請確認連線後再試。')), 15000);

		function finish(result: AccountUsage): void {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timeout);
			lines.close();
			child.stdout.resume();
			child.stdin.end();
			if (child.pid && child.exitCode === null && child.signalCode === null) {
				cleanup = setTimeout(() => stopCodexProcess(child), 500);
				cleanup.unref();
			}
			const usage = result.status === 'unavailable' && !result.plan
				? unavailable(result.message, planLabel(accountPlan))
				: result;
			resolve(accountName ? { ...usage, accountName } : usage);
		}

		function send(message: object): void {
			child.stdin.write(`${JSON.stringify(message)}\n`);
		}

		child.once('error', (error: NodeJS.ErrnoException) => {
			finish(unavailable(error.code === 'ENOENT' ? '請安裝 Codex CLI，並確認它在 PATH 中。' : '無法啟動 Codex CLI。'));
		});
		child.once('close', code => {
			clearTimeout(cleanup);
			finish(unavailable(code === 9009 || code === 127 ? '請安裝 Codex CLI，並確認它在 PATH 中。' : 'Codex CLI 在回傳用量前已關閉。'));
		});
		child.stdin.on('error', () => {});
		lines.on('error', () => finish(unavailable('無法讀取 Codex CLI 的用量回應。')));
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
			if (!result || message.error) {
				const unsupported = asRecord(message.error)?.code === -32601;
				finish(unavailable(unsupported ? '請更新 Codex CLI 以查看訂閱用量。' : '無法讀取 Codex 用量。請確認登入與連線。'));
				return;
			}
			if (requestId === 1) {
				requestId = 2;
				send({ method: 'initialized' });
				send({ id: requestId, method: 'account/read', params: { refreshToken: false } });
				return;
			}
			if (requestId === 2) {
				const account = asRecord(result.account);
				accountName = displayName(account?.email) ?? displayName(account?.displayName);
				if (!account && result.requiresOpenaiAuth !== false) {
					finish(unavailable('登入這個 Codex 帳號即可查看用量。'));
					return;
				}
				if (account?.type !== 'chatgpt') {
					const plan = account?.type === 'apiKey' ? 'API Key' : undefined;
					finish(unavailable('使用 ChatGPT 帳號登入即可查看訂閱額度。', plan));
					return;
				}
				accountPlan = typeof account.planType === 'string' ? account.planType : undefined;
				requestId = 3;
				send({ id: requestId, method: 'account/rateLimits/read' });
				return;
			}
			finish(parseCodexUsage(result, accountPlan));
		});
		send({ id: requestId, method: 'initialize', params: { clientInfo: { name: 'switcher', title: 'Switcher', version: '1.0.0' } } });
	});
}
