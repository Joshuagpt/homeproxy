/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require form';
'require network';
'require poll';
'require rpc';
'require uci';
'require ui';
'require validation';
'require view';

'require homeproxy as hp';
'require tools.firewall as fwtool';
'require tools.widgets as widgets';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} }
});

const callReadDomainList = rpc.declare({
	object: 'luci.homeproxy',
	method: 'acllist_read',
	params: ['type'],
	expect: { '': {} }
});

const callWriteDomainList = rpc.declare({
	object: 'luci.homeproxy',
	method: 'acllist_write',
	params: ['type', 'content'],
	expect: { '': {} }
});

const callOutboundCurrents = rpc.declare({
	object: 'luci.homeproxy',
	method: 'outbound_currents',
	expect: { '': {} }
});

const callNodeDelay = rpc.declare({
	object: 'luci.homeproxy',
	method: 'node_delay',
	params: ['nodes']
});
const callOutboundDelay = rpc.declare({
	object: 'luci.homeproxy',
	method: 'outbound_delay',
	params: ['tag'],
	expect: { '': {} }
});

const callTrafficStats = rpc.declare({
	object: 'luci.homeproxy',
	method: 'traffic_stats',
	expect: { '': {} }
});

/* Keep node delay results across LuCI tab re-renders. */
const outboundDelayState = {
	lastTest: (() => { try { return +sessionStorage.getItem('homeproxy-delay-last') || 0; } catch (e) { return 0; } })(),
	inFlight: false,
	results: (() => {
		try { return JSON.parse(sessionStorage.getItem('homeproxy-delay-results') || '{}'); }
		catch (e) { return {}; }
	})(),
	current: (() => { try { return sessionStorage.getItem('homeproxy-delay-current') || null; } catch (e) { return null; } })()
};

function saveOutboundDelayResults() {
	try { sessionStorage.setItem('homeproxy-delay-results', JSON.stringify(outboundDelayState.results)); }
	catch (e) {}
}

/* The view module may outlive several tab switches while another
 * render updated sessionStorage; merge it back before painting so
 * returning to this tab restores the last running-list state at
 * once instead of waiting for the next delay poll. A stopped
 * service clears both copies, so this cannot resurrect stale
 * delays after a stop. */
function rehydrateOutboundDelayState() {
	try {
		const last = +sessionStorage.getItem('homeproxy-delay-last') || 0;
		const stored = JSON.parse(sessionStorage.getItem('homeproxy-delay-results') || '{}');
		const newer = last > outboundDelayState.lastTest;
		if (newer) {
			outboundDelayState.results = stored;
			outboundDelayState.lastTest = last;
		} else {
			for (let k in stored)
				if (!(k in outboundDelayState.results))
					outboundDelayState.results[k] = stored[k];
		}
		const storedCurrent = sessionStorage.getItem('homeproxy-delay-current') || null;
		if (newer || !outboundDelayState.current)
			outboundDelayState.current = storedCurrent;
	} catch (e) {}
}

/* Only the newest poll registration per running-list kind may act;
 * re-rendering a tab must not leave stale callbacks behind that
 * test the wrong nodes or clear the restored state. */
const runningDelayPollTokens = {};
let runningDelayPollSeq = 0;

function getServiceStatus() {
	/* Resolve true/false for a definite answer; null when the RPC
	 * itself failed, so a transient ubus error while switching
	 * tabs is not mistaken for a stopped service and does not wipe
	 * the cached running-list delays. */
	return callServiceList('homeproxy').then((res) => {
		try {
			return !!res['homeproxy']['instances']['sing-box-c']['running'];
		} catch (e) {
			return false;
		}
	}).catch(() => null);
}

function renderStatus(isRunning, version) {
	let spanTemp = '<em><span style="color:%s"><strong>%s (sing-box v%s) %s</strong></span></em>';
	let renderHTML;
	if (isRunning)
		renderHTML = spanTemp.format('green', _('HomeProxy'), version, _('RUNNING'));
	else
		renderHTML = spanTemp.format('red', _('HomeProxy'), version, _('NOT RUNNING'));

	return renderHTML;
}

