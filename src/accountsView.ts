import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { readClaudeAccount, verifyClaudeAccount, type ClaudeAccount } from './claudePlan';
import { readClaudeUsage } from './claudeUsage';
import { fileCredentialStore } from './claudeCredentialStore';
import { activeClaudeSlot, claudeHome, switchClaudeAccount, type OAuthAccount } from './claudeSwitch';
import { macKeychainStore } from './macKeychain';
import { readCodexAccount } from './codexAccount';
import { CodexAppServerShutdownError, signInCodexDevice, type CodexDeviceCode } from './codexDeviceLogin';
import { readCodexHome, writeCodexHome, type WindowsCodexHomes } from './codexHome';
import { isSwitcherCodexHome, originalCodexHome, sameCodexHome, setVerifiedCodexHome } from './codexSelection';
import { readCodexUsage } from './codexUsage';
import { AccountProfile, createProfile, deleteProfile, listProfiles, ProviderId, providerIds, providerLabels } from './profiles';
import { prepareVsCodeRestart } from './restartVsCode';
import { AccountUsage } from './usage';

const refreshInterval = 15_000;
// macOS keeps Claude Code logins in the Keychain; Windows and Linux use .credentials.json.
const claudeCredentials = process.platform === 'darwin' ? macKeychainStore() : fileCredentialStore;
const accountStatusCacheAge = 90_000;
const lastAccountKey = 'lastAccount';
const codexOriginalHomeKey = 'codexOriginalUserHome';
const restartCodex = '請完整關閉所有 VS Code 視窗及原本的終端機，再從開始功能表重新開啟。';
const officialExtensions: Record<ProviderId, string> = {
	codex: 'openai.chatgpt',
	claude: 'anthropic.claude-code',
};

function defaultProfile(provider: ProviderId): AccountProfile {
	return { provider, name: providerLabels[provider] };
}

function accountId(profile: AccountProfile): string {
	return profile.directory ? `${profile.provider}:account:${profile.name}` : `${profile.provider}:default`;
}

function codexExecutable(): string | undefined {
	if (process.platform !== 'win32') {
		return;
	}
	const config = vscode.workspace.getConfiguration('chatgpt');
	const custom = vscode.workspace.isTrusted ? config.get<string>('cliExecutable') : config.inspect<string>('cliExecutable')?.globalValue;
	if (typeof custom === 'string' && custom.trim()) {
		return custom.trim();
	}
	const extension = vscode.extensions.getExtension(officialExtensions.codex);
	const platform = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
	return extension && vscode.Uri.joinPath(extension.extensionUri, 'bin', `windows-${platform}`, 'codex.exe').fsPath;
}

function codexRunsInWsl(): boolean {
	return Boolean(vscode.extensions.getExtension(officialExtensions.codex) &&
		vscode.workspace.getConfiguration('chatgpt').get<boolean>('runCodexInWindowsSubsystemForLinux'));
}

export async function claudeExecutable(): Promise<string | undefined> {
	const extension = vscode.extensions.getExtension(officialExtensions.claude);
	if (extension?.extensionUri.scheme !== 'file') {
		return;
	}
	const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
	const executable = vscode.Uri.joinPath(extension.extensionUri, 'resources', 'native-binary', name).fsPath;
	if ((await stat(executable).catch(() => undefined))?.isFile()) {
		return executable;
	}
}

export function claudeDefaultDirectory(): string | undefined {
	if (!vscode.extensions.getExtension(officialExtensions.claude)) {
		return;
	}
	const config = vscode.workspace.getConfiguration('claudeCode');
	type EnvironmentEntries = { name: string; value: string }[];
	const entries = vscode.workspace.isTrusted === false
		? config.inspect<EnvironmentEntries>('environmentVariables')?.globalValue
		: config.get<EnvironmentEntries>('environmentVariables');
	if (Array.isArray(entries)) {
		const directory = entries.find(entry => entry?.name === 'CLAUDE_CONFIG_DIR')?.value;
		if (typeof directory === 'string' && isAbsolute(directory)) {
			return directory;
		}
	}
}

