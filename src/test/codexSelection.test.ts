import * as assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { win32 } from 'node:path';
import { isSwitcherCodexHome, originalCodexHome, sameCodexHome } from '../codexSelection';

suite('Windows Codex home selection', () => {
	const storage = 'C:\\State\\switcher';
	const managed = win32.join(storage, 'profiles', 'codex', 'account-私人 Work');
	const user = 'C:\\Custom\\codex';
	const machine = 'C:\\Shared\\codex';

	test('compares Windows paths with normalized separators, case, and default location', () => {
		assert.equal(sameCodexHome('c:/state/./switcher/profiles/codex/../codex/ACCOUNT-私人 work/', managed), true);
		assert.equal(sameCodexHome(null, win32.join(homedir(), '.codex')), true);
		assert.equal(sameCodexHome(undefined, null), true);
		assert.equal(sameCodexHome(managed, null), false);
		assert.equal(sameCodexHome(managed, `${managed}2`), false);
	});

	test('recognizes only direct named Codex profile directories', () => {
		assert.equal(isSwitcherCodexHome(storage.toUpperCase(), managed), true);
		assert.equal(isSwitcherCodexHome(storage, null), false);
		assert.equal(isSwitcherCodexHome(storage, win32.dirname(managed)), false);
		assert.equal(isSwitcherCodexHome(storage, win32.join(managed, 'account-Nested')), false);
		assert.equal(isSwitcherCodexHome(storage, managed.replace('codex', 'claude')), false);
		assert.equal(isSwitcherCodexHome(storage, managed.replace('switcher', 'switcher-other')), false);
		assert.equal(isSwitcherCodexHome(storage, win32.join(win32.dirname(managed), 'account-')), false);
	});

	test('resolves the existing login from saved user or effective machine state', () => {
		assert.equal(originalCodexHome(storage, { user, machine }, { user: 'C:\\Stale' }), user);
		assert.equal(originalCodexHome(storage, { user: managed, machine }, { user }), user);
		assert.equal(originalCodexHome(storage, { user: managed, machine }, { user: null }), machine);
		assert.equal(originalCodexHome(storage, { user: managed, machine }, undefined), machine);
		assert.equal(originalCodexHome(storage, { user: null, machine }, undefined), machine);
		assert.equal(originalCodexHome(storage, { user: null, machine: null }, undefined), null);
	});
});
