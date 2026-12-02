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

	function usageWindow(window) {
		const reset = dateAt(window.resetAt);
		const expired = reset && reset.getTime() <= Date.now();
		const used = Math.max(0, window.usedPercent);
		const remaining = remainingPercent(used);
		const label = Object.hasOwn(labels, window.label) ? labels[window.label] : window.label;
		const item = make('div', 'quota');
		const heading = make('div', 'quota__headline');
		const caption = make('span', 'quota__reset');
		heading.append(make('span', 'quota__label', label));
		item.append(heading);

		if (expired) {
			heading.append(make('span', 'quota__pending', '等待更新'));
			caption.append(make('span', '', '重置時間 '), timeElement(reset, resetDate));
		} else {
			heading.append(make('span', 'quota__used', `已用 ${percentage.format(used)}%`));
			if (reset) {
				caption.append(make('span', '', '重置 '), timeElement(reset, resetDate));
			} else {
				caption.textContent = `剩餘 ${percentage.format(remaining)}%`;
			}
		}

		item.append(caption);
		return item;
	}

	function usageSummary(usage) {
		const container = make('div', 'card__usage');
		if (usage.status === 'loading') {
			const status = make('p', 'card__status card__status--loading', '讀取用量中…');
			status.setAttribute('aria-live', 'polite');
			container.append(status);
			return container;
		}
		if (usage.status === 'unavailable') {
			container.append(make('p', 'card__status', usage.message));
			return container;
		}
		const measured = usage.windows.filter(window => Number.isFinite(window.usedPercent));
		if (measured.length === 0) {
			container.append(make('p', 'card__status', '此帳號尚未回傳額度資料。'));
		} else {
			container.append(...measured.map(usageWindow));
		}
		const updated = dateAt(usage.updatedAt);
		const details = make('p', 'card__details');
		if (usage.source === 'session') {
			details.append(make('span', '', '最近一次工作階段'));
		}
		if (updated) {
			const stamp = make('span', '', '更新 ');
			stamp.append(timeElement(updated, clock));
			details.append(stamp);
		}
		if (details.childElementCount > 0) {
			container.append(details);
		}
		return container;
	}

	function reportedMetrics(usage) {
		if (usage.status !== 'ready') {
			return [];
		}
		const now = Date.now();
		return rowWindows.flatMap(({ label, shortLabel }) => {
			const quota = usage.windows.find(window => window.label === label);
			const reset = dateAt(quota?.resetAt);
			if (!Number.isFinite(quota?.usedPercent) || (reset && reset.getTime() <= now)) {
				return [];
			}
			const remaining = `${percentage.format(remainingPercent(quota.usedPercent))}%`;
			return [{ shortLabel, remaining, low: quota.usedPercent >= 80, description: `${labels[label]}剩餘 ${remaining}` }];
		});
	}

	function accountMetrics(usage, available, individualTooltips) {
		const metrics = make('span', 'account__metrics');
		for (const { shortLabel, remaining, low, description } of available) {
			const metric = make('span', low ? 'account__metric account__metric--low' : 'account__metric');
			if (individualTooltips) {
				metric.title = description;
			}
			metric.append(make('span', '', shortLabel), make('strong', '', remaining));
			metrics.append(metric);
		}
		if (metrics.childElementCount === 0) {
			metrics.append(make('span', 'account__pending', usage.status === 'loading' ? '讀取中' : '待更新'));
		}
		return metrics;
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
		const checking = account.switching === true;
		const provider = providers.find(provider => provider.id === account.provider)?.name ?? account.provider;
		const busy = checking || account.deleting;
		const pendingRestart = switchesSystemCodex && account.pendingRestart;
		const current = !pendingRestart && (account.current || (switchesSystemCodex && account.selected));
		const selected = account.selected || current || pendingRestart;
		const item = make('article', 'account');
		if (selected) {
			item.classList.add('account--selected');
		}
		if (current) {
			item.classList.add('account--current');
		}
		const name = account.name;
		const accountName = account.accountName;
		const showAccount = accountName && accountName !== name;
		const expanded = account.id === expandedId;
		const available = reportedMetrics(account.usage);
		const accountStatus = pendingRestart ? '待重開' : current ? '目前選用' : '上次開啟';
		const detailsId = `account-details-${account.provider}-${index}`;
		const row = make('div', 'account__row');
		const toggle = button('toggle', undefined, account.id);
		toggle.setAttribute('aria-expanded', String(expanded));
		toggle.setAttribute('aria-controls', detailsId);
		if (selected) {
			const lines = [`${accountStatus}：${provider} · ${name}`];
			if (pendingRestart) {
				lines.push('重開 VS Code 後套用此帳號');
			}
			if (showAccount) {
				lines.push(`登入帳號：${accountName}`);
			}
			if (account.plan) {
				lines.push(`方案：${account.plan}`);
			}
			lines.push(...available.map(metric => metric.description));
			toggle.title = lines.join('\n');
			toggle.setAttribute('aria-description', lines.join('，'));
		}
		if (current) {
			toggle.setAttribute('aria-current', 'true');
		}
		const caret = make('span', 'account__caret');
		caret.setAttribute('aria-hidden', 'true');
		const identity = make('span', 'account__identity');
		const heading = make('span', 'account__heading');
		const label = make('span', 'account__name', name);
		if (!selected) {
			label.title = name;
		}
		heading.append(label);
		if (account.plan) {
			const plan = make('span', 'account__plan', account.plan);
			if (!selected) {
				plan.title = `方案：${account.plan}`;
			}
			heading.append(plan);
		}
		identity.append(heading);
		if (showAccount || current || pendingRestart) {
			const metadata = make('span', 'account__profile');
			if (showAccount) {
				const identityLabel = make('span', 'account__alias', accountName);
				if (!selected) {
					identityLabel.title = accountName;
				}
				metadata.append(identityLabel);
			}
			if (pendingRestart) {
				const badge = make('span', 'account__state account__state--pending', '待重開');
				badge.title = '重開 VS Code 後套用此帳號';
				metadata.append(badge);
			} else if (current) {
				metadata.append(make('span', 'account__state', '使用中'));
			}
			identity.append(metadata);
		}
		toggle.append(caret, identity, accountMetrics(account.usage, available, !selected));
		const open = button('open', checking ? '驗證中' : switchesSystemCodex ? '切換' : '↗', account.id);
		if (switchesSystemCodex || checking) {
			open.classList.add('action--switch');
		}
		open.title = checking ? `正在驗證 ${provider} 帳號 ${name}` : switchesSystemCodex ? `切換預設 Codex ${name}` : `開啟 ${name}`;
		open.setAttribute('aria-label', open.title);
		if (checking) {
			open.setAttribute('aria-busy', 'true');
		}
		if (busy) {
			open.setAttribute('aria-disabled', 'true');
		}
		row.append(toggle, open);
		const details = make('div', 'account__details');
		details.id = detailsId;
		details.hidden = !expanded;
		if (expanded) {
			if (showAccount) {
				details.append(make('p', 'account__signed-in', accountName));
			}
			const actions = make('div', 'account__footer');
			const info = make('div', 'account__meta');
			if (selected) {
				info.append(make('span', '', accountStatus));
			}
			if (account.plan) {
				info.append(make('span', '', account.plan));
			}
			const controls = make('div', 'account__controls');
			const deviceLogin = account.provider === 'codex';
			const login = button('login', deviceLogin ? '裝置配對' : '登入', account.id);
			if (deviceLogin) {
				login.title = '使用配對碼登入';
			}
			login.setAttribute('aria-label', deviceLogin ? `使用配對碼登入 ${name}` : `登入 ${name}`);
			if (busy) {
				login.setAttribute('aria-disabled', 'true');
			}
			const rename = button('rename', '重新命名', account.id);
			rename.setAttribute('aria-label', `重新命名 ${name}`);
			if (busy) {
				rename.setAttribute('aria-disabled', 'true');
			}
			controls.append(login, rename);
			if (!account.isDefault) {
				const remove = button('delete', account.deleting ? '刪除中…' : '刪除 Profile', account.id);
				remove.setAttribute('aria-label', account.deleting ? `正在刪除 Profile ${name}` : `刪除 Profile ${name}`);
				if (busy) {
					remove.setAttribute('aria-disabled', 'true');
				}
				controls.append(remove);
			}
			actions.append(info, controls);
			details.append(usageSummary(account.usage), actions);
		}
		item.append(row, details);
		return item;
	}

	function render(message) {
		currentMessage = message;
		const activeButton = accounts.contains(document.activeElement) ? document.activeElement : undefined;
		const toolbar = make('header', 'toolbar');
		toolbar.append(make('h1', 'toolbar__heading', '帳號用量'));
		const actions = make('div', 'toolbar__actions');
		const add = button('add', '＋ 新增');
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
				fallback = accounts.querySelector('.action--toggle') ?? add;
			} else if (activeButton.dataset.action === 'cancelPairing') {
				fallback = add;
			}
			(replacement ?? fallback)?.focus({ preventScroll: true });
		}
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
			vscode.setState?.({ expandedId });
			render(currentMessage);
			return;
		}
		vscode.postMessage(id === undefined ? { action } : { action, id });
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