function installedLogos() {
	return providerIds.flatMap(provider => {
		const extension = vscode.extensions.getExtension(officialExtensions[provider]);
		const icon = extension?.packageJSON.icon;
		if (!extension || typeof icon !== 'string' || !/\.(png|svg|webp)$/i.test(icon)) {
			return [];
		}
		const parts = icon.replace(/^\.\//, '').split('/');
		if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
			return [];
		}
		return [{
			provider,
			icon: vscode.Uri.joinPath(extension.extensionUri, ...parts),
			root: vscode.Uri.joinPath(extension.extensionUri, ...parts.slice(0, -1)),
		}];
	});
}

interface ViewActions {
	addAccount(): Promise<void>;
	launch(profile: AccountProfile, action: 'open' | 'login'): Promise<void>;
	deleteAccount(profile: AccountProfile): Promise<void>;
	renameAccount(profile: AccountProfile): Promise<void>;
}

interface CachedUsage {
	usage: AccountUsage;
	fetchedAt: number;
}

export function registerAccountsView(context: vscode.ExtensionContext, actions: ViewActions) {
	const media = vscode.Uri.joinPath(context.extensionUri, 'media');
	const storagePath = context.globalStorageUri.fsPath;
	const systemCodex = process.platform === 'win32' && !vscode.env.remoteName;
	const cache = new Map<string, CachedUsage>();
	const claudeAccounts = new Map<string, { account: ClaudeAccount; fetchedAt: number }>();
	const revisions = new Map<string, number>();
	const closingPairings = new Set<string>();
	// Terminal entries are ordered from least to most recently selected.
	const terminalAccounts = new Map<vscode.Terminal, { provider: ProviderId; id: string }>();
	const loginTerminals = new Map<vscode.Terminal, string>();
	const legacyLastAccount = context.workspaceState.get<string>(lastAccountKey);
	const lastAccounts = new Map<ProviderId, string>();
	for (const provider of providerIds) {
		const saved = context.workspaceState.get<string>(`${lastAccountKey}:${provider}`);
		if (saved !== undefined) {
			lastAccounts.set(provider, saved);
		}
	}
	let view: vscode.WebviewView | undefined;
	let logos: Partial<Record<ProviderId, string>> = {};
	let profiles = new Map<string, AccountProfile>();
	let refreshInProgress: Promise<void> | undefined;
	let windowsHomes: WindowsCodexHomes | undefined;
	let homeRead = 0;
	let cancelPendingRestart: (() => void) | undefined;
	let deleting: string | undefined;
	let switching: string | undefined;
	// The named Claude profile whose login is the machine-wide Claude Code login.
	let claudeLive: string | undefined;
	let pairing: { id: string; profileName: string; abort: AbortController; code?: CodexDeviceCode; task: Promise<void> } | undefined;

	const timer = setInterval(() => {
		if (view?.visible) {
			void refreshUsage(false);
		}
	}, refreshInterval);

	context.subscriptions.push(
		{ dispose: () => {
			clearInterval(timer);
			pairing?.abort.abort();
		} },
		vscode.window.onDidChangeActiveTerminal(updateActiveAccount),
		vscode.window.onDidCloseTerminal(terminal => {
			const signingIn = loginTerminals.get(terminal);
			loginTerminals.delete(terminal);
			const profile = signingIn ? profiles.get(signingIn) : undefined;
			if (profile?.provider === 'claude') {
				invalidate(profile);
				void refreshUsage(false);
			}
			if (terminalAccounts.delete(terminal)) {
				render();
			}
		}),
		vscode.window.registerWebviewViewProvider('switcher.accounts', {
			resolveWebviewView(nextView) {
				view = nextView;
				const webview = nextView.webview;
				const icons = installedLogos();
				webview.options = { enableScripts: true, localResourceRoots: [media, ...icons.map(icon => icon.root)] };
				logos = Object.fromEntries(icons.map(icon => [icon.provider, webview.asWebviewUri(icon.icon).toString()]));
				const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'accounts.css'));
				const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'accounts.js'));
				const nonce = randomBytes(16).toString('hex');
				webview.html = `<!doctype html>
<html lang="zh-Hant">
<head>
	<meta charset="utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource}; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
	<link rel="stylesheet" href="${css}">
	<title>Switcher Accounts</title>
</head>
<body><main id="accounts" aria-label="帳號用量"></main><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
				const messages = webview.onDidReceiveMessage(message => {
					void handleMessage(message).catch(() => {
						void vscode.window.showErrorMessage('Switcher could not load account data.');
					});
				});
				const visibility = nextView.onDidChangeVisibility(() => {
					if (nextView.visible) {
						void reloadProfiles().catch(() => {
							void vscode.window.showErrorMessage('Switcher could not load account profiles.');
						});
					}
				});
				nextView.onDidDispose(() => {
					messages.dispose();
					visibility.dispose();
					if (view === nextView) {
						view = undefined;
					}
				});
			},
		}),
	);

	return {
		systemCodex,
		reloadProfiles,
		accountChoices,
		defaultClaudeProfile: () => defaultProfile('claude'),
		profileName,
		invalidate,
		startPairing,
		switchCodex,
		switchClaude,
		verifyClaude,
		remove,
		rename,
		trackSignIn(profile: AccountProfile, terminal: vscode.Terminal): void {
			loginTerminals.set(terminal, accountId(profile));
		},
		async select(profile: AccountProfile, terminal: vscode.Terminal): Promise<void> {
			const id = accountId(profile);
			lastAccounts.set(profile.provider, id);
			terminalAccounts.delete(terminal);
			terminalAccounts.set(terminal, { provider: profile.provider, id });
			render();
			await context.workspaceState.update(`${lastAccountKey}:${profile.provider}`, id);
		},
	};

	function invalidate(profile: AccountProfile): void {
		const id = accountId(profile);
		revisions.set(id, (revisions.get(id) ?? 0) + 1);
		cache.delete(id);
		claudeAccounts.delete(id);
		render();
	}

	function defaultCodexHome(): string | null | undefined {
		if (windowsHomes) {
			return originalCodexHome(storagePath, windowsHomes, context.globalState.get(codexOriginalHomeKey));
		}
	}

	async function syncCodexHome(): Promise<WindowsCodexHomes> {
		const revision = ++homeRead;
		const homes = await readCodexHome();
		if (revision === homeRead) {
			const previousDefault = defaultCodexHome();
			windowsHomes = homes;
			if (!sameCodexHome(previousDefault === undefined ? process.env.CODEX_HOME : previousDefault, defaultCodexHome())) {
				invalidate(defaultProfile('codex'));
			}
		}
		return homes;
	}

	async function switchCodex(profile: AccountProfile): Promise<void> {
		if (codexRunsInWsl()) {
			throw new Error('官方 Codex 目前設定為在 WSL 執行。請在 VS Code 設定關閉「Run Codex in Windows Subsystem for Linux」，再切換 Windows 的 Codex 帳號。');
		}
		if (pairing?.id === accountId(profile)) {
			throw new Error('請先完成這個帳號的裝置配對，再切換。');
		}
		switching = accountId(profile);
		render();
		try {
			cancelPendingRestart?.();
			cancelPendingRestart = undefined;
			const homes = await syncCodexHome();
			const saved = context.globalState.get<{ user: string | null }>(codexOriginalHomeKey);
			const managed = isSwitcherCodexHome(storagePath, homes.user);
			const target = profile.directory ?? (managed ? saved?.user ?? null : homes.user);
			const executable = codexExecutable();
			if (profile.directory && !(await stat(profile.directory).catch(() => undefined))?.isDirectory()) {
				throw new Error('找不到這個 Codex profile。請重新整理帳號列表。');
			}
			const account = await readCodexAccount(profile, target ?? homes.machine, { executable });
			if (account?.type !== 'chatgpt') {
				throw new Error('這個 profile 尚未連結 ChatGPT 帳號。請完成裝置配對後再切換。');
			}
			const accountName = account.name ?? profileName(profile) ?? profile.name;
			if (!managed && !sameCodexHome(homes.user ?? homes.machine, target ?? homes.machine)) {
				await context.globalState.update(codexOriginalHomeKey, { user: homes.user });
			}
			const verifyAccount = async (home: string | null) => {
				const loaded = await readCodexAccount(defaultProfile('codex'), home, { executable, inheritedEnvironment: true });
				const matches = account.userId && loaded?.userId
					? loaded.userId === account.userId
					: account.name && loaded?.name?.toLowerCase() === account.name.toLowerCase();
				if (loaded?.type !== 'chatgpt' || !matches) {
					throw new Error('Codex 沒有載入選定的帳號。請檢查 CODEX_ACCESS_TOKEN、CODEX_API_KEY 或 OPENAI_API_KEY 是否覆蓋登入。');
				}
			};
			const effectiveHome = await setVerifiedCodexHome(homes, target, readCodexHome, writeCodexHome, verifyAccount);
			await confirmCodexHome(effectiveHome);
			switching = undefined;
			render();
			void refreshUsage(false);
			const restart = await vscode.window.showInformationMessage(`已確認 Windows 的 Codex 預設帳號為 ${accountName}。現在重新啟動 VS Code？`, {
				modal: true,
				detail: 'VS Code 重開後會載入這個帳號。其他已開啟的 Codex 程式需各自重開。',
			}, '重開 VS Code');
			if (restart) {
				if (codexRunsInWsl() || codexExecutable() !== executable) {
					throw new Error('官方 Codex 的執行設定已變更。請重新選擇帳號。');
				}
				await verifyAccount(effectiveHome);
				await confirmCodexHome(effectiveHome);
				cancelPendingRestart = await prepareVsCodeRestart(vsCodeUserDataPath(), effectiveHome);
				try {
					await vscode.commands.executeCommand('workbench.action.quit');
				} catch (error) {
					cancelPendingRestart();
					cancelPendingRestart = undefined;
					throw error;
				}
			}
		} finally {
			if (switching) {
				switching = undefined;
				await syncCodexHome().catch(() => {});
				render();
			}
		}
	}

	async function confirmCodexHome(effectiveHome: string | null): Promise<void> {
		const current = await syncCodexHome();
		if (!sameCodexHome(current.user ?? current.machine, effectiveHome)) {
			render();
			throw new Error('Windows 的 Codex 設定已變更。請重新選擇帳號。');
		}
	}

	async function verifyClaude(profile: AccountProfile, cwd: string, executable?: string, defaultDirectory?: string): Promise<void> {
		const id = accountId(profile);
		switching = id;
		render();
		try {
			const account = await verifyClaudeAccount(profile, cwd, executable, defaultDirectory);
			revisions.set(id, (revisions.get(id) ?? 0) + 1);
			claudeAccounts.set(id, { account, fetchedAt: Date.now() });
			const cached = cache.get(id);
			if (cached) {
				cached.usage = { ...cached.usage, ...account };
			}
		} catch (error) {
			invalidate(profile);
			throw error;
		} finally {
			switching = undefined;
			render();
		}
	}

	function namedClaudeProfiles(): (AccountProfile & { directory: string })[] {
		return Array.from(profiles.values()).filter((profile): profile is AccountProfile & { directory: string } =>
			profile.provider === 'claude' && profile.directory !== undefined);
	}

	async function syncClaudeLive(): Promise<void> {
		const named = namedClaudeProfiles();
		const directory = await activeClaudeSlot(claudeHome(claudeDefaultDirectory()), named.map(profile => profile.directory), claudeCredentials);
		const live = named.find(profile => profile.directory === directory);
		claudeLive = live ? accountId(live) : undefined;
	}

	async function adoptClaudeSlot(owner: OAuthAccount | undefined): Promise<string> {
		const email = typeof owner?.emailAddress === 'string' ? owner.emailAddress : undefined;
		const base = (email?.split('@')[0] ?? '').normalize()
			.replace(/[^\p{L}\p{N} _-]/gu, '-').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 30) || 'Claude';
		for (let attempt = 1; attempt <= 50; attempt++) {
			const name = attempt === 1 ? base : `${base}-${attempt}`;
			try {
				const created = await createProfile(storagePath, 'claude', name);
				if (email) {
					await context.globalState.update(`profileName:${accountId(created)}`, email);
				}
				return created.directory ?? '';
			} catch (error) {
				if (!(error instanceof Error && error.message.includes('already exists'))) {
					throw error;
				}
			}
		}
		throw new Error('無法為目前的 Claude Code 登入建立備份 profile。');
	}

	/** Makes the profile's login the Claude Code login for the whole machine, the VS Code panel included. */
	async function switchClaude(profile: AccountProfile): Promise<string | undefined> {
		if (!profile.directory) {
			return;
		}
		const live = claudeHome(claudeDefaultDirectory());
		const same = (left: string, right: string) => process.platform === 'win32'
			? resolve(left).toLowerCase() === resolve(right).toLowerCase() : resolve(left) === resolve(right);
		if (namedClaudeProfiles().some(named => same(named.directory, live.configHome))) {
			throw new Error('VS Code 設定的 claudeCode.environmentVariables 把 CLAUDE_CONFIG_DIR 指向 Switcher 的 profile。請移除這個設定後再切換。');
		}
		const id = accountId(profile);
		switching = id;
		render();
		try {
			const result = await switchClaudeAccount({
				live,
				target: profile.directory,
				slots: namedClaudeProfiles().map(named => named.directory),
				adoptSlot: adoptClaudeSlot,
				store: claudeCredentials,
			});
			claudeLive = id;
			lastAccounts.set('claude', id);
			await context.workspaceState.update(`${lastAccountKey}:claude`, id);
			for (const named of profiles.values()) {
				if (named.provider === 'claude') {
					invalidate(named);
				}
			}
			return result.email;
		} finally {
			switching = undefined;
			await reloadProfiles().catch(() => render());
		}
	}

	function profileName(profile: AccountProfile): string | undefined {
		const id = accountId(profile);
		const alias = context.globalState.get<string>(`profileName:${id}`);
		const usage = cache.get(id)?.usage;
		if (alias || profile.directory) {
			return alias ?? profile.name;
		}
		const authenticated = claudeAccounts.get(id)?.account.loggedIn ? 'Claude Code 帳號' : undefined;
		return usage?.accountName ?? (usage?.plan === 'API Key' ? 'API Key' : authenticated);
	}

	function accountChoices(): { profile: AccountProfile; name: string }[] {
		return Array.from(profiles.values()).flatMap(profile => {
			if (profile.provider === 'claude' && !profile.directory && claudeLive) {
				return [];
			}
			const name = profileName(profile);
			return name ? [{ profile, name }] : [];
		});
	}

	async function rename(profile: AccountProfile): Promise<void> {
		const name = await vscode.window.showInputBox({
			title: '重新命名 Profile',
			value: profileName(profile),
			validateInput: value => !value.trim() || value.trim().length > 60 || /\p{Cc}/u.test(value.trim())
				? '請輸入 1 到 60 個字元的名稱。' : undefined,
		});
		if (name !== undefined) {
			await context.globalState.update(`profileName:${accountId(profile)}`, name.trim().normalize());
			render();
		}
	}

	function vsCodeUserDataPath(): string | undefined {
		// VS Code stores extension data under User/globalStorage or User/profiles/<id>/globalStorage.
		const profile = dirname(dirname(storagePath));
		const profilesFolder = dirname(profile);
		const user = basename(profilesFolder).toLowerCase() === 'profiles' ? dirname(profilesFolder) : profile;
		return basename(user).toLowerCase() === 'user' ? dirname(user) : undefined;
	}

	async function startPairing(profile: AccountProfile): Promise<void> {
		const id = accountId(profile);
		if (closingPairings.has(id)) {
			throw new Error('Codex 的配對程序仍在關閉。請稍後再試。');
		}
		if (pairing) {
			void vscode.window.showInformationMessage('目前有一個 Codex 裝置配對正在進行。');
			void vscode.commands.executeCommand('switcher.accounts.focus');
			return;
		}
		if (systemCodex && !profile.directory) {
			await syncCodexHome();
		}
		const abort = new AbortController();
		const task = signInCodexDevice(profile, code => {
			if (pairing?.abort === abort) {
				pairing.code = code;
				render();
			}
		}, abort.signal, defaultCodexHome(), codexExecutable());
		pairing = { id, profileName: profileName(profile) ?? profile.name, abort, task };
		render();
		void vscode.commands.executeCommand('switcher.accounts.focus');
		void task.then(() => {
			void vscode.window.showInformationMessage('Codex 裝置配對完成。');
		}).catch((error: Error) => {
			if (error instanceof CodexAppServerShutdownError) {
				closingPairings.add(id);
				void error.closed.then(() => closingPairings.delete(id));
			}
			if (!abort.signal.aborted || error instanceof CodexAppServerShutdownError) {
				void vscode.window.showErrorMessage(error.message);
			}
		}).finally(() => {
			if (pairing?.abort === abort) {
				pairing = undefined;
			}
			invalidate(profile);
			void refreshUsage(false);
		});
	}

	async function remove(profile: AccountProfile): Promise<void> {
		if (!profile.directory) {
			return;
		}
		if (systemCodex && profile.provider === 'codex') {
			const homes = await syncCodexHome();
			if (sameCodexHome(profile.directory, homes.user ?? homes.machine) || sameCodexHome(profile.directory, process.env.CODEX_HOME)) {
				void vscode.window.showWarningMessage(`請先切換到另一個 Codex profile。${restartCodex}`);
				render();
				return;
			}
		}
		const id = accountId(profile);
		if (closingPairings.has(id)) {
			throw new Error('Codex 的配對程序仍在關閉。請稍後再試。');
		}
		const terminals = vscode.window.terminals.filter(terminal => terminal.exitStatus === undefined &&
			(terminalAccounts.get(terminal)?.id === id || loginTerminals.get(terminal) === id));
		const confirmed = await vscode.window.showWarningMessage(`刪除「${profileName(profile) ?? profile.name}」？`, {
			modal: true,
			detail: `這會移除 ${providerLabels[profile.provider]} profile 及其本機資料。${terminals.length ? `此視窗中該 profile 的 ${terminals.length} 個終端機會關閉。` : ''}`,
		}, '刪除 Profile');
		if (!confirmed) {
			return;
		}
		deleting = id;
		render();
		try {
			if (pairing?.id === id) {
				pairing.abort.abort();
				await pairing.task.catch(error => {
					if (error instanceof CodexAppServerShutdownError) {
						throw error;
					}
				});
			}
			await Promise.all([refreshInProgress, ...terminals.map(closeTerminal)]);
			if (systemCodex && profile.provider === 'codex') {
				const homes = await syncCodexHome();
				if (sameCodexHome(profile.directory, homes.user ?? homes.machine)) {
					throw new Error('這個 profile 現在是 Windows 的 Codex 預設帳號。請先切換到另一個 profile。');
				}
			}
			await deleteProfile(storagePath, profile, async directory => {
				try {
					await vscode.workspace.fs.delete(vscode.Uri.file(directory), { recursive: true, useTrash: true });
				} catch (error) {
					if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
						throw error;
					}
				}
			});
			profiles.delete(id);
			invalidate(profile);
			await context.globalState.update(`profileName:${id}`, undefined);
			if (lastAccounts.get(profile.provider) === id) {
				lastAccounts.delete(profile.provider);
				await context.workspaceState.update(`${lastAccountKey}:${profile.provider}`, undefined);
			}
		} finally {
			deleting = undefined;
			render();
		}
	}

	async function closeTerminal(terminal: vscode.Terminal): Promise<void> {
		if (terminal.exitStatus !== undefined || !vscode.window.terminals.includes(terminal)) {
			return;
		}
		await new Promise<void>((resolve, reject) => {
			const listener = vscode.window.onDidCloseTerminal(closed => {
				if (closed === terminal) {
					clearTimeout(timeout);
					listener.dispose();
					resolve();
				}
			});
			const timeout = setTimeout(() => {
				listener.dispose();
				reject(new Error('終端機尚未關閉，請關閉它後再刪除 profile。'));
			}, 5000);
			terminal.dispose();
		});
	}

	function updateActiveAccount(terminal: vscode.Terminal | undefined): void {
		if (!terminal) {
			return;
		}
		const account = terminalAccounts.get(terminal);
		if (!account) {
			return;
		}
		terminalAccounts.delete(terminal);
		terminalAccounts.set(terminal, account);
		render();
	}

	async function handleMessage(message: { action?: unknown; id?: unknown } | null): Promise<void> {
		switch (message?.action) {
			case 'ready':
				await reloadProfiles();
				break;
			case 'refresh':
				if (systemCodex) {
					await syncCodexHome();
				}
				await syncClaudeLive().catch(() => {});
				await refreshUsage(true);
				break;
			case 'add':
				await actions.addAccount();
				break;
			case 'copyCode':
				if (pairing?.code) {
					await vscode.env.clipboard.writeText(pairing.code.userCode);
				}
				break;
			case 'verifyDevice':
				if (pairing?.code) {
					await vscode.env.openExternal(vscode.Uri.parse(pairing.code.verificationUrl));
				}
				break;
			case 'cancelPairing':
				pairing?.abort.abort();
				render();
				break;
			case 'delete':
			case 'rename':
			case 'open':
			case 'login': {
				const profile = typeof message.id === 'string' ? profiles.get(message.id) : undefined;
				if (profile) {
					if (message.action === 'delete') {
						await actions.deleteAccount(profile);
					} else if (message.action === 'rename') {
						await actions.renameAccount(profile);
					} else {
						await actions.launch(profile, message.action);
					}
				}
				break;
			}
		}
	}

	async function reloadProfiles(): Promise<void> {
		const groups = await Promise.all(providerIds.map(provider => listProfiles(storagePath, provider)));
		const all = [...providerIds.map(defaultProfile), ...groups.flat()];
		profiles = new Map(all.map(profile => [accountId(profile), profile]));
		for (const [id, profile] of profiles) {
			if (!lastAccounts.has(profile.provider)
				&& (legacyLastAccount === id || legacyLastAccount === `${providerLabels[profile.provider]} · ${profile.directory ? profile.name : 'Existing login'}`)) {
				lastAccounts.set(profile.provider, id);
			}
		}
		if (systemCodex) {
			await syncCodexHome().catch(() => {});
		}
		await syncClaudeLive().catch(() => {});
		render();
		void refreshUsage(false);
	}

	function render(): void {
		if (!view) {
			return;
		}
		const activeAccounts = new Map<ProviderId, string>();
		for (const account of terminalAccounts.values()) {
			activeAccounts.set(account.provider, account.id);
		}
		const configured = windowsHomes?.user ?? windowsHomes?.machine;
		const running = process.env.CODEX_HOME;
		const configuredAccount = systemCodex && windowsHomes ? codexAccountAt(configured, defaultCodexHome()) : undefined;
		const currentAccount = systemCodex && windowsHomes ? codexAccountAt(running, defaultCodexHome()) : undefined;
		void view.webview.postMessage({
			type: 'render',
			logos,
			systemCodex,
			pairing: pairing && !pairing.abort.signal.aborted ? { profileName: pairing.profileName, ...pairing.code } : undefined,
			refreshing: refreshInProgress !== undefined,
			accounts: accountChoices().map(({ name, profile }) => {
				const id = accountId(profile);
				const usage = cache.get(id)?.usage;
				const activeAccount = activeAccounts.get(profile.provider);
				const managed = systemCodex && profile.provider === 'codex';
				const liveClaude = profile.provider === 'claude' && claudeLive !== undefined;
				return {
					id,
					name,
					accountName: usage?.accountName,
					provider: profile.provider,
					isDefault: profile.directory === undefined,
					selected: managed ? configuredAccount === id
						: liveClaude ? claudeLive === id : (activeAccount ?? lastAccounts.get(profile.provider)) === id,
					current: managed ? currentAccount === id : liveClaude ? claudeLive === id : activeAccount === id,
					pendingRestart: managed && configuredAccount === id && !sameCodexHome(configured, running),
					deleting: deleting === id,
					switching: switching === id,
					plan: usage?.plan,
					usage: usage ?? { status: 'loading' },
				};
			}),
		});
	}

	function codexAccountAt(home: string | null | undefined, existingHome: string | null | undefined): string | undefined {
		for (const [id, profile] of profiles) {
			if (profile.provider === 'codex' && sameCodexHome(profile.directory ?? existingHome, home)) {
				return id;
			}
		}
	}

	async function refreshUsage(force: boolean): Promise<void> {
		if (deleting) {
			return;
		}
		if (refreshInProgress) {
			return refreshInProgress;
		}
		const now = Date.now();
		const pending = Array.from(profiles).filter(([id, profile]) =>
			force || (now - (cache.get(id)?.fetchedAt ?? 0)) >= (profile.provider === 'codex' ? accountStatusCacheAge : refreshInterval),
		);
		if (!pending.length) {
			return;
		}
		refreshInProgress = fetchUsage(pending, force);
		render();
		try {
			await refreshInProgress;
		} finally {
			refreshInProgress = undefined;
			render();
		}
	}

	async function fetchUsage(pending: [string, AccountProfile][], force: boolean): Promise<void> {
		for (let index = 0; index < pending.length; index += 3) {
			await Promise.all(pending.slice(index, index + 3).map(async ([id, profile]) => {
				const revision = revisions.get(id);
				const read = profile.provider === 'codex' ? readCodexUsage(profile, defaultCodexHome(), codexExecutable()) : readClaudeUsage(profile);
				const [usage, account] = await Promise.all([
					read.catch((): AccountUsage => ({
						status: 'unavailable',
						message: '目前無法讀取這個帳號的用量。',
					})),
					profile.provider === 'claude' ? claudeAccount(id, profile, force, revision) : undefined,
				]);
				if (revision === revisions.get(id)) {
					cache.set(id, { usage: account ? { ...usage, ...account } : usage, fetchedAt: Date.now() });
					if (profile.provider === 'claude' && !profile.directory) {
						render();
					}
				}
			}));
			render();
		}
	}

	async function claudeAccount(id: string, profile: AccountProfile, force: boolean, revision?: number): Promise<ClaudeAccount> {
		const cached = claudeAccounts.get(id);
		if (!force && cached?.account.loggedIn && Date.now() - cached.fetchedAt < accountStatusCacheAge) {
			return cached.account;
		}
		// The live profile handed its refresh token to the machine-wide login, so ask that login instead.
		const live = id === claudeLive || !profile.directory;
		const account = await readClaudeAccount(live ? defaultProfile('claude') : profile, undefined, await claudeExecutable(),
			live ? claudeDefaultDirectory() : undefined);
		if (revision === revisions.get(id)) {
			claudeAccounts.set(id, { account, fetchedAt: Date.now() });
		}
		return account;
	}
}
