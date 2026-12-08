import { mkdir, rm, stat, utimes } from 'node:fs/promises';

/**
 * Claude Code guards its credential and config files with proper-lockfile style
 * lock directories (`<target>.lock`, created with mkdir). Taking the same locks
 * keeps a swap from landing inside a token refresh, where the refreshed token of
 * the old account would overwrite the new one.
 */

export class ClaudeLockTimeout extends Error {
	constructor() {
		super('Claude Code 正在更新登入憑證。請過幾秒再試一次。');
		this.name = 'ClaudeLockTimeout';
	}
}

export interface LockSpec {
	path: string;
	staleMs: number;
}

const pollMs = 100;
const touchMs = 3_000;

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function isStale(path: string, staleMs: number): Promise<boolean> {
	const info = await stat(path).catch(() => undefined);
	return info !== undefined && Date.now() - info.mtimeMs > staleMs;
}

async function acquire({ path, staleMs }: LockSpec, deadline: number): Promise<() => Promise<void>> {
	for (;;) {
		try {
			await mkdir(path);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error;
			}
		}
		if (await isStale(path, staleMs)) {
			await rm(path, { recursive: true, force: true });
			continue;
		}
		if (Date.now() >= deadline) {
			throw new ClaudeLockTimeout();
		}
		await delay(pollMs);
	}
	const touch = setInterval(() => {
		const now = new Date();
		void utimes(path, now, now).catch(() => {});
	}, touchMs);
	return async () => {
		clearInterval(touch);
		await rm(path, { recursive: true, force: true });
	};
}

/** Runs `task` while holding every lock, taken in order and released in reverse. */
export async function withLocks<T>(locks: readonly LockSpec[], timeoutMs: number, task: () => Promise<T>): Promise<T> {
	const releases: (() => Promise<void>)[] = [];
	try {
		for (const lock of locks) {
			releases.push(await acquire(lock, Date.now() + timeoutMs));
		}
		return await task();
	} finally {
		for (const release of releases.reverse()) {
			await release().catch(() => {});
		}
	}
}
