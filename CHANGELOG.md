# Changelog

## 0.4.0

- Redesign the account sidebar: remaining-quota gauges on every row, an accent rail and badge for the account in use, and a clear Switch or Open button.
- Expanded rows show only reset times, the last update, and real buttons, with delete kept quiet until pointed at. Escape collapses a row.
- Experimental macOS support for Claude Code switching: swap the login in the login Keychain with the system `security` tool, using the same item names as Claude Code.
- Check that each Keychain write landed, roll back Keychain items with the rest of a switch, and refuse logins stored in Claude Code's Keychain overflow item.
- Identify the active Claude account from config files, so refreshing the sidebar never asks for Keychain access.

## 0.3.1

- After a Claude Code switch, explain that the official panel refreshes on its own and remove the reload-window button.

## 0.3.0

- Switch the machine-wide Claude Code login on Windows and Linux, so the official Claude Code panel in VS Code and every terminal use the selected account without restarting.
- Swap only the OAuth credential and the `oauthAccount` entry and keep MCP sign-ins, plugin secrets, projects, and settings, following the approach of realiti4/claude-swap.
- Take Claude Code's credential and config locks during a switch, and roll back every file if any write fails.
- Save the outgoing login back to its profile. A login that no profile owns is saved to a new profile instead of being lost.
- Keep a single copy of each single-use refresh token: the active profile hands its token to the live login and gets it back on the next switch.

## 0.2.7

- Keep the Claude Code section and sign-in available when no accounts have been detected.
- Detect signed-in Claude accounts whose CLI does not report an email or plan.
- Verify the selected Claude Code profile with the CLI before opening a terminal or marking it active.
- Use the official Claude Code extension’s bundled CLI when available and report actionable sign-in or launch errors.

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
