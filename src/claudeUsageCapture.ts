import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import type { UsageWindow } from './usage';

interface ClaudeStatusLine {
	rate_limits?: {
		five_hour?: RateLimit;
		seven_day?: RateLimit;
		spend_limit?: RateLimit;
	};
	context_window?: { used_percentage?: unknown; current_usage?: unknown };
}

interface RateLimit {
	used_percentage?: unknown;
	resets_at?: unknown;
}

export interface ClaudeUsageSnapshot {
	updatedAt: number;
	windows: UsageWindow[];
}

export function parseClaudeStatusLine(input: string, now = Date.now()): ClaudeUsageSnapshot | undefined {
	const status = JSON.parse(input.replace(/^\uFEFF/, '')) as ClaudeStatusLine | null;
	const limits = status?.rate_limits;
	const windows: UsageWindow[] = [];
	for (const [label, limit] of [
		['5-hour', limits?.five_hour],
		['Weekly', limits?.seven_day],
		['Spend limit', limits?.spend_limit],
	] as const) {
		const usedPercent = limit?.used_percentage;
		if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) {
			continue;
		}
		const resetsAt = limit?.resets_at;
		const resetAt = typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0
			? resetsAt * 1000
			: undefined;
		if (!resetAt || resetAt > now) {
			windows.push({ label, usedPercent, resetAt });
		}
	}
	const context = status?.context_window;
	const contextUsed = context?.used_percentage;
	if (context?.current_usage && typeof contextUsed === 'number' && Number.isFinite(contextUsed) && contextUsed >= 0) {
		windows.push({ label: 'Current context', usedPercent: contextUsed });
	}
	return windows.length > 0 ? { updatedAt: now, windows } : undefined;
}

export function writeClaudeSnapshot(path: string, value: object): void {
	const temporaryPath = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporaryPath, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
		renameSync(temporaryPath, path);
	} finally {
		rmSync(temporaryPath, { force: true });
	}
}

if (require.main === module) {
	try {
		const destination = process.argv[2];
		const snapshot = parseClaudeStatusLine(readFileSync(0, 'utf8'));
		if (destination && snapshot) {
			writeClaudeSnapshot(destination, snapshot);
			const percentage = snapshot.windows.find(window => window.label === '5-hour')?.usedPercent;
			process.stdout.write(percentage === undefined ? 'Switcher' : `Switcher · 5h ${Math.round(percentage)}% used`);
		}
	} catch {
		// The sidebar reports unavailable data if a status line update could not be written.
	}
}
