/* global acquireVsCodeApi */
(() => {
	const vscode = acquireVsCodeApi();
	const accounts = document.getElementById('accounts');
	const providers = [
		{ id: 'codex', name: 'Codex' },
		{ id: 'claude', name: 'Claude Code' },
	];
	const percentage = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 1 });
	const calendar = new Intl.DateTimeFormat('zh-TW', {
		year: 'numeric',
		month: 'short',
		day: 'numeric',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	});
	const resetDate = new Intl.DateTimeFormat('zh-TW', {
		month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
	});
	const clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
	const labels = { '5-hour': '5 小時', Weekly: '每週', 'Current context': '目前對話上下文', 'Spend limit': '支出上限' };
	const rowWindows = [{ label: '5-hour', shortLabel: '5h' }, { label: 'Weekly', shortLabel: '每週' }];
	let resetTimer;
	let currentMessage;
	let expandedId = vscode.getState?.()?.expandedId ?? null;
	// Plays the reveal only for the row the user just opened, not on periodic refreshes.
	let justToggled = null;

	function make(tag, className, text) {
		const element = document.createElement(tag);
		if (className) {
			element.className = className;
		}
		if (text !== undefined) {
			element.textContent = text;
		}
		return element;
	}

	function button(action, text, id) {
		const element = make('button', 'action action--' + action, text);
		element.type = 'button';
		element.dataset.action = action;
		if (id !== undefined) {
			element.dataset.id = id;
		}
		return element;
	}

	function dateAt(timestamp) {
		if (!Number.isFinite(timestamp)) {
			return undefined;
		}
		const value = new Date(timestamp);
		return Number.isFinite(value.getTime()) ? value : undefined;
	}

	function timeElement(date, formatter) {
		const element = make('time', '', formatter.format(date));
		element.dateTime = date.toISOString();
		element.title = calendar.format(date);
		return element;
	}

	function remainingPercent(used) {
		return Math.min(100, Math.max(0, 100 - used));
	}

	function quotaState(window, now) {
		const reset = dateAt(window.resetAt);
		const remaining = remainingPercent(Math.max(0, window.usedPercent));
		return {
			key: window.label,
			label: Object.hasOwn(labels, window.label) ? labels[window.label] : window.label,
			reset,
			expired: Boolean(reset && reset.getTime() <= now),
			remaining,
			low: remaining <= 20,
		};
	}

	function quotas(usage) {
		if (usage.status !== 'ready') {
			return [];
		}
		const now = Date.now();
		const order = label => {
			const index = rowWindows.findIndex(window => window.label === label);
			return index === -1 ? rowWindows.length : index;
		};
		return usage.windows
			.filter(window => Number.isFinite(window.usedPercent))
			.map(window => quotaState(window, now))
			.sort((left, right) => order(left.key) - order(right.key));
	}

	function gauge(quota) {
		const item = make('span', 'gauge');
		const track = make('span', 'gauge__track');
		track.setAttribute('aria-hidden', 'true');
		item.append(make('span', 'gauge__label', quota.label), track);
		if (quota.expired) {
			item.classList.add('gauge--stale');
			item.append(make('span', 'gauge__value', '待更新'));
			return item;
		}
		if (quota.low) {
			item.classList.add('gauge--low');
		}
		const fill = make('span', 'gauge__fill');
		fill.style.setProperty('--level', `${quota.remaining}%`);
		track.append(fill);
		item.append(make('span', 'gauge__value', `${percentage.format(quota.remaining)}%`));
		return item;
	}

	function isGauge(quota) {
		return rowWindows.some(window => window.label === quota.key);
	}

	function gauges(usage, expanded) {
		const box = make('span', 'account__gauges');
		const shown = quotas(usage).filter(isGauge);
		if (shown.length) {
			box.append(...shown.map(gauge));
		} else if (expanded) {
			// The open details explain the missing data, so the row stays quiet.
			return box;
		} else {
			const text = usage.status === 'loading' ? '讀取用量中…' : usage.status === 'unavailable' ? '無法讀取用量' : '尚無用量資料';
			box.append(make('span', 'account__note', text));
		}
		return box;
	}

	function detailRow(term, ...values) {
		const row = make('div', 'details__row');
		const value = make('dd');
		value.append(...values);
		row.append(make('dt', '', term), value);
		return row;
	}

	function usageDetails(usage, provider) {
		const fragment = [];
		const list = make('dl', 'details__list');
		for (const quota of quotas(usage)) {
			const values = [];
			if (quota.expired) {
				values.push(make('span', 'details__warn', '等待新資料'));
			} else if (!isGauge(quota)) {
				// Gauged windows already show what is left; the details add only when they reset.
				values.push(make('span', quota.low ? 'details__amount details__warn' : 'details__amount', `剩 ${percentage.format(quota.remaining)}%`));
			}
			if (quota.reset) {
				const reset = make('span', 'details__reset');
				if (quota.expired) {
					reset.append(make('span', '', '已於 '));
				}
				reset.append(timeElement(quota.reset, resetDate), make('span', '', ' 重置'));
				values.push(reset);
			}
			list.append(detailRow(quota.label, ...values));
		}
		if (list.childElementCount) {
			fragment.push(list);
		}
		let note;
		if (usage.status === 'loading') {
			note = '正在讀取這個帳號的用量。';
		} else if (usage.status === 'unavailable') {
			note = usage.message;
		} else if (!list.childElementCount) {
			note = provider === 'claude' ? '這個帳號還沒有回報額度。在 Claude Code 執行 /usage 可以查看。' : '這個帳號還沒有回報額度。';
		}
		const footer = make('p', 'details__note');
		if (note) {
			footer.textContent = note;
		} else {
			const updated = dateAt(usage.updatedAt);
			if (updated) {
				footer.append(timeElement(updated, clock), make('span', '', usage.source === 'session' ? ' 更新，取自最近一次工作階段' : ' 更新'));
			}
		}
		if (footer.childNodes.length) {
			footer.setAttribute('aria-live', 'polite');
			fragment.push(footer);
		}
		return fragment;
	}

	function detailActions(account, name, busy) {
		const actions = make('div', 'details__actions');
		const deviceLogin = account.provider === 'codex';
		const login = button('login', deviceLogin ? '裝置配對' : '重新登入', account.id);
		login.title = deviceLogin ? '使用配對碼登入這個帳號' : '在終端機重新登入這個帳號';
		login.setAttribute('aria-label', deviceLogin ? `使用配對碼登入 ${name}` : `重新登入 ${name}`);
		const rename = button('rename', '重新命名', account.id);
		rename.setAttribute('aria-label', `重新命名 ${name}`);
		const controls = [login, rename];
		if (!account.isDefault) {
			const remove = button('delete', account.deleting ? '刪除中…' : '刪除', account.id);
			remove.setAttribute('aria-label', account.deleting ? `正在刪除 ${name}` : `刪除 ${name}`);
			controls.push(remove);
		}
		for (const control of controls) {
			if (busy) {
				control.setAttribute('aria-disabled', 'true');
			}
		}
		actions.append(...controls);
		return actions;
	}

	function pairingPanel(pairing) {
		const panel = make('section', 'pairing');
		panel.setAttribute('aria-labelledby', 'pairing-title');
		const heading = make('h2', 'pairing__heading', 'Codex 裝置配對');
		heading.id = 'pairing-title';
		const profile = make('p', 'pairing__profile', pairing.profileName);
		panel.append(heading, profile);
		const status = make('div', 'pairing__status');
		status.setAttribute('role', 'status');
		const controls = make('div', 'pairing__controls');
		if (pairing.userCode) {
			const code = make('code', 'pairing__code', pairing.userCode);
			code.setAttribute('aria-label', `配對碼 ${pairing.userCode}`);
			status.append(code, make('p', 'pairing__instruction', '在驗證頁面登入，然後輸入配對碼。'));
			controls.append(button('copyCode', '複製配對碼'));
		} else {
			status.append(make('p', 'pairing__instruction', '正在取得配對碼…'));
		}
		if (pairing.verificationUrl) {
			controls.append(button('verifyDevice', '開啟驗證頁面'));
		}
		const cancel = button('cancelPairing', '取消配對');
		cancel.setAttribute('aria-label', '取消 Codex 裝置配對');
		controls.append(cancel);
		panel.append(status, controls);
		return panel;
	}

	function accountRow(account, index, usesSystemCodex) {
		const switchesSystemCodex = usesSystemCodex && account.provider === 'codex';
		// Named Claude profiles and the Windows Codex default switch in place; others open a terminal.
		const switches = switchesSystemCodex || (account.provider === 'claude' && !account.isDefault);
		const checking = account.switching === true;
		const provider = providers.find(provider => provider.id === account.provider)?.name ?? account.provider;
		const busy = checking || account.deleting;
		const pendingRestart = switchesSystemCodex && account.pendingRestart;
		const current = !pendingRestart && (account.current || (switchesSystemCodex && account.selected));
		const selected = account.selected || current || pendingRestart;
		const name = account.name;
		const accountName = account.accountName;
		const showAccount = accountName && accountName !== name;
		const expanded = account.id === expandedId;
		const item = make('article', 'account');
		item.classList.toggle('account--current', Boolean(current));
		item.classList.toggle('account--pending', Boolean(pendingRestart));
		item.classList.toggle('account--expanded', expanded);

		const detailsId = `account-details-${account.provider}-${index}`;
		const toggle = button('toggle', undefined, account.id);
		toggle.classList.add('account__summary');
		toggle.setAttribute('aria-expanded', String(expanded));
		toggle.setAttribute('aria-controls', detailsId);
		const status = pendingRestart ? '待重開' : current ? '使用中' : selected ? '上次開啟' : undefined;
		const lines = [`${status ? `${status}：` : ''}${provider} ${name}`];
		if (pendingRestart) {
			lines.push('重開 VS Code 後套用此帳號');
		}
		if (showAccount) {
			lines.push(`登入帳號：${accountName}`);
		}
		if (account.plan) {
			lines.push(`方案：${account.plan}`);
		}
		lines.push(...quotas(account.usage).filter(quota => !quota.expired).map(quota => `${quota.label}剩餘 ${percentage.format(quota.remaining)}%`));
		toggle.title = lines.join('\n');
		toggle.setAttribute('aria-description', lines.join('，'));
		if (current) {
			toggle.setAttribute('aria-current', 'true');
		}

		const title = make('span', 'account__title');
		const caret = make('span', 'account__caret');
		caret.setAttribute('aria-hidden', 'true');
		title.append(caret, make('span', 'account__name', name));
		if (account.plan) {
			title.append(make('span', 'account__plan', account.plan));
		}
		toggle.append(title);
		if (showAccount) {
			toggle.append(make('span', 'account__email', accountName));
		}
		toggle.append(gauges(account.usage, expanded));

		const side = make('div', 'account__side');
		if (pendingRestart || current) {
			const badge = make('span', pendingRestart ? 'account__state account__state--pending' : 'account__state', pendingRestart ? '待重開' : '使用中');
			if (pendingRestart) {
				badge.title = '重開 VS Code 後套用此帳號';
			}
			side.append(badge);
		}
		if (!(current && switches) || checking) {
			const verb = switches ? '切換' : '開啟';
			const open = button('open', checking ? `${verb}中…` : verb, account.id);
			open.title = checking ? `正在${verb}到 ${name}` : switches ? `把 ${provider} 切換到 ${name}` : `在終端機開啟 ${name}`;
			open.setAttribute('aria-label', open.title);
			if (checking) {
				open.setAttribute('aria-busy', 'true');
			}
			if (busy) {
				open.setAttribute('aria-disabled', 'true');
			}
			side.append(open);
		}
		const row = make('div', 'account__row');
		row.append(toggle, side);

		const details = make('div', 'account__details');
		details.id = detailsId;
		details.hidden = !expanded;
		if (expanded) {
			if (justToggled === account.id) {
				details.classList.add('account__details--enter');
			}
			details.append(...usageDetails(account.usage, account.provider), detailActions(account, name, busy));
		}
		item.append(row, details);
		return item;
	}

	function render(message) {
		currentMessage = message;
		const activeButton = accounts.contains(document.activeElement) ? document.activeElement : undefined;
		const toolbar = make('header', 'toolbar');
		// The view title already names the panel; keep the heading for screen readers.
		toolbar.append(make('h1', 'visually-hidden', '帳號用量'));
		const actions = make('div', 'toolbar__actions');
		const add = button('add', '新增帳號');
		add.title = '新增帳號';
		add.setAttribute('aria-label', '新增帳號');
		const refreshLabel = message.refreshing ? '更新用量中' : '重新整理用量';
		const refresh = button('refresh', message.refreshing ? '…' : '↻');
		refresh.title = refreshLabel;
		refresh.setAttribute('aria-label', refreshLabel);
		if (message.refreshing) {
			refresh.setAttribute('aria-disabled', 'true');
			refresh.classList.add('action--refreshing');
		}
		actions.append(add, refresh);
		toolbar.append(actions);

		const groups = [toolbar];
		if (message.pairing) {
			groups.push(pairingPanel(message.pairing));
		}
		for (const provider of providers) {
			const records = message.accounts
				.filter(account => account.provider === provider.id)
				.sort((left, right) => Number(Boolean(left.isDefault)) - Number(Boolean(right.isDefault)));
			if (records.length === 0 && provider.id !== 'claude') {
				continue;
			}
			const group = make('section', 'provider provider--' + provider.id);
			const heading = make('h2', 'provider__heading');
			const logoUrl = message.logos?.[provider.id];
			if (typeof logoUrl === 'string') {
				const logo = make('img', 'provider__logo');
				logo.alt = '';
				logo.src = logoUrl;
				logo.addEventListener('error', () => logo.remove(), { once: true });
				heading.append(logo);
			}
			heading.append(make('span', '', provider.name));
			const list = make('div', 'provider__accounts');
			if (records.length === 0) {
				const signIn = button('login', '登入 Claude Code', 'claude:default');
				signIn.classList.add('provider__login');
				list.append(signIn);
			} else {
				list.append(...records.map((account, index) => accountRow(account, index, message.systemCodex === true)));
			}
			group.append(heading, list);
			groups.push(group);
		}
		accounts.replaceChildren(...groups);
		if (activeButton?.dataset.action) {
			const replacement = Array.from(accounts.querySelectorAll('button')).find(element =>
				element.dataset.action === activeButton.dataset.action && element.dataset.id === activeButton.dataset.id);
			let fallback;
			if (activeButton.dataset.action === 'delete') {
				fallback = accounts.querySelector('.account__summary') ?? add;
			} else if (activeButton.dataset.action === 'cancelPairing') {
				fallback = add;
			}
			(replacement ?? fallback)?.focus({ preventScroll: true });
		}
		justToggled = null;
		scheduleReset(message);
	}

	function scheduleReset(message) {
		clearTimeout(resetTimer);
		const now = Date.now();
		let next = Infinity;
		for (const account of message.accounts) {
			if (account.usage.status === 'ready') {
				for (const { resetAt } of account.usage.windows) {
					if (dateAt(resetAt) && resetAt > now) {
						next = Math.min(next, resetAt);
					}
				}
			}
		}
		if (Number.isFinite(next)) {
			resetTimer = setTimeout(() => render(message), Math.min(next - now + 100, 2_147_483_647));
		}
	}

	accounts.addEventListener('click', event => {
		const target = event.target instanceof Element && event.target.closest('button[data-action]');
		if (!target || target.getAttribute('aria-disabled') === 'true') {
			return;
		}
		const { action, id } = target.dataset;
		if (action === 'toggle') {
			expandedId = expandedId === id ? null : id;
			justToggled = expandedId;
			vscode.setState?.({ expandedId });
			render(currentMessage);
			return;
		}
		vscode.postMessage(id === undefined ? { action } : { action, id });
	});
	accounts.addEventListener('keydown', event => {
		if (event.key !== 'Escape' || expandedId === null || !(event.target instanceof Element) || !event.target.closest('.account--expanded')) {
			return;
		}
		const id = expandedId;
		expandedId = null;
		vscode.setState?.({ expandedId });
		render(currentMessage);
		Array.from(accounts.querySelectorAll('.account__summary')).find(element => element.dataset.id === id)?.focus();
	});
	window.addEventListener('message', event => {
		if (event.data?.type === 'render' && Array.isArray(event.data.accounts)) {
			render(event.data);
		}
	});
	const initial = make('p', 'empty', '載入帳號…');
	initial.setAttribute('role', 'status');
	accounts.append(initial);
	vscode.postMessage({ action: 'ready' });
})();
