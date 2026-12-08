import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

/** Where Claude Code keeps one config home's OAuth credential. */
export interface CredentialLocation {
	credentialsFile: string;
	/** macOS Keychain service name; undefined where Claude Code uses the file. */
	keychainService?: string;
}

/** Reads and writes the raw credential JSON text of a Claude Code config home. */
export interface CredentialStore {
	read(location: CredentialLocation): Promise<string | undefined>;
	write(location: CredentialLocation, text: string): Promise<void>;
	remove(location: CredentialLocation): Promise<void>;
}

export async function readTextFile(file: string): Promise<string | undefined> {
	try {
		return await readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
}

export async function writeTextFile(file: string, text: string): Promise<void> {
	const temporary = `${file}.switcher-${randomBytes(6).toString('hex')}.tmp`;
	try {
		await writeFile(temporary, text, { mode: 0o600 });
		await rename(temporary, file);
	} catch {
		await rm(temporary, { force: true }).catch(() => {});
		// Windows refuses to rename over a file another process holds open.
		await writeFile(file, text, { mode: 0o600 });
	}
}

/** Windows and Linux: Claude Code keeps the credential in `.credentials.json`. */
export const fileCredentialStore: CredentialStore = {
	read: location => readTextFile(location.credentialsFile),
	write: (location, text) => writeTextFile(location.credentialsFile, text),
	remove: location => rm(location.credentialsFile, { force: true }),
};
