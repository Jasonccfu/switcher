import { ChildProcess, execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AccountProfile, terminalLaunch } from './profiles';

export function startCodexAppServer(profile: AccountProfile, defaultHome?: string | null) {
	const windows = process.platform === 'win32';
	const env = { ...process.env };
	const overrides = terminalLaunch(profile, 'open').env ?? {};
	if (!profile.directory && defaultHome !== undefined) {
		overrides.CODEX_HOME = defaultHome;
	}
	for (const [key, value] of Object.entries(overrides)) {
		for (const inheritedKey of Object.keys(env)) {
			if ((windows ? inheritedKey.toUpperCase() : inheritedKey) === key) {
				delete env[inheritedKey];
			}
		}
		if (value !== null) {
			env[key] = value;
		}
	}
	// Literal shell arguments support Windows npm shims without interpolating a profile path.
	const executable = windows ? process.env.ComSpec || 'cmd.exe' : 'codex';
	const args = windows ? ['/d', '/c', 'codex', 'app-server'] : ['app-server'];
	return spawn(executable, args, { cwd: homedir(), env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
}

export function stopCodexProcess(child: ChildProcess): void {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
		return;
	}
	if (process.platform === 'win32') {
		// The npm shim can leave a child process behind when only cmd.exe stops.
		const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
		execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, error => {
			if (error && child.exitCode === null && child.signalCode === null) {
				child.kill();
			}
		});
	} else {
		child.kill();
	}
}
