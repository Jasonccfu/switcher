import * as vscode from 'vscode';
import { AccountProfile, createProfile, listProfiles, ProviderId, terminalLaunch, validateProfileName } from './profiles';

const providerLabels: Record<ProviderId, string> = {
	codex: 'Codex',
	claude: 'Claude Code',
};
const providers: ProviderId[] = ['codex', 'claude'];
const lastAccountKey = 'lastAccount';

interface ProfileItem extends vscode.QuickPickItem {
	profile?: AccountProfile;
	addAccount?: true;
}

export function activate(context: vscode.ExtensionContext): void {
	const storagePath = context.globalStorageUri.fsPath;
	const status = vscode.window.createStatusBarItem('switcher.account', vscode.StatusBarAlignment.Left);
	status.name = 'Switcher Account';
	status.command = 'switcher.switchAccount';
	setStatus(context.workspaceState.get<string>(lastAccountKey));
	status.show();

	let pickerOpen = false;
	context.subscriptions.push(
		status,
		vscode.commands.registerCommand('switcher.switchAccount', () => run(() => chooseAccount('open'))),
		vscode.commands.registerCommand('switcher.signIn', () => run(() => chooseAccount('login'))),
		vscode.commands.registerCommand('switcher.addAccount', () => run(addAccount)),
	);

	function setStatus(accountLabel?: string): void {
		status.text = accountLabel ? `$(account) ${accountLabel}` : '$(account) Switcher';
		status.tooltip = accountLabel ? `Switcher · Last opened: ${accountLabel}` : 'Switcher · Switch account';
	}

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
		const profileGroups = await Promise.all(providers.map(async provider => {
			const profiles = await listProfiles(storagePath, provider);
			return [
				{ label: providerLabels[provider], kind: vscode.QuickPickItemKind.Separator },
				{
					label: 'Existing login',
					description: 'Uses your usual CLI settings',
					profile: { provider, name: 'Existing login' },
				},
				...profiles.map(profile => ({ label: profile.name, profile })),
			];
		}));
		const items: ProfileItem[] = [
			...profileGroups.flat(),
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
			providers.map(id => ({ label: providerLabels[id], id })),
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
			await launch(profile, 'login');
		}
	}

	async function launch(profile: AccountProfile, action: 'open' | 'login'): Promise<void> {
		const label = `${providerLabels[profile.provider]} · ${profile.name}`;
		const { command, env } = terminalLaunch(profile, action);
		const documentUri = vscode.window.activeTextEditor?.document.uri;
		const workspaceFolder = documentUri ? vscode.workspace.getWorkspaceFolder(documentUri) : undefined;
		// Run named accounts before shell startup can restore the default login environment.
		const managedShell = process.platform === 'win32' ? {
			shellPath: process.env.ComSpec ?? 'cmd.exe',
			shellArgs: `/d /k ${command}`,
		} : {
			shellPath: '/bin/sh',
			shellArgs: ['-c', `${command}; exec /bin/sh -i`],
		};
		const terminal = vscode.window.createTerminal({
			name: action === 'login' ? `${label} (sign-in)` : label,
			cwd: workspaceFolder?.uri,
			env,
			...(profile.directory ? managedShell : {}),
		});
		terminal.show();
		if (!profile.directory) {
			terminal.sendText(command);
		}
		if (action === 'open') {
			setStatus(label);
			await context.workspaceState.update(lastAccountKey, label);
		}
	}
}
