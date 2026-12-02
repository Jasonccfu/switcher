# Switcher

Switcher opens Codex and Claude Code in VS Code's integrated terminal. Set up separate work and personal logins, then choose an account from the status bar or the Command Palette.

## Install

1. Download the `.vsix` from the [latest GitHub Release](https://github.com/Jasonccfu/switcher/releases/latest).
2. In VS Code 1.142.0 or later, run **Extensions: Install from VSIX…** from the Command Palette and select the downloaded file.

## Switch accounts

1. Install the Codex and/or Claude Code CLI and make sure `codex` or `claude` is on your `PATH`.
2. Click **Switcher** in the status bar or run **Switcher: Switch Account** from the Command Palette.
3. Choose **Existing login** to use a provider's usual CLI account, or choose **Add Account…**, pick a provider, and name the account. Follow the CLI's browser sign-in flow and select the account you want to save.
4. Open **Switcher: Switch Account** again and select the account you want to use. Switcher opens a new terminal for that account. Previously opened sessions stay available in their own terminals.

If a login expires, run **Switcher: Sign In to Account**. Switcher keeps named accounts in separate directories under VS Code's extension storage using `CODEX_HOME` and `CLAUDE_CONFIG_DIR`. Each CLI handles and stores its own credentials. The built-in **Existing login** uses the terminal's usual environment.

The picker launches CLI sessions. The official Codex and Claude Code sidebar extensions manage their own accounts. Named accounts are intended for ChatGPT and claude.ai browser sign-in. Claude Console keyless sign-in can share credentials across directories, and organization-managed or custom backend settings can affect authentication.

## Run locally

1. Open this repository in VS Code 1.142.0 or later with Node.js 24 installed.
2. Run `npm ci` and `npm run compile`.
3. Press `F5` to open the Extension Development Host, then run **Switcher: Switch Account** from its Command Palette.

Run `npm run lint` to check the source or `npm test` to run the VS Code test suite.

## Package a release

Update the version in `package.json` and `package-lock.json`, then update `CHANGELOG.md` and run `npm test`. Build a `.vsix` with `npm exec --yes --package=@vscode/vsce@4.1.1 -- vsce package --no-dependencies`. Tag the tested commit with the version prefixed by `v` and attach the `.vsix` to its GitHub Release.

## License

[MIT](LICENSE)
