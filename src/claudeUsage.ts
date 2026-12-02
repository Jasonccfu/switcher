import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeClaudeSnapshot, type ClaudeUsageSnapshot } from './claudeUsageCapture';
import { terminalLaunch, type AccountProfile } from './profiles';
import type { AccountUsage } from './usage';

const settingsName = '.switcher-status-line';
const snapshotName = '.switcher-usage';
const generationName = '.switcher-usage-generation.json';
const settingsEnvironment = 'SWITCHER_CLAUDE_STATUS_SETTINGS';

async function usageGeneration(directory: string): Promise<string | undefined> {
	let marker: { id?: unknown } | null;
	try {
		marker = JSON.parse(await readFile(join(directory, generationName), 'utf8')) as typeof marker;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
			return undefined;
		}
		throw error;
	}
	if (typeof marker?.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(marker.id)) {
		throw new Error('Invalid Claude usage session marker');
	}
	return marker.id;
}

function generationFile(directory: string, basename: string, generation?: string): string {
	return join(directory, generation ? `${basename}-${generation}.json` : `${basename}.json`);
}

async function hasCustomStatusLine(settingsPath: string): Promise<boolean> {
	try {
		const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as { statusLine?: unknown } | null;
		const statusLine = settings?.statusLine;
		return statusLine !== null && statusLine !== undefined;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== 'ENOENT';
	}
}

function captureCommand(destination: string): string {
	const argumentsToNode = [process.execPath, join(__dirname, 'claudeUsageCapture.js'), destination];
	if (process.platform === 'win32') {
		const command = argumentsToNode.map(argument => `'${argument.replace(/'/g, "''")}'`).join(' ');
		// Claude can use Git Bash or PowerShell on Windows. The encoded script is a
		// single portable argument, and this only changes Electron's mode for the child.
		const script = [
			"$env:ELECTRON_RUN_AS_NODE = '1'",
			"$ProgressPreference = 'SilentlyContinue'",
			'$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
			`[Console]::In.ReadToEnd() | & ${command}`,
			'exit $LASTEXITCODE',
		].join('\n');
		return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
	}
	const command = argumentsToNode.map(argument => `'${argument.replace(/'/g, "'\\''")}'`).join(' ');
	return `ELECTRON_RUN_AS_NODE=1 ${command}`;
}

export async function prepareClaudeUsage(
	profile: AccountProfile,
	workspaceDirectory?: string,
): Promise<{ command: string; env: Record<string, string | null> } | undefined> {
	if (!profile.directory) {
		return undefined;
	}
	const settingsPaths = [join(profile.directory, 'settings.json')];
	if (workspaceDirectory) {
		settingsPaths.push(
			join(workspaceDirectory, '.claude', 'settings.json'),
			join(workspaceDirectory, '.claude', 'settings.local.json'),
		);
	}
	if ((await Promise.all(settingsPaths.map(hasCustomStatusLine))).some(Boolean)) {
		return undefined;
	}
	const generation = await usageGeneration(profile.directory);
	const settingsPath = generationFile(profile.directory, settingsName, generation);
	writeClaudeSnapshot(settingsPath, {
		statusLine: { type: 'command', command: captureCommand(generationFile(profile.directory, snapshotName, generation)) },
	});
	const value = process.platform === 'win32' ? `%${settingsEnvironment}%` : `$${settingsEnvironment}`;
	return {
		command: `claude --settings "${value}"`,
		env: { ...terminalLaunch(profile, 'open').env, [settingsEnvironment]: settingsPath },
	};
}

export async function clearClaudeUsage(profile: AccountProfile): Promise<void> {
	if (profile.directory) {
		// Running sessions keep their old destination after this account signs in again.
		writeClaudeSnapshot(join(profile.directory, generationName), { id: randomUUID() });
	}
}

export async function readClaudeUsage(profile: AccountProfile): Promise<AccountUsage> {
	const directory = profile.directory;
	if (!directory) {
		return { status: 'unavailable', message: '在 Claude Code 執行 /usage，或新增具名帳號在這裡查看用量。' };
	}
	try {
		const generation = await usageGeneration(directory);
		const stored = JSON.parse(await readFile(generationFile(directory, snapshotName, generation), 'utf8')) as Partial<ClaudeUsageSnapshot> | null;
		const windows = Array.isArray(stored?.windows) ? stored.windows.filter(window =>
			window && typeof window.label === 'string' && typeof window.usedPercent === 'number'
			&& Number.isFinite(window.usedPercent) && window.usedPercent >= 0
			&& (window.resetAt === undefined || (Number.isFinite(window.resetAt) && window.resetAt > 0)),
		) : [];
		if (windows.length > 0 && typeof stored?.updatedAt === 'number' && Number.isFinite(stored.updatedAt)
			&& generation === await usageGeneration(directory)) {
			return { status: 'ready', windows, updatedAt: stored.updatedAt, source: 'session' };
		}
	} catch {
		// A newly created profile won't have recorded a Claude session yet.
	}
	if (await hasCustomStatusLine(join(directory, 'settings.json'))) {
		return { status: 'unavailable', message: '這個帳號已有自訂狀態列。請在 Claude Code 執行 /usage。' };
	}
	return { status: 'unavailable', message: '從 Switcher 開啟這個帳號，收到第一則 Claude 回覆後就會顯示用量。' };
}