let stubValidator = {
	factory: validation,
	apply(type, value, args) {
		if (value != null)
			this.value = value;

		return validation.types[type].apply(this, args);
	},
	assert(condition) {
		return !!condition;
	}
};

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy'),
			hp.getBuiltinFeatures(),
			network.getHostHints()
		]);
	},

	render(data) {
		let m, s, o, ss, so;

		let features = data[1],
		    hosts = data[2]?.hosts;

		/* Cache all configured proxy nodes, they will be called multiple times */
		let proxy_nodes = {};
		uci.sections(data[0], 'node', (res) => {
			let nodeaddr = ((res.type === 'direct') ? res.override_address : res.address) || '',
			    nodeport = ((res.type === 'direct') ? res.override_port : res.port) || '';

			proxy_nodes[res['.name']] =
				String.format('%s %s', hp.nodePrefix(res), res.label || ((stubValidator.apply('ip6addr', nodeaddr) ?
					String.format('[%s]', nodeaddr) : nodeaddr) + ':' + nodeport));
		});

		m = new form.Map('homeproxy', _('HomeProxy'),
			_('The modern ImmortalWrt proxy platform for ARM64/AMD64.'));

		s = m.section(form.TypedSection);
		s.render = function () {
			poll.add(function () {
				return getServiceStatus().then((res) => {
					if (res === null)
						return;
					let view = document.getElementById('service_status');
					view.innerHTML = renderStatus(res, features.version);
				});
			});

			return E('div', { class: 'cbi-section', id: 'status_bar' }, [
					E('p', { id: 'service_status' }, _('Collecting data...'))
			]);
		}

		s = m.section(form.NamedSection, 'config', 'homeproxy');

		s.tab('routing', _('Routing Settings'));

		/* Node groups, in node-group tab order. A group entry in the
		 * URLTest/Fallback list is encoded "group:<section>"; the colon
		 * cannot appear in a node section name. */
		let node_groups = [];
		uci.sections(data[0], 'node_group', (res) => {
			const nodes = (Array.isArray(res.nodes) ? res.nodes :
				(res.nodes ? [res.nodes] : []))
				.filter((id) => proxy_nodes[id]);
			node_groups.push({
				id: res['.name'],
				label: res.label || res['.name'],
				nodes: nodes
			});
		});
		const expandEntries = (entries) => {
			const result = [];
			(entries || []).forEach((entry) => {
				if (typeof entry === 'string' && entry.startsWith('group:')) {
					const group = node_groups.find((g) => g.id === entry.slice(6));
					(group?.nodes || []).forEach((id) => {
						if (!result.includes(id))
							result.push(id);
					});
				} else if (proxy_nodes[entry] && !result.includes(entry)) {
					result.push(entry);
				}
			});
			return result;
		};
		/* Exit nodes of all enabled split rules, so their delays
		 * are tested together with the main strategy nodes instead
		 * of only when they happen to share the main group. */
		const splitRuleNodeIds = () => {
			if (uci.get('homeproxy', 'config', 'routing_mode') === 'custom')
				return [];
			const result = [];
			uci.sections('homeproxy', 'routing_split_rule', (res) => {
				if (res.enabled !== '1')
					return;
				const strategy = res.strategy || 'urltest';
				let ids = [];
				if (strategy === 'select')
					ids = proxy_nodes[res.select_node] ? [res.select_node] : [];
				else if (strategy === 'urltest' || strategy === 'fallback')
					ids = expandEntries(Array.isArray(res.nodes) ? res.nodes :
						(res.nodes ? [res.nodes] : []));
				ids.forEach((id) => {
					if (!result.includes(id))
						result.push(id);
				});
			});
			return result;
		};
		/* Test nodes that have no cached delay yet (e.g. a split
		 * rule group outside the main strategy, or a modal opened
		 * before the next interval), once, without overlapping an
		 * in-flight test. Results land in the shared cache. */
		const ensureDelayResults = (ids) => {
			rehydrateOutboundDelayState();
			const missing = (ids || []).filter((id) =>
				proxy_nodes[id] && outboundDelayState.results[id] == null);
			if (!missing.length || outboundDelayState.inFlight ||
			    runningServiceState !== true)
				return;
			outboundDelayState.inFlight = true;
			callNodeDelay(missing.join(',')).then((res) => {
				missing.forEach((tag) => outboundDelayState.results[tag] =
					Number.isInteger(res?.results?.[tag]?.delay) ? res.results[tag].delay : -1);
				saveOutboundDelayResults();
				repaintAllRunningLists();
			}).catch(() => {}).finally(() => outboundDelayState.inFlight = false);
		};
		const savedStrategy = () => {
			const raw = uci.get('homeproxy', 'config', 'main_node');
			if (['urltest', 'fallback', 'select'].includes(raw))
				return raw;
			return proxy_nodes[raw] ? 'select' : null;
		};
		/* Latest repaint callback per running-list kind, so switching
		 * strategy repaints the newly shown list from cache at once
		 * instead of leaving badges from before the switch. */
		const runningListRepainters = {};
		/* Definite service state for the running-strategy line;
		 * null until the first status answer, kept across RPC
		 * failures so the line does not flicker to not running. */
		let runningServiceState = null;
		/* Current node per outbound group tag (main-out and each
		 * split-<section>-out), refreshed by the shared poll. */
		let splitCurrents = {};
		const repaintAllRunningLists = () => {
			Object.values(runningListRepainters).forEach((fn) => {
				try { fn(); } catch (e) {}
			});
		};
		const savedSelectNodeId = () => {
			const stored = uci.get('homeproxy', 'config', 'main_select_node');
			if (proxy_nodes[stored])
				return stored;
			const raw = uci.get('homeproxy', 'config', 'main_node');
			return proxy_nodes[raw] ? raw : null;
		};
		/* Shared reuse-connection delay polling for the running list
		 * (URLTest/Fallback list and the single Select node). */
		const pollRunningDelays = (getTags, updateLabels, kind) => {
			runningListRepainters[kind] = updateLabels;
			const token = ++runningDelayPollSeq;
			runningDelayPollTokens[kind] = token;
			const tick = () => {
				if (runningDelayPollTokens[kind] !== token)
					return;
				const strategy = savedStrategy();
				/* Only the widget matching the saved strategy polls;
				 * the hidden Select/list widget must not test its own
				 * nodes or consume the shared test interval. */
				if (kind !== 'running' && (strategy === 'select') !== (kind === 'select')) {
					/* Hidden by an unsaved strategy switch: repaint
					 * from cache so showing it again never displays
					 * badges/current marker from before the switch,
					 * but do not test or clear state here. */
					repaintAllRunningLists();
					return;
				}
				return getServiceStatus().then((isRunning) => {
					if (isRunning !== null)
						runningServiceState = isRunning;
					if (isRunning === null) {
						/* RPC failed: keep and repaint cached state. */
						repaintAllRunningLists();
						return;
					}
					if (!isRunning || !strategy) {
						/* Service stopped: stale delays/current marker
						 * would imply nodes are currently usable. */
						outboundDelayState.current = null;
						splitCurrents = {};
						outboundDelayState.lastTest = 0;
						for (let k in outboundDelayState.results)
							delete outboundDelayState.results[k];
						saveOutboundDelayResults();
						try {
							sessionStorage.removeItem('homeproxy-delay-current');
							sessionStorage.removeItem('homeproxy-delay-last');
						} catch (e) {}
						repaintAllRunningLists();
						return;
					}
					/* One query for main-out and every split rule
					 * group; RPC failure keeps the last state. */
					callOutboundCurrents().then((res) => {
						if (!res?.currents)
							return;
						splitCurrents = res.currents;
						outboundDelayState.current = strategy === 'select' ?
							(getTags()[0] || null) : (splitCurrents['main-out'] || null);
						try { sessionStorage.setItem('homeproxy-delay-current', outboundDelayState.current || ''); } catch (e) {}
						repaintAllRunningLists();
					}).catch(() => {});
					const now = Date.now();
					const interval = Math.max(10, parseInt(uci.get('homeproxy', 'config', 'main_urltest_interval') || '300', 10)) * 1000;
					const tags = getTags();
					if (!tags.length || outboundDelayState.inFlight)
						return;
					if (now - outboundDelayState.lastTest < interval) {
						/* Within the interval only fill gaps, e.g.
						 * split-rule nodes added since the last test. */
						ensureDelayResults(tags);
						return;
					}
					outboundDelayState.inFlight = true;
					outboundDelayState.lastTest = now;
					try { sessionStorage.setItem('homeproxy-delay-last', String(now)); } catch (e) {}
					return callNodeDelay(tags.join(',')).then((res) => {
						tags.forEach((tag) => outboundDelayState.results[tag] =
							Number.isInteger(res?.results?.[tag]?.delay) ? res.results[tag].delay : -1);
						saveOutboundDelayResults();
						repaintAllRunningLists();
					}).catch(() => {}).finally(() => outboundDelayState.inFlight = false);
				});
			};
			poll.add(tick);
			/* Paint/refresh immediately on (re)render, e.g. when
			 * returning from another tab, instead of waiting for
			 * the next poll interval. Cached results show at once;
			 * a retest only runs if the interval has elapsed. */
			tick();
		};
		const styleDelayRow = (row, label, badge, nodeId, currentId) => {
			row.title = label.textContent;
			label.style.flex = '1 1 auto';
			label.style.minWidth = '0';
			label.style.overflow = 'hidden';
			label.style.textOverflow = 'ellipsis';
			label.style.whiteSpace = 'nowrap';
			row.style.display = 'flex';
			row.style.alignItems = 'center';
			row.style.width = '100%';
			row.style.maxWidth = '100%';
			row.style.boxSizing = 'border-box';
			badge.style.flex = '0 0 5.5em';
			badge.style.textAlign = 'right';
			badge.style.marginRight = '1.8em';
			badge.style.fontVariantNumeric = 'tabular-nums';
			const result = outboundDelayState.results[nodeId];
			const isCurrent = !!nodeId && (currentId !== undefined ? currentId : outboundDelayState.current) === nodeId;
			badge.textContent = (result == null ? _('Not tested') :
				(result < 0 ? _('Timeout') : result + ' ms')) + (isCurrent ? ' ●' : '');
			badge.title = isCurrent ? _('Currently in use') : '';
			badge.style.color = result == null ? 'inherit' :
				(result < 0 ? 'var(--error-color, #d9534f)' :
				(result > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)'));
			label.style.fontWeight = isCurrent ? 'bold' : '';
			row.style.background = isCurrent ? 'var(--background-color-medium, rgba(46,139,87,0.12))' : '';
		};

		o = s.taboption('routing', form.ListValue, 'main_node', _('Main node · Strategy'));
		o.value('urltest', _('Automatic test (URLTest)'));
		if (features.version?.includes('-extended-'))
			o.value('fallback', _('Failover (Fallback)'));
		o.value('select', _('Manual selection (Select)'));
		o.default = 'urltest';
		o.depends({'routing_mode': 'custom', '!reverse': true});
		o.rmempty = false;
		o.onchange = function() {
			window.setTimeout(repaintAllRunningLists, 0);
		};
		o.load = function(section_id) {
			const raw = uci.get('homeproxy', section_id, 'main_node');
			if (['urltest', 'fallback', 'select'].includes(raw))
				return raw;
			/* Legacy: main_node held a node section; nil/empty was
			 * the old disabled state, kept by the Enable switch. */
			return proxy_nodes[raw] ? 'select' : 'urltest';
		};

		const strategyOption = o;

		/* Shared current (possibly unsaved) selection, so the formal
		 * running list below follows group/node/Select switches at
		 * once while delay polling still tests the saved config. */
		const runningSelection = {
			entries: uci.get('homeproxy', 'config', 'main_urltest_nodes') || [],
			selectId: null,
			listWidget: null,
			enforcing: false
		};
		const currentStrategy = () => {
			let value = null;
			try { value = strategyOption.formvalue('config'); } catch (e) {}
			return ['urltest', 'fallback', 'select'].includes(value) ?
				value : (savedStrategy() || 'urltest');
		};
		const currentSelectNodeId = () => {
			let current = runningSelection.selectId;
			try { current = selectNodeOption.formvalue('config') || current; } catch (e) {}
			if (proxy_nodes[current])
				return current;
			return savedSelectNodeId() || (Object.keys(proxy_nodes)[0] || null);
		};

		o = s.taboption('routing', form.ListValue, 'main_select_node', _('Node selection'));
		for (let i in proxy_nodes)
			o.value(i, proxy_nodes[i]);
		o.depends('main_node', 'select');
		o.rmempty = false;
		o.load = function(section_id) {
			const stored = uci.get('homeproxy', section_id, 'main_select_node');
			if (proxy_nodes[stored])
				return stored;
			const raw = uci.get('homeproxy', section_id, 'main_node');
			return proxy_nodes[raw] ? raw : Object.keys(proxy_nodes)[0];
		};
		o.onchange = function(ev, section_id, value) {
			runningSelection.selectId = value;
			repaintAllRunningLists();
		};

		const selectNodeOption = o;

		o = s.taboption('routing', hp.CBIStaticList, 'main_urltest_nodes', _('Node selection'),
			_('Pick one node group, or individual nodes (mutually exclusive).'));
		node_groups.forEach((group) => {
			o.value('group:' + group.id, _('Node group · %s').format(group.label));
		});
		for (let i in proxy_nodes)
			o.value(i, proxy_nodes[i]);
		o.depends('main_node', 'urltest');
		o.depends('main_node', 'fallback');
		o.rmempty = false;
		o.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = hp.CBIStaticList.prototype.renderWidget.apply(this, arguments);
			runningSelection.listWidget = widget;
			/* Selection only: add/remove here, reorder solely in
			 * the running list below. Block dynlist dragging.
			 * LuCI dynlist drags via HTML5 drag events on desktop
			 * but via touchstart/touchmove/touchend on touch
			 * screens, so block both. Touch handlers only stop
			 * propagation (no preventDefault) so page scrolling
			 * and the tap on the remove mark keep working. */
			['dragstart', 'dragenter', 'dragover', 'drop'].forEach((type) => {
				widget.addEventListener(type, (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
				}, true);
			});
			['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) => {
				widget.addEventListener(type, (ev) => {
					if (ev.target.closest('.item'))
						ev.stopPropagation();
				}, true);
			});
			const entries = () => Array.from(
				widget.querySelectorAll('.item input[type="hidden"]')).map((input) => input.value);
			runningSelection.entries = entries();
			let prevEntries = entries();
			/* LuCI marks chosen dropdown entries unselectable and only
			 * clears that in its own removeItem(); our mutual-exclusion
			 * removal bypasses it, so resync after every change or
			 * removed groups stay dimmed and unselectable. */
			const syncDropdown = () => {
				const selected = entries();
				widget.querySelectorAll('.add-item ul > li[data-value]').forEach((li) => {
					if (selected.includes(li.getAttribute('data-value')))
						li.setAttribute('unselectable', '');
					else
						li.removeAttribute('unselectable');
				});
			};
			const decorateSelection = () => {
				syncDropdown();
				/* Selection only: no delay badges or expanded rows
				 * here; the running list below shows actual nodes.
				 * A group item just shows its node count. */
				widget.querySelectorAll('.item').forEach((item) => {
					item.draggable = false;
					item.removeAttribute('draggable');
					const input = item.querySelector('input[type="hidden"]');
					const label = item.querySelector('span');
					if (!input || !label)
						return;
					item.querySelector('.homeproxy-node-delay')?.remove();
					if (input.value.startsWith('group:')) {
						const group = node_groups.find((g) => g.id === input.value.slice(6));
						let count = item.querySelector('.homeproxy-group-count');
						if (!count) {
							count = E('span', { 'class': 'homeproxy-group-count' });
							count.style.flex = '0 0 auto';
							count.style.marginRight = '1.8em';
							item.insertBefore(count, input);
						}
						count.textContent = _('%d nodes').format(group?.nodes.length || 0);
						item.style.display = 'flex';
						item.style.alignItems = 'center';
						label.style.flex = '1 1 auto';
						label.style.minWidth = '0';
						label.style.overflow = 'hidden';
						label.style.textOverflow = 'ellipsis';
						label.style.whiteSpace = 'nowrap';
					}
				});
			};
			widget.addEventListener('cbi-dynlist-change', () => {
				if (!runningSelection.enforcing) {
					/* Mutual exclusion: a group replaces nodes and
					 * other groups; a node replaces the group. */
					const current = entries();
					const added = current.filter((v) => !prevEntries.includes(v));
					let keep = null;
					if (added.some((v) => v.startsWith('group:')))
						keep = added.find((v) => v.startsWith('group:'));
					else if (added.length && current.some((v) => v.startsWith('group:')))
						keep = added;
					if (keep !== null) {
						runningSelection.enforcing = true;
						widget.querySelectorAll('.item').forEach((item) => {
							const value = item.querySelector('input[type="hidden"]')?.value;
							const keepItem = Array.isArray(keep) ?
								!value?.startsWith('group:') : value === keep;
							if (!keepItem)
								item.remove();
						});
						widget.dispatchEvent(new Event('cbi-dynlist-change', { bubbles: true }));
						runningSelection.enforcing = false;
					}
					prevEntries = entries();
				}
				runningSelection.entries = entries();
				decorateSelection();
				repaintAllRunningLists();
			});
			decorateSelection();
			return widget;
		};

		/* Formal running list for all three strategies, styled like
		 * the original node list: name, delay badge inside the row
		 * on the right, current marker, drag to reorder where the
		 * order matters. */
		o = s.taboption('routing', form.DummyValue, '_running_list', _('Running list'),
			_('Actual nodes in use order. Drag to reorder; Fallback prefers the topmost node. Takes effect after Save & Apply.'));
		o.depends('main_node', 'urltest');
		o.depends('main_node', 'fallback');
		o.depends('main_node', 'select');
		o.renderWidget = function(section_id) {
			const box = E('div', { 'class': 'homeproxy-running-list' });
			box.style.width = '100%';
			box.style.maxWidth = '36em';
			box.style.boxSizing = 'border-box';
			let draggingRow = null;
			const runningIds = () => {
				if (currentStrategy() === 'select') {
					const id = currentSelectNodeId();
					return id ? [id] : [];
				}
				return expandEntries(runningSelection.entries);
			};
			const syncOrder = () => {
				const order = Array.from(box.querySelectorAll('.homeproxy-running-node'))
					.map((row) => row.getAttribute('data-node'));
				if (currentStrategy() === 'select')
					return;
				const groupEntry = runningSelection.entries
					.find((v) => typeof v === 'string' && v.startsWith('group:'));
				if (groupEntry) {
					const group = node_groups.find((g) => g.id === groupEntry.slice(6));
					if (group) {
						group.nodes = order;
						/* Staged in the UCI cache; written on
						 * Save & Apply. */
						uci.set('homeproxy', group.id, 'nodes', order);
					}
					return;
				}
				/* Reorder the selection items to match. */
				const widget = runningSelection.listWidget;
				if (!widget)
					return;
				const items = {};
				widget.querySelectorAll('.item').forEach((item) => {
					const value = item.querySelector('input[type="hidden"]')?.value;
					if (value)
						items[value] = item;
				});
				const addItem = widget.querySelector('.add-item');
				order.forEach((id) => {
					if (items[id])
						widget.insertBefore(items[id], addItem);
				});
				runningSelection.entries = Array.from(
					widget.querySelectorAll('.item input[type="hidden"]'))
					.map((input) => input.value);
				runningSelection.enforcing = true;
				widget.dispatchEvent(new Event('cbi-dynlist-change', { bubbles: true }));
				runningSelection.enforcing = false;
			};
			const makeRow = (id, draggable) => {
				const label = E('span', { 'class': 'homeproxy-running-label' }, proxy_nodes[id]);
				const badge = E('span', { 'class': 'homeproxy-node-delay' }, _('Not tested'));
				const children = [];
				if (draggable) {
					const handle = E('span', {
						'class': 'homeproxy-drag-handle',
						'title': _('Drag to reorder')
					}, '≡');
					handle.style.flex = '0 0 auto';
					handle.style.cursor = 'grab';
					handle.style.padding = '0 0.3em';
					children.push(handle);
				}
				children.push(label, badge);
				const row = E('div', {
					'class': 'homeproxy-running-node',
					'data-node': id,
					'draggable': draggable ? true : null
				}, children);
				row.style.padding = '0.2em 0.5em';
				row.style.margin = '0.15em 0';
				row.style.border = '1px solid var(--border-color-medium, rgba(128,128,128,0.35))';
				row.style.borderRadius = '0.25em';
				if (!draggable)
					return row;
				row.addEventListener('dragstart', (ev) => {
					ev.stopPropagation();
					draggingRow = row;
					row.classList.add('dragging');
					ev.dataTransfer?.setData('text/plain', id);
					if (ev.dataTransfer)
						ev.dataTransfer.effectAllowed = 'move';
				});
				row.addEventListener('dragend', (ev) => {
					ev.stopPropagation();
					row.classList.remove('dragging');
					draggingRow = null;
					syncOrder();
					update();
				});
				row.addEventListener('dragover', (ev) => {
					if (!draggingRow || draggingRow === row ||
					    draggingRow.parentNode !== box)
						return;
					ev.preventDefault();
					ev.stopPropagation();
					const rect = row.getBoundingClientRect();
					const after = ev.clientY > rect.top + rect.height / 2;
					box.insertBefore(draggingRow, after ? row.nextSibling : row);
				});
				row.addEventListener('drop', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
				/* Touch drag for narrow screens. */
				row.addEventListener('touchstart', () => {
					draggingRow = row;
					row.classList.add('dragging');
				}, { passive: true });
				row.addEventListener('touchmove', (ev) => {
					if (draggingRow !== row)
						return;
					const touch = ev.touches[0];
					const target = Array.from(box.querySelectorAll('.homeproxy-running-node'))
						.find((el) => {
							const rect = el.getBoundingClientRect();
							return touch.clientY > rect.top && touch.clientY < rect.bottom;
						});
					if (target && target !== row) {
						const rect = target.getBoundingClientRect();
						const after = touch.clientY > rect.top + rect.height / 2;
						box.insertBefore(row, after ? target.nextSibling : target);
					}
					ev.preventDefault();
				}, { passive: false });
				row.addEventListener('touchcancel', () => {
					row.classList.remove('dragging');
					if (draggingRow === row)
						draggingRow = null;
					update();
				});
				row.addEventListener('touchend', () => {
					if (draggingRow !== row)
						return;
					row.classList.remove('dragging');
					draggingRow = null;
					syncOrder();
					update();
				});
				return row;
			};
			/* Pure text line above the node rows: the strategy
			 * actually running (saved config), so an unsaved
			 * strategy switch does not move it. No box, left
			 * aligned with the rows, same on desktop and phone. */
			const paintStrategyLine = (line) => {
				const labels = {
					urltest: _('Automatic test (URLTest)'),
					fallback: _('Failover (Fallback)'),
					select: _('Manual selection (Select)')
				};
				const strategy = savedStrategy();
				const paint = (el) => {
					if (!el)
						return;
					if (runningServiceState === false || !strategy) {
						el.textContent = '· ' + _('NOT RUNNING');
						el.style.color = 'var(--text-color-medium, gray)';
					} else {
						el.textContent = '· ' + labels[strategy];
						el.style.color = 'var(--success-color, #2e8b57)';
					}
				};
				paint(line);
				/* Phone: the same text follows the "Running list"
				 * title instead of sitting above the rows. */
				const title = box.closest('.cbi-value')?.querySelector('.cbi-value-title');
				if (title) {
					let mobile = title.querySelector('.homeproxy-running-strategy-mobile');
					if (!mobile) {
						mobile = E('span', { 'class': 'homeproxy-running-strategy-mobile' });
						mobile.style.fontWeight = 'bold';
						mobile.style.marginLeft = '0.3em';
						title.appendChild(mobile);
					}
					paint(mobile);
				}
			};
			if (!document.getElementById('homeproxy-running-strategy-style')) {
				const style = E('style', { 'id': 'homeproxy-running-strategy-style' },
					'@media (max-width: 600px) { .homeproxy-running-strategy { display: none; } }' +
					'@media (min-width: 601px) { .homeproxy-running-strategy-mobile { display: none; } }');
				document.head.appendChild(style);
			}
			const update = () => {
				rehydrateOutboundDelayState();
				if (draggingRow && !draggingRow.isConnected)
					draggingRow = null;
				if (!draggingRow) {
					const ids = runningIds();
					const draggable = currentStrategy() !== 'select' && ids.length > 1;
					box.replaceChildren();
					const strategyLine = E('div', {
						'class': 'homeproxy-running-strategy'
					});
					strategyLine.style.fontWeight = 'bold';
					strategyLine.style.textAlign = 'left';
					strategyLine.style.padding = '0 0 0.15em 0';
					paintStrategyLine(strategyLine);
					box.appendChild(strategyLine);
					if (!ids.length) {
						const groupEntry = runningSelection.entries
							.find((v) => typeof v === 'string' && v.startsWith('group:'));
						box.appendChild(E('div', { 'class': 'homeproxy-running-empty' },
							groupEntry ? _('No nodes in this group.') : _('No node selected')));
					} else {
						ids.forEach((id) => box.appendChild(makeRow(id, draggable)));
					}
				}
				const existingLine = box.querySelector('.homeproxy-running-strategy');
				if (existingLine)
					paintStrategyLine(existingLine);
				box.querySelectorAll('.homeproxy-running-node').forEach((row) => {
					const badge = row.querySelector('.homeproxy-node-delay');
					styleDelayRow(row, row.querySelector('.homeproxy-running-label'),
						badge, row.getAttribute('data-node'));
					/* Badge inside the row on the right; the row is
					 * capped at the selection control width, so it
					 * never floats to the page edge. */
					badge.style.marginRight = '0.2em';
				});
			};
			/* Poll/test the saved config, not unsaved switches: rows
			 * paint cached delays and the current marker stays on
			 * the actually running node until Save & Apply. */
			pollRunningDelays(() => {
				const main = savedStrategy() === 'select' ?
					(savedSelectNodeId() ? [savedSelectNodeId()] : []) :
					expandEntries(uci.get('homeproxy', 'config', 'main_urltest_nodes') || []);
				splitRuleNodeIds().forEach((id) => {
					if (!main.includes(id))
						main.push(id);
				});
				return main;
			}, update, 'running');
			update();
			return box;
		};

		o = s.taboption('routing', form.Value, 'main_urltest_interval', _('Test interval'),
			_('The test interval in seconds. For Fallback, it controls how long a failed node is skipped.'));
		o.datatype = 'uinteger';
		o.placeholder = '300';
		o.depends('main_node', 'urltest');
		o.depends('main_node', 'fallback');

		o = s.taboption('routing', form.Value, 'main_urltest_tolerance', _('Test tolerance'),
			_('The test tolerance in milliseconds.'));
		o.datatype = 'uinteger';
		o.placeholder = '50';
		o.depends('main_node', 'urltest');

		o = s.taboption('routing', form.ListValue, 'main_udp_node', _('Main UDP node'));
		o.value('nil', _('Disable'));
		o.value('same', _('Same as main node'));
		o.value('urltest', _('URLTest'));
		for (let i in proxy_nodes)
			o.value(i, proxy_nodes[i]);
		o.default = 'nil';
		o.depends({'routing_mode': /^((?!custom).)+$/, 'proxy_mode': /^((?!redirect$).)+$/});
		o.rmempty = false;

		o = s.taboption('routing', hp.CBIStaticList, 'main_udp_urltest_nodes', _('URLTest nodes'),
			_('List of nodes to test.'));
		for (let i in proxy_nodes)
			o.value(i, proxy_nodes[i]);
		o.depends('main_udp_node', 'urltest');
		o.rmempty = false;

		o = s.taboption('routing', form.Value, 'main_udp_urltest_interval', _('Test interval'),
			_('The test interval in seconds.'));
		o.datatype = 'uinteger';
		o.placeholder = '300';
		o.depends('main_udp_node', 'urltest');

		o = s.taboption('routing', form.Value, 'main_udp_urltest_tolerance', _('Test tolerance'),
			_('The test tolerance in milliseconds.'));
		o.datatype = 'uinteger';
		o.placeholder = '50';
		o.depends('main_udp_node', 'urltest');

		o = s.taboption('routing', form.Value, 'dns_server', _('DNS server'),
			_('Support UDP, TCP, DoH, DoQ, DoT. TCP protocol will be used if not specified.'));
		o.value('wan', _('WAN DNS (read from interface)'));
		o.value('1.1.1.1', _('CloudFlare Public DNS (1.1.1.1)'));
		o.value('208.67.222.222', _('Cisco Public DNS (208.67.222.222)'));
		o.value('8.8.8.8', _('Google Public DNS (8.8.8.8)'));
		o.value('', '---');
		o.value('223.5.5.5', _('Aliyun Public DNS (223.5.5.5)'));
		o.value('119.29.29.29', _('Tencent Public DNS (119.29.29.29)'));
		o.value('117.50.10.10', _('ThreatBook Public DNS (117.50.10.10)'));
		o.default = '8.8.8.8';
		o.rmempty = false;
		o.depends({'routing_mode': 'custom', '!reverse': true});
		o.validate = function(section_id, value) {
			if (section_id && !['wan'].includes(value)) {
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));

				let ipv6_support = this.section.formvalue(section_id, 'ipv6_support');
				try {
					let url = new URL(value.replace(/^.*:\/\//, 'http://'));
					if (stubValidator.apply('hostname', url.hostname))
						return true;
					else if (stubValidator.apply('ip4addr', url.hostname))
						return true;
					else if ((ipv6_support === '1') && stubValidator.apply('ip6addr', url.hostname.match(/^\[(.+)\]$/)?.[1]))
						return true;
					else
						return _('Expecting: %s').format(_('valid DNS server address'));
				} catch(e) {}

				if (!stubValidator.apply((ipv6_support === '1') ? 'ipaddr' : 'ip4addr', value))
					return _('Expecting: %s').format(_('valid DNS server address'));
			}

			return true;
		}

		o = s.taboption('routing', form.Value, 'china_dns_server', _('China DNS server'),
			_('The dns server for resolving China domains. Support UDP, TCP, DoH, DoQ, DoT.'));
		o.value('wan', _('WAN DNS (read from interface)'));
		o.value('223.5.5.5', _('Aliyun Public DNS (223.5.5.5)'));
		o.value('210.2.4.8', _('CNNIC Public DNS (210.2.4.8)'));
		o.value('119.29.29.29', _('Tencent Public DNS (119.29.29.29)'));
		o.value('117.50.10.10', _('ThreatBook Public DNS (117.50.10.10)'));
		o.depends('routing_mode', 'bypass_mainland_china');
		o.default = '223.5.5.5';
		o.rmempty = false;
		o.validate = function(section_id, value) {
			if (section_id && !['wan'].includes(value)) {
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));

				try {
					let url = new URL(value.replace(/^.*:\/\//, 'http://'));
					if (stubValidator.apply('hostname', url.hostname))
						return true;
					else if (stubValidator.apply('ip4addr', url.hostname))
						return true;
					else if (stubValidator.apply('ip6addr', url.hostname.match(/^\[(.+)\]$/)?.[1]))
						return true;
					else
						return _('Expecting: %s').format(_('valid DNS server address'));
				} catch(e) {}

				if (!stubValidator.apply('ipaddr', value))
					return _('Expecting: %s').format(_('valid DNS server address'));
			}

			return true;
		}

		o = s.taboption('routing', form.ListValue, 'routing_mode', _('Routing mode'));
		o.value('gfwlist', _('GFWList'));
		o.value('bypass_mainland_china', _('Bypass mainland China'));
		o.value('proxy_mainland_china', _('Overseas return to China'));
		o.value('custom', _('Custom routing'));
		o.value('global', _('Global'));
		o.default = 'bypass_mainland_china';
		o.rmempty = false;
		o.onchange = function(ev, section_id, value) {
			if (section_id && value === 'custom')
				this.map.save(null, true);
		}

		o = s.taboption('routing', form.Value, 'routing_port', _('Routing ports'),
			_('Specify target ports to be proxied. Multiple ports must be separated by commas.'));
		o.value('', _('All ports'));
		o.value('common', _('Common ports only (bypass P2P traffic)'));
		o.validate = function(section_id, value) {
			if (section_id && value && value !== 'common') {

				let ports = [];
				for (let i of value.split(',')) {
					if (!stubValidator.apply('port', i) && !stubValidator.apply('portrange', i))
						return _('Expecting: %s').format(_('valid port value'));
					if (ports.includes(i))
						return _('Port %s already exists!').format(i);
					ports = ports.concat(i);
				}
			}

			return true;
		}

		o = s.taboption('routing', form.ListValue, 'proxy_mode', _('Proxy mode'));
		o.value('redirect', _('Redirect TCP'));
		if (features.hp_has_tproxy)
			o.value('redirect_tproxy', _('Redirect TCP + TProxy UDP'));
		if (features.hp_has_ip_full && features.hp_has_tun) {
			o.value('redirect_tun', _('Redirect TCP + Tun UDP'));
			o.value('tun', _('Tun TCP/UDP'));
		} else {
			o.description = _('To enable Tun support, you need to install <code>ip-full</code> and <code>kmod-tun</code>');
		}
		o.default = 'redirect_tproxy';
		o.rmempty = false;

		o = s.taboption('routing', form.Flag, 'ipv6_support', _('IPv6 support'));
		o.default = o.enabled;
		o.rmempty = false;
		o.onchange = function(ev, section_id, value) {
			const proxy = document.getElementById('cbid.homeproxy.' + section_id + '.ipv6_proxy');
			if (proxy)
				proxy.disabled = !(value === '1' || value === 1 || value === true);
		};

		o = s.taboption('routing', form.Flag, 'ipv6_proxy', _('IPv6 proxy'),
			_('Dual-stack proxying. Only enable when the node server has IPv6 egress. When off, domestic IPv6 goes direct and foreign domains only return IPv4. Requires IPv6 support; not applied in custom routing mode.'));
		o.default = o.disabled;
		o.rmempty = false;
		o.depends({'routing_mode': 'custom', '!reverse': true});
		o.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = form.Flag.prototype.renderWidget.apply(this, arguments);
			/* formvalue() reads the DOM, but the ipv6_support widget is not
			   attached yet while rendering, so read UCI directly instead.
			   Missing value means the default (enabled). */
			const support = uci.get('homeproxy', section_id, 'ipv6_support');
			if (support != null && support !== '1') {
				const input = widget.querySelector('input[type="checkbox"]');
				if (input)
					input.disabled = true;
			}
			return widget;
		};

		o = s.taboption('routing', form.Flag, 'webrtc_protection', _('WebRTC leak protection'),
			_('Reject STUN ports 3478/5349/19302 for proxied clients so WebRTC cannot leak the real IP. May affect FaceTime and similar calls.'));
		o.default = o.enabled;
		o.rmempty = false;

		o = s.taboption('routing', form.Flag, 'enabled', _('Enable'),
		_('Enable the client service. The selected main node is kept while disabled.'));
		o.default = o.disabled;
		o.rmempty = false;
		o.load = function(section_id) {
		const enabled = uci.get('homeproxy', section_id, 'enabled');
		if (enabled != null)
			return enabled;
		/* Legacy configs: service was on iff a main node was selected. */
		const main_node = uci.get('homeproxy', section_id, 'main_node');
		return (main_node && main_node !== 'nil') ? '1' : '0';
	};

		/* Custom routing settings start */
		/* Routing settings start */
		o = s.taboption('routing', form.SectionValue, '_routing', form.NamedSection, 'routing', 'homeproxy');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		so = ss.option(form.ListValue, 'tcpip_stack', _('TCP/IP stack'),
			_('TCP/IP stack.'));
		if (features.with_gvisor) {
			so.value('mixed', _('Mixed'));
			so.value('gvisor', _('gVisor'));
		}
		so.value('system', _('System'));
		so.default = 'system';
		so.depends('homeproxy.config.proxy_mode', 'redirect_tun');
		so.depends('homeproxy.config.proxy_mode', 'tun');
		so.rmempty = false;
		so.onchange = function(ev, section_id, value) {
			let desc = ev.target.nextElementSibling;
			if (value === 'mixed')
				desc.innerHTML = _('Mixed <code>system</code> TCP stack and <code>gVisor</code> UDP stack.')
			else if (value === 'gvisor')
				desc.innerHTML = _('Based on google/gvisor.');
			else if (value === 'system')
				desc.innerHTML = _('Less compatibility and sometimes better performance.');
		}

		so = ss.option(form.Flag, 'endpoint_independent_nat', _('Enable endpoint-independent NAT'),
			_('Performance may degrade slightly, so it is not recommended to enable on when it is not needed.'));
		so.default = so.enabled;
		so.depends('tcpip_stack', 'mixed');
		so.depends('tcpip_stack', 'gvisor');
		so.rmempty = false;

		so = ss.option(form.Value, 'udp_timeout', _('UDP NAT expiration time'),
			_('In seconds.'));
		so.datatype = 'uinteger';
		so.placeholder = '300';
		so.depends('homeproxy.config.proxy_mode', 'redirect_tproxy');
		so.depends('homeproxy.config.proxy_mode', 'redirect_tun');
		so.depends('homeproxy.config.proxy_mode', 'tun');

		so = ss.option(form.Flag, 'bypass_cn_traffic', _('Bypass CN traffic'),
			_('Bypass mainland China traffic via firewall rules by default.'));
		so.rmempty = false;

		so = ss.option(form.ListValue, 'domain_strategy', _('Domain strategy'),
			_('If set, the requested domain name will be resolved to IP before routing.'));
		for (let i in hp.dns_strategy)
			so.value(i, hp.dns_strategy[i]);

		so = ss.option(form.ListValue, 'default_outbound', _('Default outbound'),
			_('Default outbound for connections not matched by any routing rules.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('nil', _('Disable (the service)'));
			this.value('direct-out', _('Direct'));
			this.value('block-out', _('Block'));
			uci.sections(data[0], 'routing_node', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.default = 'nil';
		so.rmempty = false;

		so = ss.option(form.ListValue, 'default_outbound_dns', _('Default outbound DNS'),
			_('Default DNS server for resolving domain name in the server address.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.default = 'default-dns';
		so.rmempty = false;
		/* Routing settings end */

		/* Routing nodes start */
		s.tab('routing_node', _('Routing Nodes'));
		o = s.taboption('routing_node', form.SectionValue, '_routing_node', form.GridSection, 'routing_node');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		ss.addremove = true;
		ss.rowcolors = true;
		ss.sortable = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('Routing node'), _('Add a routing node'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		ss.renderSectionAdd = L.bind(hp.renderSectionAdd, this, ss);

		so = ss.option(form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'routing_node', 'label');
		so.modalonly = true;

		so = ss.option(form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		so = ss.option(form.ListValue, 'node', _('Node'),
			_('Outbound node'));
		so.value('urltest', _('URLTest'));
		for (let i in proxy_nodes)
			so.value(i, proxy_nodes[i]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'routing_node', 'node');
		so.editable = true;

		so = ss.option(form.ListValue, 'domain_resolver', _('Domain resolver'),
			_('For resolving domain name in the server address.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('', _('Default'));
			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.depends({'node': 'urltest', '!reverse': true});
		so.modalonly = true;

		so = ss.option(form.ListValue, 'domain_strategy', _('Domain strategy'),
			_('The domain strategy for resolving the domain name in the address.'));
		for (let i in hp.dns_strategy)
			so.value(i, hp.dns_strategy[i]);
		so.depends({'node': 'urltest', '!reverse': true});
		so.modalonly = true;

		so = ss.option(widgets.DeviceSelect, 'bind_interface', _('Bind interface'),
			_('The network interface to bind to.'));
		so.multiple = false;
		so.noaliases = true;
		so.depends({'outbound': '', 'node': /^((?!urltest$).)+$/});
		so.modalonly = true;

		so = ss.option(form.ListValue, 'outbound', _('Outbound'),
			_('The tag of the upstream outbound.<br/>Other dial fields will be ignored when enabled.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('', _('Direct'));
			uci.sections(data[0], 'routing_node', (res) => {
				if (res['.name'] !== section_id && res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.validate = function(section_id, value) {
			if (section_id && value) {
				let node = this.section.formvalue(section_id, 'node');

				let conflict = false;
				uci.sections(data[0], 'routing_node', (res) => {
					if (res['.name'] !== section_id) {
						if (res.outbound === section_id && res['.name'] == value)
							conflict = true;
						else if (res.node === 'urltest' && res.urltest_nodes?.includes(node) && res['.name'] == value)
							conflict = true;
					}
				});
				if (conflict)
					return _('Recursive outbound detected!');
			}

			return true;
		}
		so.depends({'node': 'urltest', '!reverse': true});
		so.editable = true;

		so = ss.option(hp.CBIStaticList, 'urltest_nodes', _('URLTest nodes'),
			_('List of nodes to test.'));
		for (let i in proxy_nodes)
			so.value(i, proxy_nodes[i]);
		so.depends('node', 'urltest');
		so.validate = function(section_id) {
			let value = this.section.formvalue(section_id, 'urltest_nodes');
			if (section_id && !value.length)
				return _('Expecting: %s').format(_('non-empty value'));

			return true;
		}
		so.modalonly = true;

		so = ss.option(form.Value, 'urltest_url', _('Test URL'),
			_('The URL to test.'));
		so.placeholder = 'https://www.gstatic.com/generate_204';
		so.validate = function(section_id, value) {
			if (section_id && value) {
				try {
					let url = new URL(value);
					if (!url.hostname)
						return _('Expecting: %s').format(_('valid URL'));
				}
				catch(e) {
					return _('Expecting: %s').format(_('valid URL'));
				}
			}

			return true;
		}
		so.depends('node', 'urltest');
		so.modalonly = true;

		so = ss.option(form.Value, 'urltest_interval', _('Test interval'),
			_('The test interval in seconds.'));
		so.datatype = 'uinteger';
		so.placeholder = '300';
		so.validate = function(section_id, value) {
			if (section_id && value) {
				let idle_timeout = this.section.formvalue(section_id, 'idle_timeout') || '1800';
				if (parseInt(value) > parseInt(idle_timeout))
					return _('Test interval must be less or equal than idle timeout.');
			}

			return true;
		}
		so.depends('node', 'urltest');
		so.modalonly = true;

		so = ss.option(form.Value, 'urltest_tolerance', _('Test tolerance'),
			_('The test tolerance in milliseconds.'));
		so.datatype = 'uinteger';
		so.placeholder = '50';
		so.depends('node', 'urltest');
		so.modalonly = true;

		so = ss.option(form.Value, 'urltest_idle_timeout', _('Idle timeout'),
			_('The idle timeout in seconds.'));
		so.datatype = 'uinteger';
		so.placeholder = '1800';
		so.depends('node', 'urltest');
		so.modalonly = true;

		so = ss.option(form.Flag, 'urltest_interrupt_exist_connections', _('Interrupt existing connections'),
			_('Interrupt existing connections when the selected outbound has changed.'));
		so.depends('node', 'urltest');
		so.modalonly = true;
		/* Routing nodes end */

		/* Routing rules start */
		s.tab('routing_rule', _('Routing Rules'));
		o = s.taboption('routing_rule', form.SectionValue, '_routing_rule', form.GridSection, 'routing_rule');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		ss.addremove = true;
		ss.rowcolors = true;
		ss.sortable = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('Routing rule'), _('Add a routing rule'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		ss.renderSectionAdd = L.bind(hp.renderSectionAdd, this, ss);

		ss.tab('field_other', _('Other fields'));
		ss.tab('field_host', _('Host/IP fields'));
		ss.tab('field_port', _('Port fields'));
		ss.tab('fields_process', _('Process fields'));

		so = ss.taboption('field_other', form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'routing_rule', 'label');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		so = ss.taboption('field_other', form.ListValue, 'mode', _('Mode'),
			_('The default rule uses the following matching logic:<br/>' +
			'<code>(domain || domain_suffix || domain_keyword || domain_regex || ip_cidr || ip_is_private)</code> &&<br/>' +
			'<code>(port || port_range)</code> &&<br/>' +
			'<code>(source_ip_cidr || source_ip_is_private)</code> &&<br/>' +
			'<code>(source_port || source_port_range)</code> &&<br/>' +
			'<code>other fields</code>.<br/>' +
			'Additionally, included rule sets can be considered merged rather than as a single rule sub-item.'));
		so.value('default', _('Default'));
		so.default = 'default';
		so.rmempty = false;
		so.readonly = true;

		so = ss.taboption('field_other', form.ListValue, 'ip_version', _('IP version'),
			_('4 or 6. Not limited if empty.'));
		so.value('4', _('IPv4'));
		so.value('6', _('IPv6'));
		so.value('', _('Both'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.MultiValue, 'protocol', _('Protocol'),
			_('Sniffed protocol, see <a target="_blank" href="https://sing-box.sagernet.org/configuration/route/sniff/">Sniff</a> for details.'));
		so.value('bittorrent', _('BitTorrent'));
		so.value('dns', _('DNS'));
		so.value('dtls', _('DTLS'));
		so.value('http', _('HTTP'));
		so.value('quic', _('QUIC'));
		so.value('rdp', _('RDP'));
		so.value('ssh', _('SSH'));
		so.value('stun', _('STUN'));
		so.value('tls', _('TLS'));

		so = ss.taboption('field_other', form.Value, 'client', _('Client'),
			_('Sniffed client type (QUIC client type or SSH client name).'));
		so.value('chromium', _('Chromium / Cronet'));
		so.value('firefox', _('Firefox / uquic firefox'));
		so.value('quic-go', _('quic-go / uquic chrome'));
		so.value('safari', _('Safari / Apple Network API'));
		so.depends('protocol', 'quic');
		so.depends('protocol', 'ssh');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'network', _('Network'));
		so.value('tcp', _('TCP'));
		so.value('udp', _('UDP'));
		so.value('', _('Both'));

		so = ss.taboption('field_other', form.DynamicList, 'user', _('User'),
			_('Match user name.'));
		so.modalonly = true;

		so = ss.taboption('field_other', hp.CBIStaticList, 'rule_set', _('Rule set'),
			_('Match rule set.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			uci.sections(data[0], 'ruleset', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'rule_set_ip_cidr_match_source', _('Rule set IP CIDR as source IP'),
			_('Make IP CIDR in rule set used to match the source IP.'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'invert', _('Invert'),
			_('Invert match result.'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'action', _('Action'));
		so.value('route', _('Route'));
		so.value('route-options', _('Route options'));
		so.value('reject', _('Reject'));
		so.value('resolve', _('Resolve'));
		so.default = 'route';
		so.rmempty = false;
		so.editable = true;

		so = ss.taboption('field_other', form.ListValue, 'outbound', _('Outbound'),
			_('Tag of the target outbound.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('direct-out', _('Direct'));
			uci.sections(data[0], 'routing_node', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.rmempty = false;
		so.depends('action', 'route');
		so.editable = true;

		so = ss.taboption('field_other', form.Value, 'override_address', _('Override address'),
			_('Override the connection destination address.'));
		so.datatype = 'ipaddr';
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'override_port', _('Override port'),
			_('Override the connection destination port.'));
		so.datatype = 'port';
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'udp_disable_domain_unmapping', _('Disable UDP domain unmapping'),
			_('If enabled, for UDP proxy requests addressed to a domain, the original packet address will be sent in the response instead of the mapped domain.'));
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'udp_connect', _('connect UDP connections'),
			_('If enabled, attempts to connect UDP connection to the destination instead of listen.'));
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'udp_timeout', _('UDP timeout'),
			_('Timeout for UDP connections.<br/>Setting a larger value than the UDP timeout in inbounds will have no effect.'));
		so.datatype = 'uinteger';
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'tls_record_fragment', _('TLS record fragment'),
			_('Fragment TLS handshake into multiple TLS records.'));
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'tls_fragment', _('TLS fragment'),
			_('Fragment TLS handshakes. Due to poor performance, try <code>%s</code> first.').format(
				_('TLS record fragment')));
		so.depends('action', 'route');
		so.depends('action', 'route-options');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'tls_fragment_fallback_delay', _('Fragment fallback delay'),
			_('The fallback value in milliseconds used when TLS segmentation cannot automatically determine the wait time.'));
		so.datatype = 'uinteger';
		so.placeholder = '500';
		so.depends('tls_fragment', '1');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'resolve_server', _('DNS server'),
			_('Specifies DNS server tag to use instead of selecting through DNS routing.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('', _('Default'));
			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.depends('action', 'resolve');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'reject_method', _('Method'));
		so.value('default', _('Reply with TCP RST / ICMP port unreachable'));
		so.value('drop', _('Drop packets'));
		so.depends('action', 'reject');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'reject_no_drop', _('Don\'t drop packets'),
			_('<code>%s</code> will be temporarily overwritten to <code>%s</code> after 50 triggers in 30s if not enabled.').format(
			_('Method'), _('Drop packets')));
		so.depends('reject_method', 'default');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'resolve_strategy', _('Resolve strategy'),
			_('Domain strategy for resolving the domain names.'));
		for (let i in hp.dns_strategy)
			so.value(i, hp.dns_strategy[i]);
		so.depends('action', 'resolve');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'resolve_disable_cache', _('Disable DNS cache'),
			_('Disable DNS cache in this query.'));
		so.depends('action', 'resolve');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'resolve_rewrite_ttl', _('Rewrite TTL'),
			_('Rewrite TTL in DNS responses.'));
		so.datatype = 'uinteger';
		so.depends('action', 'resolve');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'resolve_client_subnet', _('EDNS Client subnet'),
			_('Append a <code>edns0-subnet</code> OPT extra record with the specified IP prefix to every query by default.<br/>' +
			'If value is an IP address instead of prefix, <code>/32</code> or <code>/128</code> will be appended automatically.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.depends('action', 'resolve');
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain', _('Domain name'),
			_('Match full domain.'));
		so.datatype = 'hostname';
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_suffix', _('Domain suffix'),
			_('Match domain suffix.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_keyword', _('Domain keyword'),
			_('Match domain using keyword.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_regex', _('Domain regex'),
			_('Match domain using regular expression.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'source_ip_cidr', _('Source IP CIDR'),
			_('Match source IP CIDR.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.modalonly = true;

		so = ss.taboption('field_host', form.Flag, 'source_ip_is_private', _('Match private source IP'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'ip_cidr', _('IP CIDR'),
			_('Match IP CIDR.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.modalonly = true;

		so = ss.taboption('field_host', form.Flag, 'ip_is_private', _('Match private IP'));
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'source_port', _('Source port'),
			_('Match source port.'));
		so.datatype = 'port';
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'source_port_range', _('Source port range'),
			_('Match source port range. Format as START:/:END/START:END.'));
		so.validate = hp.validatePortRange;
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'port', _('Port'),
			_('Match port.'));
		so.datatype = 'port';
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'port_range', _('Port range'),
			_('Match port range. Format as START:/:END/START:END.'));
		so.validate = hp.validatePortRange;
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_name', _('Process name'),
			_('Match process name.'));
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_path', _('Process path'),
			_('Match process path.'));
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_path_regex', _('Process path (regex)'),
			_('Match process path using regular expression.'));
		so.modalonly = true;
		/* Routing rules end */

		/* DNS settings start */
		s.tab('dns', _('DNS Settings'));
		o = s.taboption('dns', form.SectionValue, '_dns', form.NamedSection, 'dns', 'homeproxy');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		so = ss.option(form.ListValue, 'default_strategy', _('Default DNS strategy'),
			_('The DNS strategy for resolving the domain name in the address.'));
		for (let i in hp.dns_strategy)
			so.value(i, hp.dns_strategy[i]);

		so = ss.option(form.ListValue, 'default_server', _('Default DNS server'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.default = 'default-dns';
		so.rmempty = false;

		so = ss.option(form.Flag, 'disable_cache', _('Disable DNS cache'));

		so = ss.option(form.Flag, 'disable_cache_expire', _('Disable cache expire'));
		so.depends('disable_cache', '0');

		so = ss.option(form.Value, 'client_subnet', _('EDNS Client subnet'),
			_('Append a <code>edns0-subnet</code> OPT extra record with the specified IP prefix to every query by default.<br/>' +
			'If value is an IP address instead of prefix, <code>/32</code> or <code>/128</code> will be appended automatically.'));
		so.datatype = 'or(cidr, ipaddr)';

		so = ss.option(form.Flag, 'cache_file_store_dns', _('Store DNS cache'),
			_('Persist the DNS response cache across service restarts.'));
		/* DNS settings end */

		/* DNS servers start */
		s.tab('dns_server', _('DNS Servers'));
		o = s.taboption('dns_server', form.SectionValue, '_dns_server', form.GridSection, 'dns_server');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		ss.addremove = true;
		ss.rowcolors = true;
		ss.sortable = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('DNS server'), _('Add a DNS server'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		ss.renderSectionAdd = L.bind(hp.renderSectionAdd, this, ss);

		so = ss.option(form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'dns_server', 'label');
		so.modalonly = true;

		so = ss.option(form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		so = ss.option(form.ListValue, 'type', _('Type'));
		so.value('udp', _('UDP'));
		so.value('tcp', _('TCP'));
		so.value('tls', _('TLS'));
		so.value('https', _('HTTPS'));
		so.value('h3', _('HTTP/3'));
		so.value('quic', _('QUIC'));
		so.default = 'udp';
		so.rmempty = false;

		so = ss.option(form.Value, 'server', _('Address'),
			_('The address of the dns server.'));
		so.datatype = 'or(hostname, ipaddr)';
		so.rmempty = false;

		so = ss.option(form.Value, 'server_port', _('Port'),
			_('The port of the DNS server.'));
		so.placeholder = 'auto';
		so.datatype = 'port';

		so = ss.option(form.Value, 'path', _('Path'),
			_('The path of the DNS server.'));
		so.placeholder = '/dns-query';
		so.depends('type', 'https');
		so.depends('type', 'h3');
		so.modalonly = true;

		so = ss.option(form.DynamicList, 'headers', _('Headers'),
			_('Additional headers to be sent to the DNS server.'));
		so.depends('type', 'https');
		so.depends('type', 'h3');
		so.modalonly = true;

		so = ss.option(form.Value, 'tls_sni', _('TLS SNI'),
			_('Used to verify the hostname on the returned certificates.'));
		so.depends('type', 'tls');
		so.depends('type', 'https');
		so.depends('type', 'h3');
		so.depends('type', 'quic');
		so.modalonly = true;

		so = ss.option(form.ListValue, 'address_resolver', _('Address resolver'),
			_('Tag of a another server to resolve the domain name in the address. Required if address contains domain.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('', _('None'));
			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res['.name'] !== section_id && res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.validate = function(section_id, value) {
			if (section_id && value) {
				let conflict = false;
				uci.sections(data[0], 'dns_server', (res) => {
					if (res['.name'] !== section_id)
						if (res.address_resolver === section_id && res['.name'] == value)
							conflict = true;
				});
				if (conflict)
					return _('Recursive resolver detected!');
			}

			return true;
		}
		so.modalonly = true;

		so = ss.option(form.ListValue, 'address_strategy', _('Address strategy'),
			_('The domain strategy for resolving the domain name in the address.'));
		for (let i in hp.dns_strategy)
			so.value(i, hp.dns_strategy[i]);
		so.depends({'address_resolver': '', '!reverse': true});
		so.modalonly = true;

		so = ss.option(form.ListValue, 'outbound', _('Outbound'),
			_('Tag of an outbound for connecting to the dns server.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('direct-out', _('Direct'));
			uci.sections(data[0], 'routing_node', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.default = 'direct-out';
		so.rmempty = false;
		so.editable = true;
		/* DNS servers end */

		/* DNS rules start */
		s.tab('dns_rule', _('DNS Rules'));
		o = s.taboption('dns_rule', form.SectionValue, '_dns_rule', form.GridSection, 'dns_rule');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		ss.addremove = true;
		ss.rowcolors = true;
		ss.sortable = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('DNS rule'), _('Add a DNS rule'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		ss.renderSectionAdd = L.bind(hp.renderSectionAdd, this, ss);

		ss.tab('field_other', _('Other fields'));
		ss.tab('field_host', _('Host/IP fields'));
		ss.tab('field_port', _('Port fields'));
		ss.tab('fields_process', _('Process fields'));

		so = ss.taboption('field_other', form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'dns_rule', 'label');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		so = ss.taboption('field_other', form.ListValue, 'mode', _('Mode'),
			_('The default rule uses the following matching logic:<br/>' +
			'<code>(domain || domain_suffix || domain_keyword || domain_regex)</code> &&<br/>' +
			'<code>(port || port_range)</code> &&<br/>' +
			'<code>(source_ip_cidr || source_ip_is_private)</code> &&<br/>' +
			'<code>(source_port || source_port_range)</code> &&<br/>' +
			'<code>other fields</code>.<br/>' +
			'Additionally, included rule sets can be considered merged rather than as a single rule sub-item.'));
		so.value('default', _('Default'));
		so.default = 'default';
		so.rmempty = false;
		so.readonly = true;
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'ip_version', _('IP version'));
		so.value('4', _('IPv4'));
		so.value('6', _('IPv6'));
		so.value('', _('Both'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.DynamicList, 'query_type', _('Query type'),
			_('Match query type.'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'network', _('Network'));
		so.value('tcp', _('TCP'));
		so.value('udp', _('UDP'));
		so.value('', _('Both'));

		so = ss.taboption('field_other', form.MultiValue, 'protocol', _('Protocol'),
			_('Sniffed protocol, see <a target="_blank" href="https://sing-box.sagernet.org/configuration/route/sniff/">Sniff</a> for details.'));
		so.value('bittorrent', _('BitTorrent'));
		so.value('dtls', _('DTLS'));
		so.value('http', _('HTTP'));
		so.value('quic', _('QUIC'));
		so.value('rdp', _('RDP'));
		so.value('ssh', _('SSH'));
		so.value('stun', _('STUN'));
		so.value('tls', _('TLS'));

		so = ss.taboption('field_other', form.DynamicList, 'user', _('User'),
			_('Match user name.'));
		so.modalonly = true;

		so = ss.taboption('field_other', hp.CBIStaticList, 'rule_set', _('Rule set'),
			_('Match rule set.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			uci.sections(data[0], 'ruleset', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'rule_set_ip_cidr_match_source', _('Rule set IP CIDR as source IP'),
			_('Make IP CIDR in rule sets match the source IP.'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'invert', _('Invert'),
			_('Invert match result.'));
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'action', _('Action'));
		so.value('route', _('Route'));
		so.value('reject', _('Reject'));
		so.value('predefined', _('Predefined'));
		so.default = 'route';
		so.rmempty = false;
		so.editable = true;

		so = ss.taboption('field_other', form.ListValue, 'server', _('Server'),
			_('Tag of the target dns server.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('default-dns', _('Default DNS (issued by WAN)'));
			this.value('system-dns', _('System DNS'));
			uci.sections(data[0], 'dns_server', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.rmempty = false;
		so.editable = true;
		so.depends('action', 'route');

		so = ss.taboption('field_other', form.Flag, 'dns_disable_cache', _('Disable dns cache'),
			_('Disable cache and save cache in this query.'));
		so.depends('action', 'route');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'rewrite_ttl', _('Rewrite TTL'),
			_('Rewrite TTL in DNS responses.'));
		so.datatype = 'uinteger';
		so.depends('action', 'route');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Value, 'client_subnet', _('EDNS Client subnet'),
			_('Append a <code>edns0-subnet</code> OPT extra record with the specified IP prefix to every query by default.<br/>' +
			'If value is an IP address instead of prefix, <code>/32</code> or <code>/128</code> will be appended automatically.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.depends('action', 'route');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'reject_method', _('Method'));
		so.value('default', _('Reply with REFUSED'));
		so.value('drop', _('Drop requests'));
		so.default = 'default';
		so.depends('action', 'reject');
		so.modalonly = true;

		so = ss.taboption('field_other', form.Flag, 'reject_no_drop', _('Don\'t drop requests'),
			_('<code>%s</code> will be temporarily overwritten to <code>%s</code> after 50 triggers in 30s if not enabled.').format(
				_('Method'), _('Drop requests')));
		so.depends('reject_method', 'default');
		so.modalonly = true;

		so = ss.taboption('field_other', form.ListValue, 'predefined_rcode', _('RCode'),
			_('The response code.'));
		so.value('NOERROR');
		so.value('FORMERR');
		so.value('SERVFAIL');
		so.value('NXDOMAIN');
		so.value('NOTIMP');
		so.value('REFUSED');
		so.default = 'NOERROR';
		so.depends('action', 'predefined');
		so.modalonly = true;

		so = ss.taboption('field_other', form.DynamicList, 'predefined_answer', _('Answer'),
			_('List of text DNS record to respond as answers.'));
		so.depends('action', 'predefined');
		so.modalonly = true;

		so = ss.taboption('field_other', form.DynamicList, 'predefined_ns', _('NS'),
			_('List of text DNS record to respond as name servers.'));
		so.depends('action', 'predefined');
		so.modalonly = true;

		so = ss.taboption('field_other', form.DynamicList, 'predefined_extra', _('Extra records'),
			_('List of text DNS record to respond as extra records.'));
		so.depends('action', 'predefined');
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain', _('Domain name'),
			_('Match full domain.'));
		so.datatype = 'hostname';
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_suffix', _('Domain suffix'),
			_('Match domain suffix.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_keyword', _('Domain keyword'),
			_('Match domain using keyword.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'domain_regex', _('Domain regex'),
			_('Match domain using regular expression.'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'source_ip_cidr', _('Source IP CIDR'),
			_('Match source IP CIDR.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.modalonly = true;

		so = ss.taboption('field_host', form.Flag, 'source_ip_is_private', _('Match private source IP'));
		so.modalonly = true;

		so = ss.taboption('field_host', form.DynamicList, 'ip_cidr', _('IP CIDR'),
			_('Match IP CIDR with query response. Current rule will be skipped if not match.'));
		so.datatype = 'or(cidr, ipaddr)';
		so.modalonly = true;

		so = ss.taboption('field_host', form.Flag, 'ip_is_private', _('Match private IP'),
			_('Match private IP with query response.'));
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'source_port', _('Source port'),
			_('Match source port.'));
		so.datatype = 'port';
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'source_port_range', _('Source port range'),
			_('Match source port range. Format as START:/:END/START:END.'));
		so.validate = hp.validatePortRange;
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'port', _('Port'),
			_('Match port.'));
		so.datatype = 'port';
		so.modalonly = true;

		so = ss.taboption('field_port', form.DynamicList, 'port_range', _('Port range'),
			_('Match port range. Format as START:/:END/START:END.'));
		so.validate = hp.validatePortRange;
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_name', _('Process name'),
			_('Match process name.'));
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_path', _('Process path'),
			_('Match process path.'));
		so.modalonly = true;

		so = ss.taboption('fields_process', form.DynamicList, 'process_path_regex', _('Process path (regex)'),
			_('Match process path using regular expression.'));
		so.modalonly = true;
		/* DNS rules end */
		/* Custom routing settings end */

		/* Rule set settings start */
		s.tab('ruleset', _('Rule Set'));
		o = s.taboption('ruleset', form.SectionValue, '_ruleset', form.GridSection, 'ruleset');
		o.depends('routing_mode', 'custom');

		ss = o.subsection;
		ss.addremove = true;
		ss.rowcolors = true;
		ss.sortable = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('Rule set'), _('Add a rule set'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		ss.renderSectionAdd = L.bind(hp.renderSectionAdd, this, ss);

		so = ss.option(form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'ruleset', 'label');
		so.modalonly = true;

		so = ss.option(form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		so = ss.option(form.ListValue, 'type', _('Type'));
		so.value('local', _('Local'));
		so.value('remote', _('Remote'));
		so.default = 'remote';
		so.rmempty = false;

		so = ss.option(form.ListValue, 'format', _('Format'));
		so.value('binary', _('Binary file'));
		so.value('source', _('Source file'));
		so.default = 'binary';
		so.rmempty = false;

		so = ss.option(form.Value, 'path', _('Path'));
		so.datatype = 'file';
		so.placeholder = '/etc/homeproxy/ruleset/example.json';
		so.rmempty = false;
		so.depends('type', 'local');
		so.modalonly = true;

		so = ss.option(form.Value, 'url', _('Rule set URL'));
		so.validate = function(section_id, value) {
			if (section_id) {
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));

				try {
					let url = new URL(value);
					if (!url.hostname)
						return _('Expecting: %s').format(_('valid URL'));
				}
				catch(e) {
					return _('Expecting: %s').format(_('valid URL'));
				}
			}

			return true;
		}
		so.rmempty = false;
		so.depends('type', 'remote');
		so.modalonly = true;

		so = ss.option(form.ListValue, 'outbound', _('Outbound'),
			_('Tag of the outbound to download rule set.'));
		so.load = function(section_id) {
			delete this.keylist;
			delete this.vallist;

			this.value('', _('Default'));
			this.value('direct-out', _('Direct'));
			uci.sections(data[0], 'routing_node', (res) => {
				if (res.enabled === '1')
					this.value(res['.name'], res.label);
			});

			return this.super('load', section_id);
		}
		so.depends('type', 'remote');

		so = ss.option(form.Value, 'update_interval', _('Update interval'),
			_('Update interval of rule set.'));
		so.placeholder = '1d';
		so.depends('type', 'remote');
		/* Rule set settings end */

		/* Rule split settings start */
		s.tab('split', _('Rule split'));

		const splitPresets = [
			['google', 'Google'], ['openai', 'OpenAI'], ['youtube', 'YouTube'],
			['telegram', 'Telegram'], ['github', 'GitHub'], ['microsoft', 'Microsoft'],
			['apple', 'Apple'], ['netflix', 'Netflix'], ['google-gemini', 'Gemini'],
			['anthropic', 'Claude'], ['twitter-x', 'Twitter/X'],
			['xai', 'Grok']
		];
		const splitStrategyLabels = {
			urltest: _('Automatic test (URLTest)'),
			fallback: _('Failover (Fallback)'),
			select: _('Manual selection (Select)'),
			direct: _('Direct (Direct)'),
			reject: _('Reject (Reject)')
		};
		/* A proxy-class rule whose exit was deleted is inert and
		 * falls back to the main strategy; flag it in the row. */
		const splitExitDeleted = (res) => {
			const strategy = res.strategy || 'urltest';
			if (strategy === 'direct' || strategy === 'reject')
				return false;
			if (strategy === 'select')
				return !proxy_nodes[res.select_node];
			const entries = Array.isArray(res.nodes) ? res.nodes :
				(res.nodes ? [res.nodes] : []);
			return !expandEntries(entries).length;
		};
		/* Row status: saved strategy plus the rule group's real
		 * current node from the Clash API (shared poll), with the
		 * reuse-delay cache value. Disabled rules and a stopped
		 * service show NOT RUNNING. */
		const paintSplitStatus = (el, section_id) => {
			const res = uci.get(data[0], section_id) || {};
			const strategy = res.strategy || 'urltest';
			el.replaceChildren();
			el.style.display = 'flex';
			el.style.alignItems = 'center';
			el.style.maxWidth = '100%';
			const text = E('span');
			text.style.flex = '1 1 auto';
			text.style.minWidth = '0';
			text.style.overflow = 'hidden';
			text.style.textOverflow = 'ellipsis';
			text.style.whiteSpace = 'nowrap';
			el.appendChild(text);
			if (res.enabled !== '1' || runningServiceState === false) {
				text.textContent = _('NOT RUNNING');
				text.style.color = 'var(--text-color-medium, gray)';
				el.title = text.textContent;
				return;
			}
			if (splitExitDeleted(res)) {
				text.textContent = _('Exit deleted');
				text.style.color = 'var(--error-color, #d9534f)';
				el.title = text.textContent;
				return;
			}
			if (strategy === 'direct' || strategy === 'reject') {
				text.textContent = splitStrategyLabels[strategy];
				el.title = text.textContent;
				return;
			}
			const nodeId = strategy === 'select' ? res.select_node :
				splitCurrents['split-' + section_id + '-out'];
			text.textContent = '%s · %s'.format(
				splitStrategyLabels[strategy] || strategy,
				(nodeId && proxy_nodes[nodeId]) || '—');
			rehydrateOutboundDelayState();
			const delay = nodeId ? outboundDelayState.results[nodeId] : null;
			const badge = E('span', {},
				(delay == null ? _('Not tested') :
				(delay < 0 ? _('Timeout') : delay + ' ms')) + (nodeId ? ' ●' : ''));
			badge.style.flex = '0 0 auto';
			badge.style.marginLeft = '0.5em';
			badge.style.fontVariantNumeric = 'tabular-nums';
			badge.title = nodeId ? _('Currently in use') : '';
			badge.style.color = delay == null ? 'inherit' :
				(delay < 0 ? 'var(--error-color, #d9534f)' :
				(delay > 500 ? 'var(--warning-color, #e67e22)' :
				'var(--success-color, #2e8b57)'));
			el.appendChild(badge);
			el.title = text.textContent + ' · ' + badge.textContent;
		};
		const paintAllSplitRows = () => {
			document.querySelectorAll('.homeproxy-split-status').forEach((el) =>
				paintSplitStatus(el, el.getAttribute('data-section')));
		};
		runningListRepainters['split-rows'] = paintAllSplitRows;

		o = s.taboption('split', form.DummyValue, '_split_hint');
		o.renderWidget = function() {
			return E('div', { 'class': 'cbi-value-description' },
				_('By default, or when a rule is disabled, proxied traffic uses the main node strategy. When a rule is enabled, matching traffic uses that rule\'s exit. Direct suits precise bypass for domestic/local services; Reject can block ad and tracking domains. Rules are matched from top to bottom; earlier rules take priority, and dragging changes the order.'));
		};

		o = s.taboption('split', form.DummyValue, '_split_custom_hint');
		o.depends('routing_mode', 'custom');
		o.renderWidget = function() {
			return E('div', { 'class': 'cbi-value-description' },
				_('Custom routing is active; rule split does not take effect.'));
		};

		o = s.taboption('split', form.SectionValue, '_split', form.GridSection, 'routing_split_rule');
		ss = o.subsection;
		ss.addremove = true;
		ss.sortable = true;
		ss.rowcolors = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('Split rule'), _('Add a split rule'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		/* Quick add: pick a preset category or create a custom rule;
		 * the edit modal opens with the preset prefilled. */
		ss.renderSectionAdd = function() {
			const section = this;
			/* New-rule box as before PR #45: Custom rule is the
			 * default choice, presets below it. The explicit
			 * preset choice is enforced in the edit modal, not
			 * here. Labels need not be unique, so adding the
			 * same preset twice is allowed. */
			const presetEl = E('select', { 'class': 'cbi-input-select' },
				[ E('option', { 'value': '' }, _('Custom rule')) ].concat(
					splitPresets.map(([value, label]) =>
						E('option', { 'value': value }, label))));
			const addBtn = E('button', {
				'class': 'cbi-button cbi-button-add',
				'type': 'button',
				'click': (ev) => {
					ev.preventDefault();
					const preset = presetEl.value;
					/* Preset mode locks the label to the preset
					 * name; custom rules keep the typed label. */
					const label = preset ?
						splitPresets.find(([v]) => v === preset)[1] : _('New rule');
					let sid;
					do {
						sid = 'split_' + hp.calcStringMD5(label + Date.now() + Math.random()).slice(0, 16);
					} while (uci.get(data[0], sid));
					try {
						/* The preset ListValue renders with its
						 * placeholder selected before the values
						 * below land; sync the dropdown to the
						 * chosen preset after handleAdd opens it. */
						const result = section.handleAdd(ev, sid);
						uci.set(data[0], sid, 'label', label);
						uci.set(data[0], sid, 'enabled', '1');
						uci.set(data[0], sid, 'match_type', preset ? 'preset' : 'custom_domain');
						if (preset)
							uci.set(data[0], sid, 'preset', preset);
						uci.set(data[0], sid, 'strategy', 'urltest');
						if (preset) {
							let tries = 0;
							const syncPreset = () => {
								const sel = Array.from(
									document.querySelectorAll('select')).find((el) =>
										el.id.includes(sid) && el.id.includes('preset'));
								if (sel) {
									if (sel.value !== preset) {
										sel.value = preset;
										sel.dispatchEvent(new Event('change', { bubbles: true }));
									}
									return;
								}
								if (++tries < 40)
									setTimeout(syncPreset, 50);
							};
							syncPreset();
						}
						Promise.resolve(result).catch((err) => {
							ui.addNotification(null, E('p',
								_('Failed to add rule: %s').format(err?.message || err)));
						});
					} catch (err) {
						ui.addNotification(null, E('p',
							_('Failed to add rule: %s').format(err?.message || err)));
					}
				}
			}, [ _('Add') ]);
			return E('div', { 'class': 'cbi-section-create' }, [
				E('div', {}, presetEl), addBtn
			]);
		};

		so = ss.option(form.Flag, 'enabled', _('Enable'));
		so.default = so.enabled;
		so.rmempty = false;
		so.editable = true;

		/* Label stays readonly text in the grid (pre-PR #46
		 * layout); editable=true would render a second input in
		 * the table beside the modal clone, and the main form
		 * parse of that stale table input overwrites the modal
		 * edit on Save & Apply. forcewrite makes the modal save
		 * always land label/preset even if cfgvalue is stale.
		 * In preset mode the label is locked to the preset
		 * name (greyed, read-only) and follows preset changes,
		 * so what is shown is what takes effect; switching the
		 * match type to custom domains / remote rule set makes
		 * it editable again. Labels need not be unique. */
		const splitPresetLabel = (preset) => {
			const found = splitPresets.find(([v]) => v === preset);
			return found ? found[1] : null;
		};
		so = ss.option(form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.rmempty = false;
		so.forcewrite = true;
		so.validate = function(section_id, value) {
			if (!value)
				return _('Expecting: %s').format(_('non-empty value'));
			return true;
		};
		so.write = function(section_id, value) {
			const matchType = this.section.formvalue(section_id, 'match_type');
			const presetLabel = splitPresetLabel(
				this.section.formvalue(section_id, 'preset'));
			uci.set(data[0], section_id, 'label',
				(matchType === 'preset' && presetLabel) ? presetLabel : value);
		};
		so.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = form.Value.prototype.renderWidget.apply(this, arguments);
			const input = widget.tagName === 'INPUT' ? widget :
				widget.querySelector('input');
			if (!input)
				return widget;
			const syncLabelLock = () => {
				const matchEl = document.getElementById(
					'cbid.' + data[0] + '.' + section_id + '.match_type');
				const presetEl = document.getElementById(
					'cbid.' + data[0] + '.' + section_id + '.preset');
				const matchType = matchEl ? matchEl.value :
					(uci.get(data[0], section_id, 'match_type') || 'preset');
				const preset = presetEl ? presetEl.value :
					uci.get(data[0], section_id, 'preset');
				const presetLabel = splitPresetLabel(preset);
				/* The modal may contain a cloned label input
				 * distinct from this widget's input; lock both. */
				const labelEl = document.getElementById(
					'cbid.' + data[0] + '.' + section_id + '.label');
				[ input, labelEl ].forEach((el) => {
					if (!el)
						return;
					if (matchType === 'preset') {
						if (presetLabel)
							el.value = presetLabel;
						el.readOnly = true;
						el.disabled = true;
						el.style.opacity = '0.6';
					}
					else {
						el.readOnly = false;
						el.disabled = false;
						el.style.opacity = '';
					}
				});
				return { matchEl, presetEl };
			};
			/* Lock immediately in preset mode (the default for
			 * new rules) so the label is never editable before
			 * the match/preset widgets render. */
			if ((uci.get(data[0], section_id, 'match_type') || 'preset') === 'preset') {
				input.readOnly = true;
				input.disabled = true;
				input.style.opacity = '0.6';
			}
			syncLabelLock();
			/* Match type / preset widgets render after the label,
			 * and the GridSection modal clone can drop the
			 * disabled state set above (new rules showed an
			 * editable, non-greyed label). Re-apply the lock
			 * periodically while the input exists so the modal
			 * initial state is greyed in preset mode; switching
			 * to custom domains / remote rule set unlocks it. */
			let attached = false;
			const attach = () => {
				const { matchEl, presetEl } = syncLabelLock();
				if (!attached && matchEl && presetEl) {
					attached = true;
					matchEl.addEventListener('change', syncLabelLock);
					presetEl.addEventListener('change', syncLabelLock);
				}
				if (input.isConnected || !attached)
					setTimeout(attach, 100);
			};
			attach();
			return widget;
		};

		so = ss.option(form.DummyValue, '_split_status', _('Strategy · Exit'));
		/* GridSection only calls renderWidget for editable columns;
		 * without this the cell falls back to the empty cfgvalue
		 * and shows "None". */
		so.editable = true;
		so.modalonly = false;
		so.cfgvalue = function(section_id) {
			const res = uci.get(data[0], section_id) || {};
			if (res.enabled !== '1')
				return _('NOT RUNNING');
			const strategy = res.strategy || 'urltest';
			if (strategy === 'direct' || strategy === 'reject')
				return splitStrategyLabels[strategy];
			if (splitExitDeleted(res))
				return _('Exit deleted');
			const nodeId = strategy === 'select' ? res.select_node :
				splitCurrents['split-' + section_id + '-out'];
			return '%s · %s'.format(splitStrategyLabels[strategy] || strategy,
				(nodeId && proxy_nodes[nodeId]) || '—');
		};
		so.renderWidget = function(section_id) {
			const el = E('span', {
				'class': 'homeproxy-split-status',
				'data-section': section_id
			});
			paintSplitStatus(el, section_id);
			return el;
		};

		so = ss.option(form.ListValue, 'match_type', _('Match type'));
		so.value('preset', _('Preset category'));
		so.value('custom_domain', _('Custom domains'));
		so.value('remote_ruleset', _('Remote rule set'));
		so.default = 'preset';
		so.modalonly = true;
		so.rmempty = false;

		so = ss.option(form.ListValue, 'preset', _('Preset category'));
		/* No placeholder: the label is locked to the preset
		 * name in preset mode, so the shown name always matches
		 * the effective preset and cannot be picked by mistake. */
		splitPresets.forEach(([value, label]) => so.value(value, label));
		so.default = splitPresets[0][0];
		/* Stored preset values are the generator values
		 * (google-gemini/anthropic/xai/twitter-x); map legacy
		 * display-name values so old rules echo correctly
		 * instead of falling back to the first option. */
		const splitPresetValue = (value) => ({
			gemini: 'google-gemini', claude: 'anthropic',
			grok: 'xai', twitter: 'twitter-x', x: 'twitter-x'
		}[value] || value);
		so.cfgvalue = function(section_id) {
			const value = splitPresetValue(
				form.ListValue.prototype.cfgvalue.call(this, section_id));
			return splitPresetLabel(value) ? value : splitPresets[0][0];
		};
		/* GridSection modal cloning can render the select at
		 * its default (Google) before cfgvalue is applied;
		 * force the stored value after render. */
		so.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = form.ListValue.prototype.renderWidget.apply(this, arguments);
			const sel = widget.tagName === 'SELECT' ? widget :
				widget.querySelector('select');
			const value = splitPresetValue(
				uci.get(data[0], section_id, 'preset') || cfgvalue);
			if (sel && splitPresetLabel(value))
				sel.value = value;
			return widget;
		};
		so.write = function(section_id, value) {
			uci.set(data[0], section_id, 'preset', value);
		};
		so.depends('match_type', 'preset');
		so.modalonly = true;
		so.rmempty = false;
		so.forcewrite = true;

		so = ss.option(form.DynamicList, 'domain_suffix', _('Domain suffix'),
			_('One domain suffix per entry, e.g. example.com.'));
		so.depends('match_type', 'custom_domain');
		so.modalonly = true;

		so = ss.option(form.Value, 'ruleset_url', _('Rule set URL'),
			_('Remote .srs rule set URL.'));
		so.depends('match_type', 'remote_ruleset');
		so.modalonly = true;
		so.placeholder = 'https://example.com/ruleset.srs';

		so = ss.option(form.ListValue, 'strategy', _('Exit strategy'));
		so.value('urltest', splitStrategyLabels.urltest);
		if (features.version?.includes('-extended-'))
			so.value('fallback', splitStrategyLabels.fallback);
		so.value('select', splitStrategyLabels.select);
		so.value('direct', splitStrategyLabels.direct);
		so.value('reject', splitStrategyLabels.reject);
		so.default = 'urltest';
		so.modalonly = true;
		so.rmempty = false;
		const splitStrategyOption = so;

		so = ss.option(form.ListValue, 'select_node', _('Node selection'));
		for (let i in proxy_nodes)
			so.value(i, proxy_nodes[i]);
		so.depends('strategy', 'select');
		so.modalonly = true;
		so.rmempty = false;
		const splitSelectOption = so;

		/* Per-rule node selection, same mutual exclusion and
		 * selection-only (no drag) behaviour as the main strategy. */
		const splitSelection = { widget: null, entries: [], enforcing: false };
		so = ss.option(hp.CBIStaticList, 'nodes', _('Node selection'),
			_('Pick one node group, or individual nodes (mutually exclusive).'));
		node_groups.forEach((group) => {
			so.value('group:' + group.id, _('Node group · %s').format(group.label));
		});
		for (let i in proxy_nodes)
			so.value(i, proxy_nodes[i]);
		so.depends('strategy', 'urltest');
		so.depends('strategy', 'fallback');
		so.modalonly = true;
		so.rmempty = false;
		so.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = hp.CBIStaticList.prototype.renderWidget.apply(this, arguments);
			splitSelection.widget = widget;
			['dragstart', 'dragenter', 'dragover', 'drop'].forEach((type) => {
				widget.addEventListener(type, (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
				}, true);
			});
			['touchstart', 'touchmove', 'touchend', 'touchcancel'].forEach((type) => {
				widget.addEventListener(type, (ev) => {
					if (ev.target.closest('.item'))
						ev.stopPropagation();
				}, true);
			});
			const entries = () => Array.from(
				widget.querySelectorAll('.item input[type="hidden"]')).map((input) => input.value);
			splitSelection.entries = entries();
			let prevEntries = entries();
			const decorate = () => {
				const selected = entries();
				widget.querySelectorAll('.add-item ul > li[data-value]').forEach((li) => {
					if (selected.includes(li.getAttribute('data-value')))
						li.setAttribute('unselectable', '');
					else
						li.removeAttribute('unselectable');
				});
				widget.querySelectorAll('.item').forEach((item) => {
					item.draggable = false;
					item.removeAttribute('draggable');
					const input = item.querySelector('input[type="hidden"]');
					const label = item.querySelector('span');
					if (!input || !label || !input.value.startsWith('group:'))
						return;
					const group = node_groups.find((g) => g.id === input.value.slice(6));
					let count = item.querySelector('.homeproxy-group-count');
					if (!count) {
						count = E('span', { 'class': 'homeproxy-group-count' });
						count.style.flex = '0 0 auto';
						count.style.marginRight = '1.8em';
						item.insertBefore(count, input);
					}
					count.textContent = _('%d nodes').format(group?.nodes.length || 0);
					item.style.display = 'flex';
					item.style.alignItems = 'center';
					label.style.flex = '1 1 auto';
					label.style.minWidth = '0';
					label.style.overflow = 'hidden';
					label.style.textOverflow = 'ellipsis';
					label.style.whiteSpace = 'nowrap';
				});
			};
			widget.addEventListener('cbi-dynlist-change', () => {
				if (!splitSelection.enforcing) {
					const current = entries();
					const added = current.filter((v) => !prevEntries.includes(v));
					let keep = null;
					if (added.some((v) => v.startsWith('group:')))
						keep = added.find((v) => v.startsWith('group:'));
					else if (added.length && current.some((v) => v.startsWith('group:')))
						keep = added;
					if (keep !== null) {
						splitSelection.enforcing = true;
						widget.querySelectorAll('.item').forEach((item) => {
							const value = item.querySelector('input[type="hidden"]')?.value;
							const keepItem = Array.isArray(keep) ?
								!value?.startsWith('group:') : value === keep;
							if (!keepItem)
								item.remove();
						});
						widget.dispatchEvent(new Event('cbi-dynlist-change', { bubbles: true }));
						splitSelection.enforcing = false;
					}
					prevEntries = entries();
				}
				splitSelection.entries = entries();
				decorate();
				splitSelection.repaint?.();
			});
			decorate();
			return widget;
		};

		/* Running list inside the edit modal: actual nodes with
		 * cached reuse delays, drag to reorder (syncs the
		 * selection order or the group order, like the main list). */
		so = ss.option(form.DummyValue, '_split_running_list', _('Running list'),
			_('Actual nodes in use order. Drag to reorder; Fallback prefers the topmost node. Takes effect after Save & Apply.'));
		so.depends('strategy', 'urltest');
		so.depends('strategy', 'fallback');
		so.depends('strategy', 'select');
		so.modalonly = true;
		so.renderWidget = function(section_id) {
			const box = E('div', { 'class': 'homeproxy-running-list' });
			box.style.width = '100%';
			box.style.maxWidth = '36em';
			box.style.boxSizing = 'border-box';
			let draggingRow = null;
			const currentEntries = () => {
				if (splitSelection.widget?.isConnected)
					return Array.from(splitSelection.widget.querySelectorAll(
						'.item input[type="hidden"]')).map((input) => input.value);
				const stored = uci.get(data[0], section_id, 'nodes');
				return Array.isArray(stored) ? stored : (stored ? [stored] : []);
			};
			const runningIds = () => {
				let strategy = null;
				try { strategy = splitStrategyOption.formvalue(section_id); } catch (e) {}
				strategy = strategy || uci.get(data[0], section_id, 'strategy') || 'urltest';
				if (strategy === 'select') {
					let id = null;
					try { id = splitSelectOption.formvalue(section_id); } catch (e) {}
					id = id || uci.get(data[0], section_id, 'select_node');
					return proxy_nodes[id] ? [id] : [];
				}
				return expandEntries(currentEntries());
			};
			const syncOrder = () => {
				const order = Array.from(box.querySelectorAll('.homeproxy-running-node'))
					.map((row) => row.getAttribute('data-node'));
				const entriesNow = currentEntries();
				const groupEntry = entriesNow.find((v) =>
					typeof v === 'string' && v.startsWith('group:'));
				if (groupEntry) {
					const group = node_groups.find((g) => g.id === groupEntry.slice(6));
					if (group) {
						group.nodes = order;
						uci.set('homeproxy', group.id, 'nodes', order);
					}
					return;
				}
				const widget = splitSelection.widget;
				if (!widget)
					return;
				const items = {};
				widget.querySelectorAll('.item').forEach((item) => {
					const value = item.querySelector('input[type="hidden"]')?.value;
					if (value)
						items[value] = item;
				});
				const addItem = widget.querySelector('.add-item');
				order.forEach((id) => {
					if (items[id])
						widget.insertBefore(items[id], addItem);
				});
				splitSelection.entries = currentEntries();
				splitSelection.enforcing = true;
				widget.dispatchEvent(new Event('cbi-dynlist-change', { bubbles: true }));
				splitSelection.enforcing = false;
			};
			const makeRow = (id, draggable) => {
				const label = E('span', { 'class': 'homeproxy-running-label' }, proxy_nodes[id]);
				const badge = E('span', { 'class': 'homeproxy-node-delay' }, _('Not tested'));
				const children = [];
				if (draggable) {
					const handle = E('span', {
						'class': 'homeproxy-drag-handle',
						'title': _('Drag to reorder')
					}, '≡');
					handle.style.flex = '0 0 auto';
					handle.style.cursor = 'grab';
					handle.style.padding = '0 0.3em';
					children.push(handle);
				}
				children.push(label, badge);
				const row = E('div', {
					'class': 'homeproxy-running-node',
					'data-node': id,
					'draggable': draggable ? true : null
				}, children);
				row.style.padding = '0.2em 0.5em';
				row.style.margin = '0.15em 0';
				row.style.border = '1px solid var(--border-color-medium, rgba(128,128,128,0.35))';
				row.style.borderRadius = '0.25em';
				if (!draggable)
					return row;
				row.addEventListener('dragstart', (ev) => {
					ev.stopPropagation();
					draggingRow = row;
					row.classList.add('dragging');
					ev.dataTransfer?.setData('text/plain', id);
					if (ev.dataTransfer)
						ev.dataTransfer.effectAllowed = 'move';
				});
				row.addEventListener('dragend', (ev) => {
					ev.stopPropagation();
					row.classList.remove('dragging');
					draggingRow = null;
					syncOrder();
					update();
				});
				row.addEventListener('dragover', (ev) => {
					if (!draggingRow || draggingRow === row || draggingRow.parentNode !== box)
						return;
					ev.preventDefault();
					ev.stopPropagation();
					const rect = row.getBoundingClientRect();
					const after = ev.clientY > rect.top + rect.height / 2;
					box.insertBefore(draggingRow, after ? row.nextSibling : row);
				});
				row.addEventListener('drop', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
				row.addEventListener('touchstart', () => {
					draggingRow = row;
					row.classList.add('dragging');
				}, { passive: true });
				row.addEventListener('touchmove', (ev) => {
					if (draggingRow !== row)
						return;
					const touch = ev.touches[0];
					const target = Array.from(box.querySelectorAll('.homeproxy-running-node'))
						.find((el) => {
							const rect = el.getBoundingClientRect();
							return touch.clientY > rect.top && touch.clientY < rect.bottom;
						});
					if (target && target !== row) {
						const rect = target.getBoundingClientRect();
						const after = touch.clientY > rect.top + rect.height / 2;
						box.insertBefore(row, after ? target.nextSibling : target);
					}
					ev.preventDefault();
				}, { passive: false });
				row.addEventListener('touchcancel', () => {
					row.classList.remove('dragging');
					if (draggingRow === row)
						draggingRow = null;
					update();
				});
				row.addEventListener('touchend', () => {
					if (draggingRow !== row)
						return;
					row.classList.remove('dragging');
					draggingRow = null;
					syncOrder();
					update();
				});
				return row;
			};
			const update = () => {
				rehydrateOutboundDelayState();
				if (draggingRow && !draggingRow.isConnected)
					draggingRow = null;
				if (!draggingRow) {
					const ids = runningIds();
					let strategy = null;
					try { strategy = splitStrategyOption.formvalue(section_id); } catch (e) {}
					const draggable = strategy !== 'select' && ids.length > 1;
					box.replaceChildren();
					if (!ids.length)
						box.appendChild(E('div', { 'class': 'homeproxy-running-empty' },
							_('No node selected')));
					else
						ids.forEach((id) => box.appendChild(makeRow(id, draggable)));
				}
				let strategyNow = null;
				try { strategyNow = splitStrategyOption.formvalue(section_id); } catch (e) {}
				strategyNow = strategyNow || uci.get(data[0], section_id, 'strategy') || 'urltest';
				const ruleCurrent = strategyNow === 'select' ?
					(uci.get(data[0], section_id, 'select_node') || null) :
					(splitCurrents['split-' + section_id + '-out'] || null);
				box.querySelectorAll('.homeproxy-running-node').forEach((row) => {
					const badge = row.querySelector('.homeproxy-node-delay');
					styleDelayRow(row, row.querySelector('.homeproxy-running-label'),
						badge, row.getAttribute('data-node'), ruleCurrent);
					badge.style.marginRight = '0.2em';
				});
			};
			splitSelection.repaint = update;
			runningListRepainters['split-modal'] = update;
			/* Fill missing delays for this rule's nodes at once
			 * instead of showing Not tested until the next poll. */
			ensureDelayResults(runningIds());
			splitStrategyOption.onchange = () => window.setTimeout(update, 0);
			splitSelectOption.onchange = () => window.setTimeout(update, 0);
			update();
			return box;
		};
		/* Rule split settings end */

		/* ACL settings start */
		s.tab('control', _('Access Control'));

		o = s.taboption('control', form.SectionValue, '_control', form.NamedSection, 'control', 'homeproxy');
		ss = o.subsection;

		/* Interface control start */
		ss.tab('interface', _('Interface Control'));

		so = ss.taboption('interface', widgets.DeviceSelect, 'listen_interfaces', _('Listen interfaces'),
			_('Only process traffic from specific interfaces. Leave empty for all.'));
		so.multiple = true;
		so.noaliases = true;

		so = ss.taboption('interface', widgets.DeviceSelect, 'bind_interface', _('Bind interface'),
			_('Bind outbound traffic to specific interface. Leave empty to auto detect.'));
		so.multiple = false;
		so.noaliases = true;
		/* Interface control end */

		/* LAN IP policy start */
		ss.tab('lan_ip_policy', _('LAN IP Policy'));

		so = ss.taboption('lan_ip_policy', form.ListValue, 'lan_proxy_mode', _('Proxy filter mode'));
		so.value('disabled', _('Disable'));
		so.value('listed_only', _('Proxy listed only'));
		so.value('except_listed', _('Proxy all except listed'));
		so.default = 'disabled';
		so.rmempty = false;

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_direct_ipv4_ips', _('Direct IPv4 IP-s'), null, 'ipv4', hosts, true);
		so.depends('lan_proxy_mode', 'except_listed');

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_direct_ipv6_ips', _('Direct IPv6 IP-s'), null, 'ipv6', hosts, true);
		so.depends({'lan_proxy_mode': 'except_listed', 'homeproxy.config.ipv6_support': '1'});

		so = fwtool.addMACOption(ss, 'lan_ip_policy', 'lan_direct_mac_addrs', _('Direct MAC-s'), null, hosts);
		so.depends('lan_proxy_mode', 'except_listed');

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_proxy_ipv4_ips', _('Proxy IPv4 IP-s'), null, 'ipv4', hosts, true);
		so.depends('lan_proxy_mode', 'listed_only');

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_proxy_ipv6_ips', _('Proxy IPv6 IP-s'), null, 'ipv6', hosts, true);
		so.depends({'lan_proxy_mode': 'listed_only', 'homeproxy.config.ipv6_support': '1'});

		so = fwtool.addMACOption(ss, 'lan_ip_policy', 'lan_proxy_mac_addrs', _('Proxy MAC-s'), null, hosts);
		so.depends('lan_proxy_mode', 'listed_only');

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_gaming_mode_ipv4_ips', _('Gaming mode IPv4 IP-s'), null, 'ipv4', hosts, true);

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_gaming_mode_ipv6_ips', _('Gaming mode IPv6 IP-s'), null, 'ipv6', hosts, true);
		so.depends('homeproxy.config.ipv6_support', '1');

		so = fwtool.addMACOption(ss, 'lan_ip_policy', 'lan_gaming_mode_mac_addrs', _('Gaming mode MAC-s'), null, hosts);

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_global_proxy_ipv4_ips', _('Global proxy IPv4 IP-s'), null, 'ipv4', hosts, true);
		so.depends({'homeproxy.config.routing_mode': 'custom', '!reverse': true});

		so = fwtool.addIPOption(ss, 'lan_ip_policy', 'lan_global_proxy_ipv6_ips', _('Global proxy IPv6 IP-s'), null, 'ipv6', hosts, true);
		so.depends({'homeproxy.config.routing_mode': /^((?!custom).)+$/, 'homeproxy.config.ipv6_support': '1'});

		so = fwtool.addMACOption(ss, 'lan_ip_policy', 'lan_global_proxy_mac_addrs', _('Global proxy MAC-s'), null, hosts);
		so.depends({'homeproxy.config.routing_mode': 'custom', '!reverse': true});
		/* LAN IP policy end */

		/* WAN IP policy start */
		ss.tab('wan_ip_policy', _('WAN IP Policy'));

		so = ss.taboption('wan_ip_policy', form.DynamicList, 'wan_proxy_ipv4_ips', _('Proxy IPv4 IP-s'));
		so.datatype = 'or(ip4addr, cidr4)';

		so = ss.taboption('wan_ip_policy', form.DynamicList, 'wan_proxy_ipv6_ips', _('Proxy IPv6 IP-s'));
		so.datatype = 'or(ip6addr, cidr6)';
		so.depends('homeproxy.config.ipv6_support', '1');

		so = ss.taboption('wan_ip_policy', form.DynamicList, 'wan_direct_ipv4_ips', _('Direct IPv4 IP-s'));
		so.datatype = 'or(ip4addr, cidr4)';

		so = ss.taboption('wan_ip_policy', form.DynamicList, 'wan_direct_ipv6_ips', _('Direct IPv6 IP-s'));
		so.datatype = 'or(ip6addr, cidr6)';
		so.depends('homeproxy.config.ipv6_support', '1');
		/* WAN IP policy end */

		/* Proxy domain list start */
		ss.tab('proxy_domain_list', _('Proxy Domain List'));

		so = ss.taboption('proxy_domain_list', form.TextValue, '_proxy_domain_list');
		so.rows = 10;
		so.monospace = true;
		so.datatype = 'hostname';
		so.depends({'homeproxy.config.routing_mode': 'custom', '!reverse': true});
		so.load = function(/* ... */) {
			return L.resolveDefault(callReadDomainList('proxy_list')).then((res) => {
				return res.content;
			}, {});
		}
		so.write = function(_section_id, value) {
			return callWriteDomainList('proxy_list', value);
		}
		so.remove = function(/* ... */) {
			let routing_mode = this.section.formvalue('config', 'routing_mode');
			if (routing_mode !== 'custom')
				return callWriteDomainList('proxy_list', '');
			return true;
		}
		so.validate = function(section_id, value) {
			if (section_id && value)
				for (let i of value.split('\n'))
					if (i && !stubValidator.apply('hostname', i))
						return _('Expecting: %s').format(_('valid hostname'));

			return true;
		}
		/* Proxy domain list end */

		/* Direct domain list start */
		ss.tab('direct_domain_list', _('Direct Domain List'));

		so = ss.taboption('direct_domain_list', form.TextValue, '_direct_domain_list');
		so.rows = 10;
		so.monospace = true;
		so.datatype = 'hostname';
		so.depends({'homeproxy.config.routing_mode': 'custom', '!reverse': true});
		so.load = function(/* ... */) {
			return L.resolveDefault(callReadDomainList('direct_list')).then((res) => {
				return res.content;
			}, {});
		}
		so.write = function(_section_id, value) {
			return callWriteDomainList('direct_list', value);
		}
		so.remove = function(/* ... */) {
			let routing_mode = this.section.formvalue('config', 'routing_mode');
			if (routing_mode !== 'custom')
				return callWriteDomainList('direct_list', '');
			return true;
		}
		so.validate = function(section_id, value) {
			if (section_id && value)
				for (let i of value.split('\n'))
					if (i && !stubValidator.apply('hostname', i))
						return _('Expecting: %s').format(_('valid hostname'));

			return true;
		}
		/* Direct domain list end */
		/* ACL settings end */


		/* Traffic statistics start */
		s.tab('traffic', _('Traffic Statistics'));

		o = s.taboption('traffic', form.Flag, 'traffic_stats_enabled',
			_('Resident traffic collection'),
			_('Collect all traffic by exit/domain after the service starts, accumulating even while this page is closed, at the cost of extra memory usage; when off, statistics only accumulate while this page is open; takes effect after Save & Apply.'));
		o.default = o.disabled;

		o = s.taboption('traffic', form.DummyValue, '_traffic');
		o.renderWidget = function() {
			const splitLabels = {};
			uci.sections('homeproxy', 'routing_split_rule', (res) => {
				splitLabels[res['.name']] = res.label || res['.name'];
			});
			const exitLabel = (chains) => {
				for (const tag of (chains || [])) {
					if (tag === 'main-out')
						return _('Main strategy');
					const m = /^split-([A-Za-z0-9_]+)-out$/.exec(tag);
					if (m)
						return _('Rule split') + ' · ' + (splitLabels[m[1]] || m[1]);
					if (tag === 'direct-out' || tag === 'direct')
						return _('Direct');
				}
				const last = (chains || [])[chains.length - 1] || '';
				const nm = /^cfg-([A-Za-z0-9_]+)-out$/.exec(last);
				return nm ? (proxy_nodes[nm[1]] || last) : (last || _('Other'));
			};
			const fmtBytes = (n) => {
				const units = ['B', 'KB', 'MB', 'GB', 'TB'];
				let i = 0;
				while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
				return n.toFixed(i ? 2 : 0) + ' ' + units[i];
			};
			const fmtRate = (n) => fmtBytes(n) + '/s';

			/* Session accumulation by connection-id diffing; reset
			 * when totals go backwards (service restart). */
			const state = {
				seen: {}, exits: {}, hosts: {},
				up: 0, down: 0, prevUp: null, prevDown: null, prevT: 0,
				history: []
			};
			const card = (title) => {
				const val = E('div', { style: 'font-size:1.5em;font-weight:700;font-variant-numeric:tabular-nums' }, '-');
				const el = E('div', {
					style: 'flex:1 1 140px;padding:14px 16px;border-radius:12px;' +
						'background:linear-gradient(135deg,rgba(0,160,255,.14),rgba(0,200,160,.10));' +
						'border:1px solid rgba(128,128,128,.25)'
				}, [
					E('div', { style: 'opacity:.75;font-size:.9em' }, title),
					val
				]);
				return { el: el, val: val };
			};
			const cDown = card(_('Download rate'));
			const cUp = card(_('Upload rate'));
			const cDownTotal = card(_('Total download'));
			const cUpTotal = card(_('Total upload'));
			const cConns = card(_('Connections'));
			const statusLine = E('p', { style: 'opacity:.8' }, _('Collecting data...'));
			const canvas = E('canvas', {
				style: 'width:100%;height:140px;display:block;border-radius:12px;' +
					'border:1px solid rgba(128,128,128,.25)'
			});
			const exitBox = E('div');
			const hostBox = E('div');
			const sectionTitle = (t) => E('h3', { style: 'margin:18px 0 8px' }, t);
			const root = E('div', {}, [
				statusLine,
				E('div', { style: 'display:flex;flex-wrap:wrap;gap:10px' },
					[cDown.el, cUp.el, cDownTotal.el, cUpTotal.el, cConns.el]),
				sectionTitle(_('Rate history')),
				canvas,
				sectionTitle(_('Traffic by exit')),
				exitBox,
				sectionTitle(_('Top domains')),
				hostBox,
				E('p', { style: 'opacity:.65;font-size:.9em;margin-top:14px' },
					_('Totals count since the service started and reset on restart. With resident collection on, exit and domain breakdowns also cover time while this page was closed; very short connections may be missed.'))
			]);

			const drawChart = () => {
				const dpr = window.devicePixelRatio || 1;
				const w = canvas.clientWidth, h = canvas.clientHeight;
				if (!w || !h)
					return;
				if (canvas.width !== w * dpr) {
					canvas.width = w * dpr;
					canvas.height = h * dpr;
				}
				const ctx = canvas.getContext('2d');
				ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
				ctx.clearRect(0, 0, w, h);
				const hist = state.history;
				if (hist.length < 2)
					return;
				const max = Math.max(1024, ...hist.map((p) => Math.max(p[0], p[1])));
				const line = (idx, color, fill) => {
					ctx.beginPath();
					hist.forEach((p, i) => {
						const x = w * i / 59;
						const y = h - 6 - (h - 16) * p[idx] / max;
						i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
					});
					ctx.strokeStyle = color;
					ctx.lineWidth = 2;
					ctx.stroke();
					ctx.lineTo(w * (hist.length - 1) / 59, h);
					ctx.lineTo(0, h);
					ctx.closePath();
					ctx.fillStyle = fill;
					ctx.fill();
				};
				line(0, '#00a0ff', 'rgba(0,160,255,.16)');
				line(1, '#00c8a0', 'rgba(0,200,160,.14)');
			};
			const barRow = (label, bytes, total, color) => {
				const pct = total > 0 ? (100 * bytes / total) : 0;
				return E('div', { style: 'margin:6px 0' }, [
					E('div', { style: 'display:flex;justify-content:space-between;gap:10px' }, [
						E('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, label),
						E('span', { style: 'font-variant-numeric:tabular-nums;white-space:nowrap' },
							fmtBytes(bytes) + ' · ' + pct.toFixed(1) + '%')
					]),
					E('div', { style: 'height:8px;border-radius:4px;background:rgba(128,128,128,.2);overflow:hidden' }, [
						E('div', {
							style: 'height:100%;border-radius:4px;width:' + pct.toFixed(1) +
								'%;background:linear-gradient(90deg,' + color + ')'
						})
					])
				]);
			};
			const collectorLabel = (key) => {
				if (key === 'main')
					return _('Main strategy');
				if (key === 'direct')
					return _('Direct');
				const sm = /^split:([A-Za-z0-9_]+)$/.exec(key);
				if (sm)
					return _('Rule split') + ' · ' + (splitLabels[sm[1]] || sm[1]);
				const nm = /^node:([A-Za-z0-9_]+)$/.exec(key);
				if (nm)
					return proxy_nodes[nm[1]] || key;
				return key.replace(/^other:/, '') || _('Other');
			};
			const renderLists = () => {
				/* Resident collector aggregates cover since service
				 * start; without it, fall back to page-open totals. */
				const srcExits = state.collector ?
					Object.fromEntries(Object.entries(state.collector.exits || {})
						.map(([k, v]) => [collectorLabel(k), v])) :
					state.exits;
				const srcHosts = state.collector ?
					(state.collector.hosts || {}) : state.hosts;
				const total = Object.values(srcExits)
					.reduce((a, b) => a + b, 0) || (state.up + state.down);
				const exits = Object.entries(srcExits)
					.sort((a, b) => b[1] - a[1]);
				exitBox.replaceChildren(...(exits.length ?
					exits.map(([label, bytes]) =>
						barRow(label, bytes, total, '#00a0ff,#00c8a0')) :
					[E('p', { style: 'opacity:.7' }, _('No data yet'))]));
				const hosts = Object.entries(srcHosts)
					.sort((a, b) => b[1] - a[1]).slice(0, 20);
				hostBox.replaceChildren(...(hosts.length ?
					hosts.map(([label, bytes]) =>
						barRow(label, bytes, total, '#7c5cff,#00a0ff')) :
					[E('p', { style: 'opacity:.7' }, _('No data yet'))]));
			};
			const tick = () => {
				if (!root.isConnected)
					return Promise.resolve();
				return callTrafficStats().then((res) => {
					if (!res || !res.running) {
						statusLine.textContent = _('Service not running');
						cDown.val.textContent = cUp.val.textContent = '-';
						cConns.val.textContent = '0';
						state.prevUp = state.prevDown = null;
						return;
					}
					const now = Date.now();
					if (state.prevUp != null &&
					    (res.upload_total < state.prevUp ||
					     res.download_total < state.prevDown)) {
						state.seen = {}; state.exits = {}; state.hosts = {};
						state.up = state.down = 0; state.history = [];
					}
					let rateUp = 0, rateDown = 0;
					if (state.prevUp != null && now > state.prevT) {
						const dt = (now - state.prevT) / 1000;
						rateUp = Math.max(0, res.upload_total - state.prevUp) / dt;
						rateDown = Math.max(0, res.download_total - state.prevDown) / dt;
					}
					state.prevUp = res.upload_total;
					state.prevDown = res.download_total;
					state.prevT = now;
					state.history.push([rateDown, rateUp]);
					if (state.history.length > 60)
						state.history.shift();
					(res.connections || []).forEach((c) => {
						const prev = state.seen[c.id] || { upload: 0, download: 0 };
						const du = Math.max(0, (c.upload || 0) - prev.upload);
						const dd = Math.max(0, (c.download || 0) - prev.download);
						state.seen[c.id] = { upload: c.upload || 0, download: c.download || 0 };
						if (!du && !dd)
							return;
						state.up += du;
						state.down += dd;
						const label = exitLabel(c.chains);
						state.exits[label] = (state.exits[label] || 0) + du + dd;
						if (c.host)
							state.hosts[c.host] = (state.hosts[c.host] || 0) + du + dd;
					});
					/* Bound memory: drop ids of closed connections
					 * once the table grows large. */
					if (Object.keys(state.seen).length > 2000) {
						const alive = {};
						(res.connections || []).forEach((c) => alive[c.id] = state.seen[c.id]);
						state.seen = alive;
					}
					state.collector = res.collector || null;
					statusLine.textContent = _('Running');
					cDown.val.textContent = fmtRate(rateDown);
					cUp.val.textContent = fmtRate(rateUp);
					/* Kernel totals: since service start, including
					 * time before this page was opened. */
					cDownTotal.val.textContent = fmtBytes(res.download_total || 0);
					cUpTotal.val.textContent = fmtBytes(res.upload_total || 0);
					cConns.val.textContent = String((res.connections || []).length);
					drawChart();
					renderLists();
				}).catch(() => {
					statusLine.textContent = _('Service not running');
				});
			};
			poll.add(tick, 2);
			tick();
			return root;
		};
		/* Traffic statistics end */

		return m.render();
	}
});
