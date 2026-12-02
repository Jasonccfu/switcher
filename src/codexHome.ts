import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);

export interface WindowsCodexHomes {
	user: string | null;
	machine: string | null;
}

const readScript = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
@{
    user = [Environment]::GetEnvironmentVariable('CODEX_HOME', [EnvironmentVariableTarget]::User)
    machine = [Environment]::GetEnvironmentVariable('CODEX_HOME', [EnvironmentVariableTarget]::Machine)
} | ConvertTo-Json -Compress
`;

const writeScript = `
$ErrorActionPreference = 'Stop'
$value = $null
if ($env:SWITCHER_CODEX_HOME_SET -eq '1') {
    $value = $env:SWITCHER_CODEX_HOME_VALUE
}
[Environment]::SetEnvironmentVariable('CODEX_HOME', $value, [EnvironmentVariableTarget]::User)
`;

export async function readCodexHome(): Promise<WindowsCodexHomes> {
	try {
		const { stdout } = await runPowerShell(readScript);
		const { user, machine } = JSON.parse(stdout) as { user?: unknown; machine?: unknown };
		if ((typeof user === 'string' || user === null) && (typeof machine === 'string' || machine === null)) {
			return { user, machine };
		}
	} catch {
		// PowerShell diagnostics may include environment data.
	}
	throw new Error('無法讀取 Windows 的 CODEX_HOME 設定。');
}

export async function writeCodexHome(home: string | null): Promise<void> {
	try {
		await runPowerShell(writeScript, {
			...process.env,
			SWITCHER_CODEX_HOME_SET: home === null ? '0' : '1',
			SWITCHER_CODEX_HOME_VALUE: home ?? '',
		});
	} catch {
		throw new Error('無法更新 Windows 使用者的 CODEX_HOME 設定。');
	}
}

function runPowerShell(script: string, env: NodeJS.ProcessEnv = process.env) {
	if (process.platform !== 'win32') {
		throw new Error('Windows PowerShell is required');
	}
	const executable = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
	return runFile(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
		env,
		windowsHide: true,
		timeout: 10_000,
		maxBuffer: 64 * 1024,
	});
}
