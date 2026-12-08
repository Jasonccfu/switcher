import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { claudeDefaultDirectory, claudeExecutable, registerAccountsView } from './accountsView';
import { clearClaudeUsage, prepareClaudeUsage } from './claudeUsage';
import { AccountProfile, createProfile, providerIds, providerLabels, terminalLaunch, validateProfileName } from './profiles';

interface ProfileItem extends vscode.QuickPickItem {
	profile?: AccountProfile;
	addAccount?: true;
}

export function activate(context: vscode.ExtensionContext): void {
	const storagePath = context.globalStorageUri.fsPath;
	let pickerOpen = false;
	const accountsView = registerAccountsView(context, {
		addAccount: () => run(addAccount),
		launch: (profile, action) => run(() => launch(profile, action)),
		deleteAccount: profile => run(() => accountsView.remove(profile)),
		renameAccount: profile => run(() => accountsView.rename(profile)),
	});
	context.subscriptions.push(
		vscode.commands.registerCommand('switcher.switchAccount', () => run(() => chooseAccount('open'))),
		vscode.commands.registerCommand('switcher.signIn', () => run(() => chooseAccount('login'))),
		vscode.commands.registerCommand('switcher.addAccount', () => run(addAccount)),
	);

	async function run(operation: () => Promise<void>): Promise<void> {
		if (pickerOpen) {
			return;
		}
		pickerOpen = true;
		try {
			await operation();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			void vscode.window.showErrorMessage(`Switcher: ${message}`);
		} finally {
			pickerOpen = false;
		}
	}

	async function chooseAccount(action: 'open' | 'login'): Promise<void> {
		await accountsView.reloadProfiles();
		const choices = accountsView.accountChoices();
		const items: ProfileItem[] = [
			...providerIds.flatMap(provider => {
				const profiles = choices.filter(({ profile }) => profile.provider === provider);
				if (!profiles.length && provider === 'claude' && action === 'login') {
					profiles.push({ profile: accountsView.defaultClaudeProfile(), name: '登入 Claude Code' });
				}
				return profiles.length ? [
					{ label: providerLabels[provider], kind: vscode.QuickPickItemKind.Separator },
					...profiles.map(({ name, profile }) => ({ label: name, profile })),
				] : [];
			}),
			{ label: '', kind: vscode.QuickPickItemKind.Separator },
			{ label: '$(add) Add Account…', addAccount: true },
		];
		const selection = await vscode.window.showQuickPick(items, {
			title: action === 'open' ? 'Switcher: Switch Account' : 'Switcher: Sign In to Account',
			placeHolder: 'Choose a Codex or Claude Code account',
			matchOnDescription: true,
		});
		if (selection?.profile) {
			await launch(selection.profile, action);
		} else if (selection?.addAccount) {
			await addAccount();
		}
	}

	async function addAccount(): Promise<void> {
		const provider = await vscode.window.showQuickPick(
			providerIds.map(id => ({ label: providerLabels[id], id })),
			{ title: 'Switcher: Add Account', placeHolder: 'Choose the provider' },
		);
		if (!provider) {
			return;
		}
		const name = await vscode.window.showInputBox({
			title: `Add ${provider.label} Account`,
			prompt: 'Use a label you can recognize, such as Work or Personal.',
			validateInput: validateProfileName,
		});
		if (name !== undefined) {
			const profile = await createProfile(storagePath, provider.id, name);
			await accountsView.reloadProfiles();
			await launch(profile, 'login');
		}
	}

	async function switchClaude(profile: AccountProfile): Promise<void> {
		const email = await accountsView.switchClaude(profile);
		const name = email ?? accountsView.profileName(profile) ?? profile.name;
		// The official extension watches ~/.claude.json, refreshes its panel, and restarts idle sessions on its own.
		// Not awaited: a lingering notification must not block the next account action.
		void vscode.window.showInformationMessage(
			`已將 Claude Code 切換為 ${name}。官方 Claude Code 面板會自動更新，進行中的對話會在目前回覆結束後改用這個帳號，不需要重新啟動 VS Code。`,
		);
	}

	async function launch(profile: AccountProfile, action: 'open' | 'login'): Promise<void> {
		if (profile.provider === 'codex') {
			if (action === 'login') {
				await accountsView.startPairing(profile);
				return;
			}
			if (accountsView.systemCodex) {
				await accountsView.switchCodex(profile);
				return;
			}
		}
		if (profile.provider === 'claude' && action === 'open' && profile.directory) {
			await switchClaude(profile);
			return;
		}
		const label = `${providerLabels[profile.provider]} · ${accountsView.profileName(profile) ?? profile.name}`;
		let { command, env } = terminalLaunch(profile, action);
		const documentUri = vscode.window.activeTextEditor?.document.uri;
		const workspaceFolder = (documentUri && vscode.workspace.getWorkspaceFolder(documentUri)) ?? vscode.workspace.workspaceFolders?.[0];
		const claude = profile.provider === 'claude';
		const claudeCwd = workspaceFolder?.uri.fsPath ?? homedir();
		const executable = claude ? await claudeExecutable() : undefined;
		const defaultDirectory = claude && !profile.directory ? claudeDefaultDirectory() : undefined;
		if (claude && action === 'open') {
			await accountsView.verifyClaude(profile, claudeCwd, executable, defaultDirectory);
		}
		if (defaultDirectory) {
			env = { ...env, CLAUDE_CONFIG_DIR: defaultDirectory };
		}
		if (action === 'login') {
			if (profile.provider === 'claude') {
				await clearClaudeUsage(profile).catch(() => {
					void vscode.window.showWarningMessage('Switcher could not reset the stored Claude usage.');
				});
			}
			accountsView.invalidate(profile);
		}
		if (claude && action === 'open') {
			const capture = await prepareClaudeUsage(profile, workspaceFolder?.uri.fsPath).catch(() => {
				void vscode.window.showWarningMessage('Claude Code is opening without Switcher usage capture.');
				return undefined;
			});
			if (capture) {
				command = capture.command;
				env = { ...env, ...capture.env };
			}
		}
		if (executable) {
			const cli = process.platform === 'win32' ? '"%SWITCHER_CLAUDE_EXECUTABLE%"' : '"$SWITCHER_CLAUDE_EXECUTABLE"';
			command = cli + command.slice('claude'.length);
			env = { ...env, SWITCHER_CLAUDE_EXECUTABLE: executable };
		}
		// Run named accounts before shell startup can restore the default login environment.
		const managedShell = process.platform === 'win32' ? {
			shellPath: process.env.ComSpec ?? 'cmd.exe',
			shellArgs: executable ? `/d /s /k "${command}"` : `/d /k ${command}`,
		} : {
			shellPath: '/bin/sh',
			shellArgs: ['-c', `${command}; exec /bin/sh -i`],
		};
		const useManagedShell = Boolean(profile.directory || claude);
		const terminal = vscode.window.createTerminal({
			name: action === 'login' ? `${label} (sign-in)` : label,
			cwd: workspaceFolder?.uri ?? (claude ? claudeCwd : undefined),
			env,
			...(useManagedShell ? managedShell : {}),
		});
		terminal.show();
		if (!useManagedShell) {
			terminal.sendText(command);
		}
		if (action === 'open') {
			await accountsView.select(profile, terminal);
		} else {
			accountsView.trackSignIn(profile, terminal);
		}
	}
}
