import { homedir } from 'node:os';
import { win32 } from 'node:path';
import type { WindowsCodexHomes } from './codexHome';
import { directoryPrefix, validateProfileName } from './profiles';

export function sameCodexHome(left: string | null | undefined, right: string | null | undefined): boolean {
	const defaultHome = win32.join(homedir(), '.codex');
	return win32.resolve(left || defaultHome).toLowerCase() === win32.resolve(right || defaultHome).toLowerCase();
}

export function isSwitcherCodexHome(storagePath: string, home: string | null): boolean {
	if (!home) {
		return false;
	}
	const directory = win32.resolve(home);
	const codexProfiles = win32.join(storagePath, 'profiles', 'codex');
	if (!sameCodexHome(win32.dirname(directory), codexProfiles)) {
		return false;
	}
	const basename = win32.basename(directory);
	const name = basename.slice(directoryPrefix.length);
	return basename.toLowerCase().startsWith(directoryPrefix)
		&& name === name.trim().normalize()
		&& !validateProfileName(name);
}

export function originalCodexHome(
	storagePath: string,
	homes: WindowsCodexHomes,
	saved: { user: string | null } | undefined,
): string | null {
	const userHome = isSwitcherCodexHome(storagePath, homes.user) ? saved?.user : homes.user;
	return userHome ?? homes.machine;
}

export async function setVerifiedCodexHome(
	previous: WindowsCodexHomes,
	targetUserHome: string | null,
	read: () => Promise<WindowsCodexHomes>,
	write: (home: string | null) => Promise<void>,
	verifyAccount: (home: string | null) => Promise<void>,
): Promise<string | null> {
	const originalHome = previous.user ?? previous.machine;
	const targetHome = targetUserHome ?? previous.machine;
	const changed = !sameCodexHome(originalHome, targetHome);
	const current = await read();
	if (current.user !== previous.user || current.machine !== previous.machine) {
		throw new Error('Windows 的 Codex 設定已變更。請重新選擇帳號。');
	}
	try {
		if (changed) {
			await write(targetUserHome);
		}
		const updated = await read();
		if (!sameCodexHome(updated.user ?? updated.machine, targetHome)) {
			throw new Error('Windows 未套用選定的 Codex profile。');
		}
		await verifyAccount(updated.user ?? updated.machine);
		const verified = await read();
		if (verified.user !== updated.user || verified.machine !== updated.machine) {
			throw new Error('驗證期間 Windows 的 Codex 設定已變更。請重新選擇帳號。');
		}
		return verified.user ?? verified.machine;
	} catch (error) {
		if (changed) {
			try {
				const updated = await read();
				if (updated.user === targetUserHome) {
					await write(previous.user);
					if ((await read()).user !== previous.user) {
						throw new Error('Rollback did not restore CODEX_HOME');
					}
				}
			} catch {
				throw new Error('Codex 驗證失敗，且無法確認 Windows 已還原原本設定。');
			}
		}
		throw error;
	}
}
