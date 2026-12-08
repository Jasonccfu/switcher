# Switcher

Switcher manages named Codex and Claude Code profiles from the VS Code sidebar. On Windows it switches the current user's default Codex profile, which the official Codex VS Code extension and CLI use when reopened.

## Install

1. Download the `.vsix` from the [latest GitHub Release](https://github.com/Jasonccfu/switcher/releases/latest).
2. In VS Code 1.142.0 or later, run **Extensions: Install from VSIX…** from the Command Palette and select the downloaded file.

## Switch accounts

1. Install the Codex and/or Claude Code CLI. Switcher can use the CLI bundled with the official Claude Code extension when available. Standalone CLIs should be on your `PATH`.
2. Click **Switcher** in the left Activity Bar to see the account dashboard.
3. Click **新增** to create a named profile. Follow the sidebar pairing instructions for Codex or the terminal login for Claude Code. Detected default accounts appear under their login names.
4. For Codex in local Windows, click **切換** beside a paired ChatGPT profile. Switcher checks that Codex reads the selected identity from the updated `CODEX_HOME`, then offers **重開 VS Code**. Confirm to load that account in the official Codex panel. Fully close and reopen other running Codex clients and terminal windows to apply the Windows default. [Codex environment variables](https://learn.chatgpt.com/docs/config-file/environment-variables#core-locations)
5. For Claude Code, use **↗** on a named profile to make it the Claude Code login for the whole machine. The official Claude Code panel in VS Code refreshes on its own and moves open conversations to the new account once their current reply ends; no restart is needed. Terminals use it from the next message. Switcher replaces only the OAuth credential in `~/.claude/.credentials.json` and the `oauthAccount` entry in `~/.claude.json`, under Claude Code's own lock files, so MCP sign-ins, projects, and settings stay shared. The outgoing login is saved back to its profile, or to a new profile when none owns it. Expand the row and click **登入** if the profile needs to sign in. On macOS, Claude Code keeps the login in the login Keychain (`Claude Code-credentials`), and Switcher swaps it there with the system `security` tool; macOS may ask once to allow access, and Claude Code picks up the change within about 30 seconds. macOS support is experimental. A login whose OAuth data Claude Code moved to its Keychain overflow item is not switched.
6. For Codex outside local Windows, **↗** opens the account in a new terminal. **Switcher: Switch Account** is also available from the Command Palette.

If no Claude account is detected, use **登入 Claude Code** in its sidebar section. Switcher also reads a default Claude account configured with an absolute `CLAUDE_CONFIG_DIR` in the official extension’s settings. [Claude Code VS Code settings](https://code.claude.com/docs/en/vs-code#settings-reference)

If a login expires, expand its row and click **裝置配對** for Codex or **登入** for Claude Code. You can also run **Switcher: Sign In to Account**. Switcher keeps named accounts in separate directories using `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Each CLI handles and stores its own credentials.

Claude Code stores keyless Claude Console logins outside the profile directory. For independent Claude Code profiles, use Claude subscription accounts or per-profile Console API keys. [Claude Code multiple-account authentication](https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts)

### Codex device sign-in

Switcher displays the device code in the sidebar. Click **開啟驗證頁面**, sign in to the intended ChatGPT account on the verification page, and enter the one-time code from the sidebar. Device code login must be enabled in ChatGPT security settings or allowed by your workspace admin. [Codex device sign-in](https://learn.chatgpt.com/docs/auth#preferred-device-code-authentication-beta)

### Rename or delete a profile

Expand a profile and click **重新命名** to set its sidebar label. To remove a named profile and its local data, click **刪除 Profile** and confirm. To remove the active Windows Codex profile, switch accounts and reopen VS Code first.

## Usage and reset times

Each account row shows its plan, when known, and the remaining allowance for the 5-hour and weekly windows the provider reports. Expand a row to see used percentages, reset times in your local time zone, and the last update. Use **↻** to refresh. Windows whose reset time has passed wait for a new report.

When the provider CLI reports a login email or account name, it appears directly in the row alongside your profile label.

Hover over an account marked **使用中** to see its reported plan and available quota. On local Windows, **待重開** marks the Codex profile that will take effect on restart. Claude Code and other Codex installations track their selected Switcher terminals.

- **Codex** reads ChatGPT subscription limits through the local Codex app-server. The details show a status message for signed-out accounts or sign-ins without reported subscription limits.
- **Claude Code** captures the official status-line quota data after a named profile receives a response in a Switcher terminal. The details show the most recent session snapshot. For the default login or a session with a custom status line, run `/usage` inside Claude Code.

The dashboard uses each provider's package icon from the locally installed [Codex](https://marketplace.visualstudio.com/items?itemName=openai.chatgpt) or [Claude Code](https://marketplace.visualstudio.com/items?itemName=Anthropic.claude-code) VS Code extension when available. Provider names also appear in text.

## Run locally

1. Open this repository in VS Code 1.142.0 or later with Node.js 24 installed.
2. Run `npm ci` and `npm run compile`.
3. Press `F5` to open the Extension Development Host, then run **Switcher: Switch Account** from its Command Palette.

Run `npm run lint` to check the source or `npm test` to run the VS Code test suite.

## Package a release

Update the version in `package.json` and `package-lock.json`, then update `CHANGELOG.md` and run `npm test`. Build a `.vsix` with `npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies`. Tag the tested commit with the version prefixed by `v` and attach the `.vsix` to its GitHub Release.

## License

[MIT](LICENSE)
