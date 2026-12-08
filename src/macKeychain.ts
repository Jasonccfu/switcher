import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';
import { readTextFile, type CredentialLocation, type CredentialStore } from './claudeCredentialStore';

/**
 * macOS: Claude Code keeps the OAuth credential in the login Keychain as a generic
 * password. The names below mirror the official Claude Code extension: service
 * `Claude Code-credentials`, plus `-<first 8 hex of sha256(CLAUDE_CONFIG_DIR)>` for a
 * custom config directory, and the login user name as the account.
 */

export interface SecurityResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Runs `/usr/bin/security`; `input` goes to stdin. */
export type SecurityRunner = (args: readonly string[], input?: string) => Promise<SecurityResult>;

const securityPath = '/usr/bin/security';
const notFound = 44;
// `security -i` reads commands with a 4096-byte buffer and silently truncates longer lines.
const stdinLineLimit = 4096 - 64;
// Long enough for the user to answer a Keychain access prompt.
const timeoutMs = 60_000;

export const defaultKeychainService = 'Claude Code-credentials';

export function keychainServiceName(configDirectory?: string): string {
	if (!configDirectory) {
		return defaultKeychainService;
	}
	const digest = createHash('sha256').update(configDirectory.normalize('NFC')).digest('hex').slice(0, 8);
	return `${defaultKeychainService}-${digest}`;
}

export function keychainAccount(): string {
	let name: string | undefined;
	try {
		name = process.env.USER || userInfo().username;
	} catch {
		name = undefined;
	}
	return name && /^[a-zA-Z0-9._-]+$/.test(name) ? name : 'claude-code-user';
}

export const runSecurity: SecurityRunner = (args, input) => new Promise((resolve, reject) => {
	const child = spawn(securityPath, args, { stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs });
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	child.stdout.on('data', chunk => stdout.push(chunk));
	child.stderr.on('data', chunk => stderr.push(chunk));
	child.once('error', reject);
	child.once('close', (code, signal) => {
		if (signal) {
			reject(new Error('macOS 鑰匙圈沒有回應。請確認鑰匙圈已解鎖，並允許存取 Claude Code 的登入資料。'));
			return;
		}
		resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
	});
	child.stdin.end(input ?? '');
});

function decodePassword(output: string): string {
	const text = output.replace(/\n$/, '');
	// `security -w` prints a value with non-printable bytes as hex.
	if (!text.startsWith('{') && /^(?:[0-9a-f]{2})+$/i.test(text)) {
		return Buffer.from(text, 'hex').toString('utf8');
	}
	return text;
}

function quote(value: string): string {
	return `"${value.replace(/["\\]/g, match => `\\${match}`)}"`;
}

function keychainFailure(action: string): Error {
	// stderr can echo item details, so it stays out of the message.
	return new Error(`無法${action} macOS 鑰匙圈中的 Claude Code 登入資料。請確認鑰匙圈已解鎖，並在系統詢問時允許存取。`);
}

export function macKeychainStore(run: SecurityRunner = runSecurity, account = keychainAccount()): CredentialStore {
	return {
		async read(location: CredentialLocation) {
			if (!location.keychainService) {
				return readTextFile(location.credentialsFile);
			}
			const result = await run(['find-generic-password', '-a', account, '-w', '-s', location.keychainService]);
			if (result.code === notFound) {
				// Claude Code falls back to the plaintext file when the Keychain is unavailable.
				return readTextFile(location.credentialsFile);
			}
			if (result.code !== 0) {
				throw keychainFailure('讀取');
			}
			return decodePassword(result.stdout);
		},
		async write(location: CredentialLocation, text: string) {
			if (!location.keychainService) {
				throw keychainFailure('寫入');
			}
			const hex = Buffer.from(text, 'utf8').toString('hex');
			const line = `add-generic-password -U -a ${quote(account)} -s ${quote(location.keychainService)} -X ${hex}\n`;
			// stdin keeps the secret out of the process list; very large values need argv.
			const result = line.length <= stdinLineLimit
				? await run(['-i'], line)
				: await run(['add-generic-password', '-U', '-a', account, '-s', location.keychainService, '-X', hex]);
			if (result.code !== 0) {
				throw keychainFailure('寫入');
			}
			// `security -i` can report success for a command that failed, so read the value back.
			const check = await run(['find-generic-password', '-a', account, '-w', '-s', location.keychainService]);
			if (check.code !== 0 || decodePassword(check.stdout) !== text) {
				throw keychainFailure('寫入');
			}
		},
		async remove(location: CredentialLocation) {
			if (!location.keychainService) {
				return;
			}
			const result = await run(['delete-generic-password', '-a', account, '-s', location.keychainService]);
			if (result.code !== 0 && result.code !== notFound) {
				throw keychainFailure('刪除');
			}
		},
	};
}
