# Changelog

## 0.2.6

- Verify the selected ChatGPT identity with Codex before asking to restart VS Code on Windows.
- Restore the prior Windows Codex home when the selected account fails verification.
- Show detected default accounts by login name and allow profiles to be renamed.

## 0.2.5

- Moved account switching to a dashboard in the left Activity Bar.
- Added per-account usage, remaining percentages, and reset times for supported Codex and Claude Code quota windows.
- Display provider icons from installed official VS Code extensions.
- Display each account's reported subscription plan and quota windows.
- Highlight the account in the selected Switcher terminal and show its plan and remaining quota on hover.
- Show the sign-in identity and the profile label together in each account row.
- Use the quick-switch list layout and track the current Codex and Claude Code accounts independently.
- Switch the current Windows user's default Codex profile for the official VS Code extension and CLI.
- Offer to restart VS Code after a Codex switch so the official panel loads the new profile.
- Show Codex device pairing codes and controls in the sidebar.
- Allow named profiles to be deleted with confirmation.

## 0.1.0

- Added a status-bar account picker and separate Codex and Claude Code logins for integrated terminal sessions.

## 0.0.1

- Initial VS Code extension scaffold with a `Hello World` command.
