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
