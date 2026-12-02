import { spawn } from 'node:child_process';
import { win32 } from 'node:path';

const restartUnavailable = '無法自動重新啟動 VS Code。請完整關閉 VS Code，再從 Windows 開始功能表開啟。';

// Windows PowerShell cannot run a script when started with DETACHED_PROCESS.
// VS Code's launcher already supports using its executable in Node mode.
const runWatcher = `
    const { spawn } = require('node:child_process');
    const { dirname } = require('node:path');
    const [powerShell, script, userDataPath] = process.argv.slice(1);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const helper = spawn(powerShell, ['-NoProfile', '-NonInteractive', '-Command', script], {
        env,
        windowsHide: true,
        stdio: ['ignore', 'inherit', 'inherit'],
    });
    let canceled = false;
    process.stdin.once('data', () => {
        canceled = true;
        helper.kill();
        process.stdin.destroy();
    });
    helper.once('error', () => {
        process.stdin.destroy();
        process.exitCode = 1;
    });
    helper.once('exit', code => {
        process.stdin.destroy();
        if (canceled || code !== 0) {
            process.exitCode = code ?? 1;
            return;
        }
        delete env.SWITCHER_RESTART_PID;
        delete env.SWITCHER_RESTART_EXE;
        const appArgs = userDataPath === undefined ? [] : ['--user-data-dir', userDataPath];
        const app = spawn(process.execPath, appArgs, {
            cwd: dirname(process.execPath),
            detached: true,
            env,
            stdio: 'ignore',
        });
        app.once('error', () => { process.exitCode = 1; });
        app.unref();
    });
`;

const watchAndRestart = `
$ErrorActionPreference = 'Stop'
$target = [Diagnostics.Process]::GetProcessById([int]$env:SWITCHER_RESTART_PID)
try {
    # Hold the process handle so a reused PID cannot trigger the restart.
    $null = $target.Handle
    $executable = $target.MainModule.FileName
    if ($target.HasExited -or $target.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId -or
        -not [string]::Equals($executable, $env:SWITCHER_RESTART_EXE, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Unexpected VS Code process.'
    }

    [Console]::Out.WriteLine('READY')
    [Console]::Out.Flush()
    if ($target.WaitForExit(60000)) {
        exit 0
    }
    exit 2
} finally {
    $target.Dispose()
}
`;

export async function prepareVsCodeRestart(
	userDataPath: string | undefined,
	effectiveCodexHome: string | null,
): Promise<() => void> {
	const mainPid = Number(process.env.VSCODE_PID);
	if (process.platform !== 'win32' || !Number.isInteger(mainPid) || mainPid <= 0 || mainPid > 0x7fffffff
		|| mainPid === process.pid || !win32.isAbsolute(process.execPath)
		|| (userDataPath !== undefined && (!win32.isAbsolute(userDataPath) || /["\u0000]/u.test(userDataPath)))) {
		throw new Error(restartUnavailable);
	}

	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
		!/^(?:CODEX_HOME$|SWITCHER_RESTART_|ELECTRON_|VSCODE_(?!PORTABLE$))/i.test(name)));
	if (effectiveCodexHome !== null) {
		env.CODEX_HOME = effectiveCodexHome;
	}
	env.SWITCHER_RESTART_PID = String(mainPid);
	env.SWITCHER_RESTART_EXE = process.execPath;
	const powerShell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

	try {
		const args = ['-e', runWatcher, powerShell, watchAndRestart];
		if (userDataPath !== undefined) {
			args.push(userDataPath);
		}
		const watcher = spawn(process.execPath, args, {
			env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
			detached: true,
			windowsHide: true,
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		return await new Promise<() => void>((resolve, reject) => {
			let settled = false;
			let reply = '';
			const cancel = () => {
				if (watcher.stdin.writable) {
					watcher.stdin.end('CANCEL\n');
				}
			};
			const fail = () => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					cancel();
					reject(new Error(restartUnavailable));
				}
			};
			const timeout = setTimeout(fail, 8_000);
			watcher.once('error', fail);
			watcher.once('exit', fail);
			watcher.stdin.on('error', fail);
			watcher.stdout.setEncoding('utf8').on('data', (chunk: string) => {
				reply += chunk;
				if (!settled && /^READY\r?\n/u.test(reply)) {
					settled = true;
					clearTimeout(timeout);
					watcher.stdout.destroy();
					watcher.unref();
					resolve(cancel);
				} else if (reply.length > 7) {
					fail();
				}
			});
		});
	} catch {
		throw new Error(restartUnavailable);
	}
}
