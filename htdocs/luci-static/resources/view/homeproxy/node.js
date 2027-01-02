/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require form';
'require fs';
'require rpc';
'require uci';
'require ui';
'require view';

'require homeproxy as hp';
'require tools.widgets as widgets';

const callNodeDelay = rpc.declare({
	object: 'luci.homeproxy',
	method: 'node_delay',
	params: ['nodes', 'mode'],
	expect: { '': {} }
});

/* Cold-start delay state for the node page test-all button.
 * Kept in its own sessionStorage key so cold values never
 * overwrite the reuse (hot) cache below. */
const nodeDelayState = {
	results: (() => {
		try { return JSON.parse(sessionStorage.getItem('homeproxy-node-delay') || '{}'); }
		catch (e) { return {}; }
	})(),
	testing: false
};

/* Reuse-connection (hot) delay state for the node-group modal,
 * shared with the client running list / split rules through the
 * same sessionStorage key, so group values match the running
 * list. Plain numbers, -1 = timeout. The probe runs in a
 * temporary instance, so it works with the service stopped. */
const groupDelayState = {
	results: (() => {
		try { return JSON.parse(sessionStorage.getItem('homeproxy-delay-results') || '{}'); }
		catch (e) { return {}; }
	})(),
	testing: false
};

function formatGroupDelay(section_id) {
	const delay = groupDelayState.results[section_id];
	if (delay == null)
		return _('Not tested');
	return delay >= 0 ? delay + ' ms' : _('Timeout');
}

function updateGroupDelayLabel(section_id) {
	const delay = groupDelayState.results[section_id];
	document.querySelectorAll('[data-group-delay="' + section_id + '"]').forEach((el) => {
		el.textContent = groupDelayState.testing && delay == null ? _('Testing...') : formatGroupDelay(section_id);
		el.style.color = delay == null ? '' :
			(delay < 0 ? 'var(--error-color, #d9534f)' : (delay > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)'));
	});
}

/* Reuse-connection probe for a group's nodes: per-node temporary
 * instances in batches of 3 (backend), second-request timing,
 * same caliber as the running list. */
function testGroupDelays(section_ids, trigger_btn, reset_text) {
	if (groupDelayState.testing || !section_ids.length)
		return Promise.resolve();
	/* Pick up hot results the running list wrote meanwhile. */
	try {
		Object.assign(groupDelayState.results,
			JSON.parse(sessionStorage.getItem('homeproxy-delay-results') || '{}'));
	} catch (e) {}
	groupDelayState.testing = true;
	if (trigger_btn) {
		trigger_btn.disabled = true;
		setButtonText(trigger_btn, _('Testing...'));
	}
	section_ids.forEach((section_id) => {
		delete groupDelayState.results[section_id];
		updateGroupDelayLabel(section_id);
	});
	return callNodeDelay(section_ids.join(','), 'reuse').then((res) => {
		if (res?.error) {
			ui.addNotification(null, E('p', _('Node delay test failed: %s').format(res.error)));
		} else {
			section_ids.forEach((section_id) => {
				const delay = res?.results?.[section_id]?.delay;
				groupDelayState.results[section_id] = Number.isInteger(delay) ? delay : -1;
			});
			try { sessionStorage.setItem('homeproxy-delay-results', JSON.stringify(groupDelayState.results)); } catch (e) {}
		}
	}).catch((err) => {
		ui.addNotification(null, E('p', _('Node delay test failed: %s').format(err)));
	}).finally(() => {
		groupDelayState.testing = false;
		if (trigger_btn) {
			trigger_btn.disabled = false;
			setButtonText(trigger_btn, reset_text || _('Test delay'));
		}
		section_ids.forEach((section_id) => updateGroupDelayLabel(section_id));
	});
}

function formatNodeDelay(section_id) {
	const result = nodeDelayState.results[section_id];
	if (result == null)
		return _('Not tested');
	return result.delay >= 0 ? result.delay + ' ms' : _('Timeout');
}

function setButtonText(btn, text) {
	if (!btn)
		return;
	if (btn.tagName === 'INPUT')
		btn.value = text;
	else
		btn.textContent = text;
}

function updateNodeDelayLabel(section_id) {
	const result = nodeDelayState.results[section_id];
	document.querySelectorAll('[data-node-delay="' + section_id + '"]').forEach((el) => {
		el.textContent = nodeDelayState.testing && result == null ? _('Testing...') : formatNodeDelay(section_id);
		el.title = result?.error || '';
		el.style.color = result == null ? '' :
			(result.delay < 0 ? 'var(--error-color, #d9534f)' : (result.delay > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)'));
	});
}


/* Probe the given node sections via a temporary sing-box instance on
 * the router; works whether or not the client service is running and
 * whether or not the nodes are part of the running config. Nodes must
 * be saved first, the backend reads them from UCI. */
function testNodeDelays(section_ids, trigger_btn, reset_text) {
	if (nodeDelayState.testing || !section_ids.length)
		return Promise.resolve();

	nodeDelayState.testing = true;
	if (trigger_btn) {
		trigger_btn.disabled = true;
		setButtonText(trigger_btn, _('Testing...'));
	}
	section_ids.forEach((section_id) => {
		delete nodeDelayState.results[section_id];
		updateNodeDelayLabel(section_id);
	});

	return callNodeDelay(section_ids.join(','), 'light').then((res) => {
		if (res?.error) {
			ui.addNotification(null, E('p', _('Node delay test failed: %s').format(res.error)));
		} else {
			Object.assign(nodeDelayState.results, res?.results || {});
			try { sessionStorage.setItem('homeproxy-node-delay', JSON.stringify(nodeDelayState.results)); } catch (e) {}
		}
	}).catch((err) => {
		ui.addNotification(null, E('p', _('Node delay test failed: %s').format(err)));
	}).finally(() => {
		nodeDelayState.testing = false;
		if (trigger_btn) {
			trigger_btn.disabled = false;
			setButtonText(trigger_btn, reset_text || _('Test all nodes'));
		}
		section_ids.forEach((section_id) => updateNodeDelayLabel(section_id));
	});
}

function addTestAllButton(s, tab, collect) {
	const o = s.taboption(tab, form.Button, '_test_all_' + tab, _('Node delay'),
		_('Cold-start latency test via a temporary sing-box instance, mainly for connectivity; values are higher than the reuse test in the running node list. Save nodes before testing.'));
	o.inputstyle = 'apply';
	o.inputtitle = _('Test all nodes');
	o.onclick = function(ev) {
		return testNodeDelays(collect(), ev.target);
	};
	return o;
}

/* Node ids stored in a node_group section, with references to
 * deleted nodes filtered out so stale entries never break the page
 * or a delay test. */
function groupNodeIds(data, section_id) {
	let nodes = uci.get(data[0], section_id, 'nodes') || [];
	if (!Array.isArray(nodes))
		nodes = [nodes];
	return nodes.filter((id) => uci.get(data[0], id)?.['.type'] === 'node');
}

/* Show the last delay result next to each node in a group's edit
 * list, using the same colours and live updates as the node page. */
function decorateGroupNodeList(widget, data, nodeSections) {
	/* Two-column grid: the node item (name, delay, remove mark)
	 * takes the first column and its Edit button sits outside the
	 * item box in the second column, right of the remove mark.
	 * The button is a sibling of the item, not absolutely
	 * positioned, so it can never be clipped by the widget
	 * container; items stay direct children of the dynlist, which
	 * LuCI drag-and-drop relies on. */
	widget.style.display = 'grid';
	widget.style.gridTemplateColumns = 'minmax(0, 1fr) auto';
	widget.style.columnGap = '0.5em';
	widget.style.alignItems = 'center';
	widget.style.width = '100%';
	widget.style.boxSizing = 'border-box';
	const addItem = widget.querySelector('.add-item');
	if (addItem)
		addItem.style.gridColumn = '1 / -1';

	const items = Array.from(widget.querySelectorAll('.item'));
	const seen = new Set();
	items.forEach((item) => {
		const input = item.querySelector('input[type="hidden"]');
		const label = item.querySelector('span');
		if (!input || !label)
			return;
		seen.add(input.value);
		/* Refresh the title from UCI so a node renamed in the nested
		 * edit modal shows its new name back in the group list. */
		const node = uci.get(data[0], input.value);
		if (node)
			label.textContent = String.format('%s %s', hp.nodePrefix(node),
				node.label || ((node.address || '') + ':' + (node.port || '')));
		item.style.display = 'flex';
		item.style.alignItems = 'center';
		item.style.gridColumn = '1';
		item.style.width = 'auto';
		item.style.maxWidth = '100%';
		item.style.minWidth = '0';
		item.style.boxSizing = 'border-box';
		label.style.flex = '1 1 auto';
		label.style.minWidth = '0';
		label.style.overflow = 'hidden';
		label.style.textOverflow = 'ellipsis';
		label.style.whiteSpace = 'nowrap';
		let badge = item.querySelector('.homeproxy-node-delay');
		if (badge) {
			badge.textContent = formatGroupDelay(input.value);
			const delay = groupDelayState.results[input.value];
			badge.style.color = delay == null ? '' :
				(delay < 0 ? 'var(--error-color, #d9534f)' : (delay > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)'));
		}
		if (!badge) {
			badge = E('span', {
				'class': 'homeproxy-node-delay',
				'data-group-delay': input.value
			}, formatGroupDelay(input.value));
			badge.style.flex = '0 0 auto';
			badge.style.textAlign = 'right';
			badge.style.marginLeft = '0.5em';
			badge.style.marginRight = '1.8em';
			badge.style.fontVariantNumeric = 'tabular-nums';
			badge.style.whiteSpace = 'nowrap';
			const result = nodeDelayState.results[input.value];
			if (result != null) {
				badge.title = result.error || '';
				badge.style.color = result.delay < 0 ? 'var(--error-color, #d9534f)' :
					(result.delay > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)');
			}
			item.insertBefore(badge, input);
		}
		let editBtn = widget.querySelector(
			'.homeproxy-node-edit[data-node-edit="' + input.value + '"]');
		if (!editBtn) {
			editBtn = E('button', {
				'class': 'cbi-button cbi-button-edit homeproxy-node-edit',
				'type': 'button',
				'data-node-edit': input.value,
				'click': (ev) => {
					ev.preventDefault();
					ev.stopPropagation();
					const section = (nodeSections || []).find((sec) =>
						sec.cfgsections().includes(input.value)) || (nodeSections || [])[0];
					if (section)
						section.renderMoreOptionsModal(input.value, ev);
				}
			}, [ _('Edit') ]);
			editBtn.style.gridColumn = '2';
			editBtn.style.flex = '0 0 auto';
			editBtn.style.whiteSpace = 'nowrap';
		}
		/* Keep the button right after its item; drag-and-drop and
		 * removal reorder items, and this runs on every
		 * cbi-dynlist-change to re-sync the buttons. */
		if (item.nextSibling !== editBtn)
			widget.insertBefore(editBtn, item.nextSibling);
	});
	/* Drop buttons whose node was removed from the list. */
	widget.querySelectorAll('.homeproxy-node-edit').forEach((btn) => {
		if (!seen.has(btn.getAttribute('data-node-edit')))
			btn.remove();
	});
}

function allowInsecureConfirm(ev, _section_id, value) {
	if (value === '1' && !confirm(_('Are you sure to allow insecure?')))
		ev.target.firstElementChild.checked = null;
}

function parseWebsocketEarlyData(config) {
	if (!config.ws_path)
		return;

	let path = config.ws_path.split('?');
	if (path.length < 2)
		return;

	let query = path.slice(1).join('?').split('&');
	let early_data = null;
	query = query.filter((param) => {
		let match = param.match(/^ed=(\d+)$/);
		if (match && early_data === null) {
			early_data = match[1];
			return false;
		}
		return true;
	});

	if (early_data !== null) {
		config.websocket_early_data_header = 'Sec-WebSocket-Protocol';
		config.websocket_early_data = early_data;
		config.ws_path = path[0] + (query.length ? '?' + query.join('&') : '');
	}
}

/* Normalize transport names from share links to sing-box names.
 * Returns null for plain TCP / no transport. */
function normalizeTransport(transport) {
	switch (transport) {
	case null:
	case undefined:
	case '':
	case 'tcp':
	case 'raw':
		return null;
	case 'splithttp':
		return 'xhttp';
	case 'websocket':
		return 'ws';
	case 'gun':
		return 'grpc';
	case 'h2':
		return 'http';
	default:
		return transport;
	}
}

/* sing-box-extended accepts Xray's "auto" as well (verified with
 * sing-box check on the pinned kernel); it resolves like Xray:
 * Reality -> stream-one, otherwise packet-up. Unknown or missing
 * values fall back to auto, Xray's default. */
function normalizeXhttpMode(mode) {
	return ['auto', 'packet-up', 'stream-up', 'stream-one'].includes(mode) ? mode : 'auto';
}

/* The XHTTP "extra" parameter is raw JSON in standard share links,
 * but some clients base64url-encode it. Accept both; an undecodable
 * extra is dropped instead of failing the whole node. */
function decodeXhttpExtra(extra) {
	if (!extra)
		return null;
	if (typeof extra === 'object')
		return JSON.stringify(extra);

	extra = extra.trim();
	if (extra.startsWith('{')) {
		try {
			JSON.parse(extra);
			return extra;
		} catch (e) {
			return null;
		}
	}

	try {
		let decoded = hp.decodeBase64Str(extra);
		JSON.parse(decoded);
		return decoded;
	} catch (e) {
		return null;
	}
}

/* Only an explicit 1/true enables insecure; insecure=0 must stay off. */
function parseInsecure(params) {
	let value = params.get('insecure') ?? params.get('allowInsecure') ?? params.get('allow_insecure');
	return (value === '1' || value === 'true') ? '1' : '0';
}

function parseShareLink(uri, features) {
	let config, url, params;

	uri = uri.split('://');
	if (uri[0] && uri[1]) {
		switch (uri[0]) {
		case 'anytls':
			/* https://github.com/anytls/anytls-go/blob/v0.0.8/docs/uri_scheme.md */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'anytls',
				address: url.hostname,
				port: url.port || '443',
				password: decodeURIComponent(url.password || url.username),
				tls: '1',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_insecure: parseInsecure(params),
				tls_reality: (params.get('security') === 'reality') ? '1' : '0',
				tls_reality_public_key: params.get('pbk') ? decodeURIComponent(params.get('pbk')) : null,
				tls_reality_short_id: params.get('sid'),
				tls_utls: features.with_utls ? params.get('fp') : null
			};

			break;
		case 'http':
		case 'https':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'http',
				address: url.hostname,
				port: url.port || ((uri[0] === 'https') ? '443' : '80'),
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				tls: (uri[0] === 'https') ? '1' : '0',
				tls_sni: url.searchParams.get('sni'),
				tls_alpn: url.searchParams.get('alpn') ? decodeURIComponent(url.searchParams.get('alpn')).split(',') : null,
				tls_insecure: parseInsecure(url.searchParams)
			};

			break;
		case 'hysteria':
			/* https://github.com/HyNetwork/hysteria/wiki/URI-Scheme */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* WeChat-Video / FakeTCP are unsupported by sing-box currently */
			if (!features.with_quic || (params.get('protocol') && params.get('protocol') !== 'udp'))
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria',
				address: url.hostname,
				port: url.port || '443',
				hysteria_protocol: params.get('protocol') || 'udp',
				hysteria_auth_type: params.get('auth') ? 'string' : null,
				hysteria_auth_payload: params.get('auth'),
				hysteria_obfs_password: params.get('obfsParam'),
				hysteria_down_mbps: params.get('downmbps'),
				hysteria_up_mbps: params.get('upmbps'),
				tls: '1',
				tls_sni: params.get('peer'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_insecure: parseInsecure(params)
			};

			break;
		case 'hysteria2':
		case 'hy2':
			/* https://v2.hysteria.network/docs/developers/URI-Scheme/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			if (!features.with_quic)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'hysteria2',
				address: url.hostname,
				port: url.port || '443',
				password: url.username ? (
					decodeURIComponent(url.username + (url.password ? (':' + url.password) : ''))
				) : null,
				hysteria_obfs_type: params.get('obfs'),
				hysteria_obfs_password: params.get('obfs-password'),
				tls: '1',
				tls_sni: params.get('sni'),
				tls_insecure: parseInsecure(params)
			};

			break;
		case 'socks':
		case 'socks4':
		case 'socks4a':
		case 'socks5':
		case 'socks5h':
			url = new URL('http://' + uri[1]);

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'socks',
				address: url.hostname,
				port: url.port || '1080',
				username: url.username ? decodeURIComponent(url.username) : null,
				password: url.password ? decodeURIComponent(url.password) : null,
				socks_version: (uri[0] === 'socks4a') ? '4a' : ((uri[0].includes('4')) ? '4' : '5')
			};

			break;
		case 'ss':
			try {
				/* "Lovely" Shadowrocket format */
				try {
					let suri = uri[1].split('#'), slabel = '';
					if (suri.length <= 2) {
						if (suri.length === 2)
							slabel = '#' + suri[1];
						uri[1] = hp.decodeBase64Str(suri[0]) + slabel;
					}
				} catch(e) { }

				/* SIP002 format https://shadowsocks.org/guide/sip002.html */
				url = new URL('http://' + uri[1]);

				let userinfo;
				if (url.username && url.password) {
					/* User info encoded with URIComponent */
					userinfo = [url.username, decodeURIComponent(url.password)];
				} else if (url.username) {
					/* User info encoded with base64 */
					userinfo = hp.decodeBase64Str(decodeURIComponent(url.username)).split(':');
					if (userinfo.length > 1)
						userinfo = [userinfo[0], userinfo.slice(1).join(':')]
				}

				if (!hp.shadowsocks_encrypt_methods.concat(['aes-128-ctr', 'aes-192-ctr', 'aes-256-ctr', 'aes-128-cfb', 'aes-192-cfb', 'aes-256-cfb', 'chacha20', 'chacha20-ietf', 'rc4-md5']).includes(userinfo[0]))
					return null;

				let plugin, plugin_opts;
				if (url.search && url.searchParams.get('plugin')) {
					let plugin_info = url.searchParams.get('plugin').split(';');
					plugin = (plugin_info[0] === 'simple-obfs') ? 'obfs-local' : plugin_info[0];
					if (!['obfs-local', 'v2ray-plugin'].includes(plugin))
						plugin = null;
					plugin_opts = (plugin_info.length > 1) ? plugin_info.slice(1).join(';') : null;
				}

				config = {
					label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
					type: 'shadowsocks',
					address: url.hostname,
					port: url.port || '8388',
					shadowsocks_encrypt_method: userinfo[0],
					password: userinfo[1],
					shadowsocks_plugin: plugin,
					shadowsocks_plugin_opts: plugin_opts
				};
			} catch(e) {
				/* Legacy format https://github.com/shadowsocks/shadowsocks-org/commit/78ca46cd6859a4e9475953ed34a2d301454f579e */
				uri = uri[1].split('@');
				if (uri.length < 2)
					return null;
				else if (uri.length > 2)
					uri = [ uri.slice(0, -1).join('@'), uri.slice(-1).toString() ];

				config = {
					type: 'shadowsocks',
					address: uri[1].split(':')[0],
					port: uri[1].split(':')[1],
					shadowsocks_encrypt_method: uri[0].split(':')[0],
					password: uri[0].split(':').slice(1).join(':')
				};
			}

			break;
		case 'trojan':
			/* https://p4gefau1t.github.io/trojan-go/developer/url/ */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if password exists */
			if (!url.username)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'trojan',
				address: url.hostname,
				port: url.port || '443',
				password: decodeURIComponent(url.username),
				transport: normalizeTransport(params.get('type')),
				tls: '1',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_utls: features.with_utls ? params.get('fp') : null,
				tls_insecure: parseInsecure(params),
				xhttp_mode: (normalizeTransport(params.get('type')) === 'xhttp') ? normalizeXhttpMode(params.get('mode')) : null,
				xhttp_extra: (normalizeTransport(params.get('type')) === 'xhttp') ? decodeXhttpExtra(params.get('extra')) : null
			};
			switch (config.transport) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'http':
				config.http_host = params.get('host') ? decodeURIComponent(params.get('host')).split(',') : null;
				config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				break;
			case 'httpupgrade':
			case 'xhttp':
				config.httpupgrade_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				break;
			case 'ws':
				config.ws_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.ws_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				parseWebsocketEarlyData(config);
				break;
			}

			break;
		case 'tuic':
			/* https://github.com/daeuniverse/dae/discussions/182 */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Check if uuid exists */
			if (!url.username || !features.with_quic)
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'tuic',
				address: url.hostname,
				port: url.port || '443',
				uuid: url.username,
				password: url.password ? decodeURIComponent(url.password) : null,
				tuic_congestion_control: params.get('congestion_control') ? params.get('congestion_control').replace('-', '_') : null,
				tuic_udp_relay_mode: params.get('udp_relay_mode'),
				tls: '1',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_insecure: parseInsecure(params)
			};

			break;
		case 'vless':
			/* https://github.com/XTLS/Xray-core/discussions/716 */
			url = new URL('http://' + uri[1]);
			params = url.searchParams;

			/* Unsupported protocol */
			if (params.get('type') === 'kcp')
				return null;
			else if (params.get('type') === 'quic' && ((params.get('quicSecurity') && params.get('quicSecurity') !== 'none') || !features.with_quic))
				return null;
			/* Check if uuid and type exist */
			if (!url.username || !params.get('type'))
				return null;

			config = {
				label: url.hash ? decodeURIComponent(url.hash.slice(1)) : null,
				type: 'vless',
				address: url.hostname,
				port: url.port || '443',
				uuid: url.username,
				transport: normalizeTransport(params.get('type')),
				tls: ['tls', 'xtls', 'reality'].includes(params.get('security')) ? '1' : '0',
				tls_sni: params.get('sni'),
				tls_alpn: params.get('alpn') ? decodeURIComponent(params.get('alpn')).split(',') : null,
				tls_reality: (params.get('security') === 'reality') ? '1' : '0',
				tls_reality_public_key: params.get('pbk') ? decodeURIComponent(params.get('pbk')) : null,
				tls_reality_short_id: params.get('sid'),
				tls_utls: features.with_utls ? ((params.get('security') === 'reality' && (!params.get('fp') || ['360', 'android'].includes(params.get('fp')))) ? 'chrome' : params.get('fp')) : null,
				tls_insecure: parseInsecure(params),
				vless_flow: ['tls', 'xtls', 'reality'].includes(params.get('security')) ? params.get('flow') : null,
				xhttp_mode: (normalizeTransport(params.get('type')) === 'xhttp') ? normalizeXhttpMode(params.get('mode')) : null,
				xhttp_extra: (normalizeTransport(params.get('type')) === 'xhttp') ? decodeXhttpExtra(params.get('extra')) : null
			};
			switch (config.transport) {
			case 'grpc':
				config.grpc_servicename = params.get('serviceName');
				break;
			case 'http':
			case null:
				if (config.transport === 'http' || params.get('headerType') === 'http') {
					config.transport = 'http';
					config.http_host = params.get('host') ? decodeURIComponent(params.get('host')).split(',') : null;
					config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				}
				break;
			case 'httpupgrade':
				config.httpupgrade_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				break;
			case 'xhttp':
				config.httpupgrade_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.http_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				break;
			case 'ws':
				config.ws_host = params.get('host') ? decodeURIComponent(params.get('host')) : null;
				config.ws_path = params.get('path') ? decodeURIComponent(params.get('path')) : null;
				parseWebsocketEarlyData(config);
				break;
			}

			break;
		case 'vmess':
			/* "Lovely" shadowrocket format */
			if (uri.includes('&'))
				return null;

			/* https://github.com/2dust/v2rayN/wiki/Description-of-VMess-share-link */
			uri = JSON.parse(hp.decodeBase64Str(uri[1]));

			if (uri.v != '2')
				return null;
			/* Unsupported protocols */
			else if (uri.net === 'kcp')
				return null;
			else if (uri.net === 'quic' && ((uri.type && uri.type !== 'none') || !features.with_quic))
				return null;
			/* https://www.v2fly.org/config/protocols/vmess.html#vmess-md5-%E8%AE%A4%E8%AF%81%E4%BF%A1%E6%81%AF-%E6%B7%98%E6%B1%B0%E6%9C%BA%E5%88%B6
			 * else if (uri.aid && parseInt(uri.aid) !== 0)
			 * 	return null;
			 */

			config = {
				label: uri.ps,
				type: 'vmess',
				address: uri.add,
				port: uri.port || ((['tls', 'true', '1'].includes(String(uri.tls))) ? '443' : '80'),
				uuid: uri.id,
				vmess_alterid: uri.aid,
				vmess_encrypt: uri.scy || 'auto',
				vmess_global_padding: '1',
				transport: normalizeTransport(uri.net),
				xhttp_mode: (normalizeTransport(uri.net) === 'xhttp') ? normalizeXhttpMode(uri.mode) : null,
				xhttp_extra: (normalizeTransport(uri.net) === 'xhttp') ? decodeXhttpExtra(uri.extra) : null,
				tls: ['tls', 'true', '1'].includes(String(uri.tls)) ? '1' : '0',
				tls_sni: uri.sni || uri.host,
				tls_alpn: uri.alpn ? uri.alpn.split(',') : null,
				tls_utls: features.with_utls ? uri.fp : null
			};
			switch (config.transport) {
			case 'grpc':
				config.grpc_servicename = uri.path;
				break;
			case 'http':
			case null:
				if (uri.net === 'h2' || uri.type === 'http') {
					config.transport = 'http';
					config.http_host = uri.host ? uri.host.split(',') : null;
					config.http_path = uri.path;
				}
				break;
			case 'httpupgrade':
			case 'xhttp':
				config.httpupgrade_host = uri.host;
				config.http_path = uri.path;
				break;
			case 'ws':
				config.ws_host = uri.host;
				config.ws_path = uri.path;
				parseWebsocketEarlyData(config);
				break;
			}

			break;
		}
	}

	if (config) {
		if (!config.address || !config.port)
			return null;
		else if (!config.label)
			config.label = config.address + ':' + config.port;

		config.address = config.address.replace(/\[|\]/g, '');
	}

	return config;
}

function renderNodeSettings(section, data, features, main_node, routing_mode) {
	let s = section, o;
	s.rowcolors = true;
	s.sortable = true;
	s.nodescriptions = true;
	s.modaltitle = L.bind(hp.loadModalTitle, this, _('Node'), _('Add a node'), data[0]);
	s.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);

	if (routing_mode !== 'custom') {
		o = s.option(form.Button, '_apply', _('Apply'));
		o.editable = true;
		o.modalonly = false;
		o.inputstyle = 'apply';
		o.inputtitle = function(section_id) {
			const applied = (main_node == 'select') ? uci.get(data[0], 'config', 'main_select_node') : main_node;
			if (applied == section_id) {
				this.readonly = true;
				return _('Applied');
			} else {
				this.readonly = false;
				return _('Apply');
			}
		}
		o.onclick = function(ev, section_id) {
			uci.set(data[0], 'config', 'main_node', 'select');
			uci.set(data[0], 'config', 'main_select_node', section_id);
			uci.set(data[0], 'config', 'enabled', '1');

			return this.map.save(null, true).then(() => {
				ui.changes.apply(true);
			});
		}
	}


	o = s.option(form.DummyValue, '_delay', _('Delay'));
	o.editable = true;
	o.modalonly = false;
	o.cfgvalue = function(section_id) {
		return formatNodeDelay(section_id);
	};
	o.renderWidget = function(section_id, option_index, cfgvalue) {
		const result = nodeDelayState.results[section_id];
		const el = E('span', { 'data-node-delay': section_id }, formatNodeDelay(section_id));
		if (result != null) {
			el.title = result.error || '';
			el.style.color = result.delay < 0 ? 'var(--error-color, #d9534f)' :
				(result.delay > 500 ? 'var(--warning-color, #e67e22)' : 'var(--success-color, #2e8b57)');
		}
		return el;
	};

	o = s.option(form.Value, 'label', _('Label'));
	o.load = L.bind(hp.loadDefaultLabel, this, data[0]);
	o.validate = L.bind(hp.validateUniqueValue, this, data[0], 'node', 'label');
	o.modalonly = true;

	o = s.option(form.ListValue, 'type', _('Type'));
	o.value('direct', _('Direct'));
	o.value('anytls', _('AnyTLS'));
	o.value('http', _('HTTP'));
	if (features.with_quic) {
		o.value('hysteria', _('Hysteria'));
		o.value('hysteria2', _('Hysteria2'));
	}
	o.value('shadowsocks', _('Shadowsocks'));
	o.value('shadowtls', _('ShadowTLS'));
	o.value('socks', _('Socks'));
	o.value('ssh', _('SSH'));
	o.value('trojan', _('Trojan'));
	if (features.with_quic)
		o.value('tuic', _('Tuic'));
	if (features.with_wireguard && features.with_gvisor)
		o.value('wireguard', _('WireGuard'));
	o.value('vless', _('VLESS'));
	o.value('vmess', _('VMess'));
	o.rmempty = false;
	o.textvalue = function(section_id) {
		const res = uci.get('homeproxy', section_id);
		return res ? hp.nodePrefix(res).slice(1, -1) : '';
	};

	o = s.option(form.Value, 'address', _('Address'));
	o.datatype = 'host';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(form.Value, 'port', _('Port'));
	o.datatype = 'port';
	o.depends({'type': 'direct', '!reverse': true});
	o.rmempty = false;

	o = s.option(form.Value, 'username', _('Username'));
	o.depends('type', 'http');
	o.depends('type', 'socks');
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'password', _('Password'));
	o.password = true;
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowsocks');
	o.depends('type', 'ssh');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends({'type': 'shadowtls', 'shadowtls_version': '2'});
	o.depends({'type': 'shadowtls', 'shadowtls_version': '3'});
	o.depends({'type': 'socks', 'socks_version': '5'});
	o.validate = function(section_id, value) {
		if (section_id) {
			let type = this.section.formvalue(section_id, 'type');
			let required_type = [ 'anytls', 'hysteria2', 'shadowsocks', 'shadowtls', 'trojan' ];

			if (required_type.includes(type)) {
				if (type === 'shadowsocks') {
					let encmode = this.section.formvalue(section_id, 'shadowsocks_encrypt_method');
					if (encmode === 'none')
						return true;
					let key_length = hp.shadowsocks_encrypt_length[encmode];
					if (key_length && value) {
						try {
							if (atob(value).length !== key_length)
								return _('Expecting: %s').format(_('base64-encoded %s-byte key').format(key_length));
						} catch (e) {
							return _('Expecting: %s').format(_('base64-encoded %s-byte key').format(key_length));
						}
					}
				}
				if (type === 'shadowtls') {
					let version = this.section.formvalue(section_id, 'shadowtls_version');
					if (!version || version === '1')
						return true;
				}
				if (!value)
					return _('Expecting: %s').format(_('non-empty value'));
			}
		}

		return true;
	}
	o.modalonly = true;

	/* Direct config */

	o = s.option(form.Value, 'override_address', _('Override address'),
		_('Override the destination address. Only applied when this node is used directly, not as a URLTest/Fallback member.'));
	o.datatype = 'host';
	o.depends('type', 'direct');
	o.modalonly = true;

	o = s.option(form.Value, 'override_port', _('Override port'),
		_('Override the destination port.'));
	o.datatype = 'port';
	o.depends('type', 'direct');
	o.modalonly = true;

	/* AnyTLS config start */
	o = s.option(form.Value, 'anytls_idle_session_check_interval', _('Idle session check interval'),
		_('Interval checking for idle sessions, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_idle_session_timeout', _('Idle session check timeout'),
		_('In the check, close sessions that have been idle for longer than this, in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends('type', 'anytls');
	o.modalonly = true;

	o = s.option(form.Value, 'anytls_min_idle_session', _('Minimum idle sessions'),
		_('In the check, at least the first <code>n</code> idle sessions are kept open.'));
	o.datatype = 'uinteger';
	o.placeholder = '0';
	o.depends('type', 'anytls');
	o.modalonly = true;
	/* AnyTLS config end */

	/* Hysteria (2) config start */
	o = s.option(form.DynamicList, 'hysteria_hopping_port', _('Hopping port'));
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.validate = hp.validatePortRange;
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_hop_interval', _('Hop interval'),
		_('Port hopping interval in seconds.'));
	o.datatype = 'uinteger';
	o.placeholder = '30';
	o.depends({'type': 'hysteria', 'hysteria_hopping_port': /[\s\S]/});
	o.depends({'type': 'hysteria2', 'hysteria_hopping_port': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_protocol', _('Protocol'));
	o.value('udp');
	/* WeChat-Video / FakeTCP are unsupported by sing-box currently
	 * o.value('wechat-video');
	 * o.value('faketcp');
	 */
	o.default = 'udp';
	o.depends('type', 'hysteria');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_auth_type', _('Authentication type'));
	o.value('', _('Disable'));
	o.value('base64', _('Base64'));
	o.value('string', _('String'));
	o.depends('type', 'hysteria');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_auth_payload', _('Authentication payload'));
	o.password = true
	o.depends({'type': 'hysteria', 'hysteria_auth_type': /[\s\S]/});
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'hysteria_obfs_type', _('Obfuscate type'));
	o.value('', _('Disable'));
	o.value('salamander', _('Salamander'));
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_obfs_password', _('Obfuscate password'));
	o.password = true;
	o.depends('type', 'hysteria');
	o.depends({'type': 'hysteria2', 'hysteria_obfs_type': /[\s\S]/});
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_down_mbps', _('Max download speed'),
		_('Max download speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_up_mbps', _('Max upload speed'),
		_('Max upload speed in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_recv_window_conn', _('QUIC stream receive window'),
		_('The QUIC stream-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.modalonly = true;

	o = s.option(form.Value, 'hysteria_revc_window', _('QUIC connection receive window'),
		_('The QUIC connection-level flow control window for receiving data.'));
	o.datatype = 'uinteger';
	o.depends('type', 'hysteria');
	o.modalonly = true;

	o = s.option(form.Flag, 'hysteria_disable_mtu_discovery', _('Disable Path MTU discovery'),
		_('Disables Path MTU Discovery (RFC 8899). Packets will then be at most 1252 (IPv4) / 1232 (IPv6) bytes in size.'));
	o.depends('type', 'hysteria');
	o.modalonly = true;
	/* Hysteria (2) config end */

	/* Shadowsocks config start */
	o = s.option(form.ListValue, 'shadowsocks_encrypt_method', _('Encrypt method'));
	for (let i of hp.shadowsocks_encrypt_methods)
		o.value(i);
	/* Stream ciphers */
	o.value('aes-128-ctr');
	o.value('aes-192-ctr');
	o.value('aes-256-ctr');
	o.value('aes-128-cfb');
	o.value('aes-192-cfb');
	o.value('aes-256-cfb');
	o.value('chacha20');
	o.value('chacha20-ietf');
	o.value('rc4-md5');
	o.default = 'aes-128-gcm';
	o.depends('type', 'shadowsocks');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'shadowsocks_plugin', _('Plugin'));
	o.value('', _('none'));
	o.value('obfs-local');
	o.value('v2ray-plugin');
	o.depends('type', 'shadowsocks');
	o.modalonly = true;

	o = s.option(form.Value, 'shadowsocks_plugin_opts', _('Plugin opts'));
	o.depends('shadowsocks_plugin', 'obfs-local');
	o.depends('shadowsocks_plugin', 'v2ray-plugin');
	o.modalonly = true;
	/* Shadowsocks config end */

	/* ShadowTLS config */
	o = s.option(form.ListValue, 'shadowtls_version', _('ShadowTLS version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.value('3', _('v3'));
	o.default = '1';
	o.depends('type', 'shadowtls');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'shadowtls_detour_node', _('Detour node'),
		_('The node wrapped by ShadowTLS (for example a Shadowsocks node). Required when this node is used on its own.'));
	o.value('', _('None'));
	uci.sections(data[0], 'node', (res) => {
		if (res.type !== 'shadowtls' && res.type !== 'direct')
			o.value(res['.name'], String.format('%s %s', hp.nodePrefix(res), res.label || res['.name']));
	});
	o.depends('type', 'shadowtls');
	o.modalonly = true;

	/* Socks config */
	o = s.option(form.ListValue, 'socks_version', _('Socks version'));
	o.value('4', _('Socks4'));
	o.value('4a', _('Socks4A'));
	o.value('5', _('Socks5'));
	o.default = '5';
	o.depends('type', 'socks');
	o.rmempty = false;
	o.modalonly = true;

	/* SSH config start */
	o = s.option(form.Value, 'ssh_client_version', _('Client version'),
		_('Random version will be used if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key', _('Host key'),
		_('Accept any if empty.'));
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_host_key_algo', _('Host key algorithms'))
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'ssh_priv_key', _('Private key'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;

	o = s.option(form.Value, 'ssh_priv_key_pp', _('Private key passphrase'));
	o.password = true;
	o.depends('type', 'ssh');
	o.modalonly = true;
	/* SSH config end */

	/* TUIC config start */
	o = s.option(form.Value, 'uuid', _('UUID'));
	o.password = true;
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = hp.validateUUID;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_congestion_control', _('Congestion control algorithm'),
		_('QUIC congestion control algorithm.'));
	o.value('cubic', _('CUBIC'));
	o.value('new_reno', _('New Reno'));
	o.value('bbr', _('BBR'));
	o.default = 'cubic';
	o.depends('type', 'tuic');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tuic_udp_relay_mode', _('UDP relay mode'),
		_('UDP packet relay mode.'));
	o.value('', _('Default'));
	o.value('native', _('Native'));
	o.value('quic', _('QUIC'));
	o.depends('type', 'tuic');
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_udp_over_stream', _('UDP over stream'),
		_('This is the TUIC port of the UDP over TCP protocol, designed to provide a QUIC stream based UDP relay mode that TUIC does not provide.'));
	o.depends({'type': 'tuic','tuic_udp_relay_mode': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'tuic_enable_zero_rtt', _('Enable 0-RTT handshake'),
		_('Enable 0-RTT QUIC connection handshake on the client side. This is not impacting much on the performance, as the protocol is fully multiplexed.<br/>' +
			'Disabling this is highly recommended, as it is vulnerable to replay attacks.'));
	o.depends('type', 'tuic');
	o.modalonly = true;

	o = s.option(form.Value, 'tuic_heartbeat', _('Heartbeat interval'),
		_('Interval for sending heartbeat packets for keeping the connection alive (in seconds).'));
	o.datatype = 'uinteger';
	o.default = '10';
	o.depends('type', 'tuic');
	o.modalonly = true;
	/* Tuic config end */

	/* VMess / VLESS config start */
	o = s.option(form.ListValue, 'vless_flow', _('Flow'));
	o.value('', _('None'));
	o.value('xtls-rprx-vision');
	o.depends('type', 'vless');
	o.modalonly = true;

	o = s.option(form.Value, 'vmess_alterid', _('Alter ID'),
		_('Legacy protocol support (VMess MD5 Authentication) is provided for compatibility purposes only, use of alterId > 1 is not recommended.'));
	o.datatype = 'uinteger';
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'vmess_encrypt', _('Encrypt method'));
	o.value('auto');
	o.value('none');
	o.value('zero');
	o.value('aes-128-gcm');
	o.value('chacha20-poly1305');
	o.default = 'auto';
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_global_padding', _('Global padding'),
		_('Protocol parameter. Will waste traffic randomly if enabled (enabled by default in v2ray and cannot be disabled).'));
	o.default = o.enabled;
	o.depends('type', 'vmess');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Flag, 'vmess_authenticated_length', _('Authenticated length'),
		_('Protocol parameter. Enable length block encryption.'));
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* VMess config end */

	/* Transport config start */
	o = s.option(form.ListValue, 'transport', _('Transport'),
		_('No TCP transport, plain HTTP is merged into the HTTP transport.'));
	o.value('', _('None'));
	o.value('grpc', _('gRPC'));
	o.value('http', _('HTTP'));
	o.value('httpupgrade', _('HTTPUpgrade'));
	o.value('quic', _('QUIC'));
	o.value('ws', _('WebSocket'));
	o.value('xhttp', 'XHTTP');
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.onchange = function(ev, section_id, value) {
		let desc = this.map.findElement('id', 'cbid.homeproxy.%s.transport'.format(section_id)).nextElementSibling;
		if (value === 'xhttp')
			desc.innerHTML = _('XHTTP transport requires sing-box-extended.');
		else if (value === 'http')
			desc.innerHTML = _('TLS is not enforced. If TLS is not configured, plain HTTP 1.1 is used.');
		else if (value === 'quic')
			desc.innerHTML = _('No additional encryption support: It\'s basically duplicate encryption.');
		else
			desc.innerHTML = _('No TCP transport, plain HTTP is merged into the HTTP transport.');

		let tls = this.map.findElement('id', 'cbid.homeproxy.%s.tls'.format(section_id)).firstElementChild;
		if ((value === 'http' && tls.checked) || (value === 'grpc' && !features.with_grpc)) {
			this.map.findElement('id', 'cbid.homeproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
					'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.');

			this.map.findElement('id', 'cbid.homeproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
					'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.');
		} else if (value === 'grpc' && features.with_grpc) {
			this.map.findElement('id', 'cbid.homeproxy.%s.http_idle_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('If the transport doesn\'t see any activity after a duration of this time (in seconds), it pings the client to check if the connection is still active.');

			this.map.findElement('id', 'cbid.homeproxy.%s.http_ping_timeout'.format(section_id)).nextElementSibling.innerHTML =
				_('The timeout (in seconds) that after performing a keepalive check, the client will wait for activity. If no activity is detected, the connection will be closed.');
		}
	}
	o.modalonly = true;

	/* gRPC config start */
	o = s.option(form.Value, 'grpc_servicename', _('gRPC service name'));
	o.depends('transport', 'grpc');
	o.modalonly = true;

	if (features.with_grpc) {
		o = s.option(form.Flag, 'grpc_permit_without_stream', _('gRPC permit without stream'),
			_('If enabled, the client transport sends keepalive pings even with no active connections.'));
		o.depends('transport', 'grpc');
		o.modalonly = true;
	}
	/* gRPC config end */

	/* HTTP(Upgrade) config start */
	o = s.option(form.DynamicList, 'http_host', _('Host'));
	o.datatype = 'hostname';
	o.depends('transport', 'http');
	o.modalonly = true;

	o = s.option(form.Value, 'httpupgrade_host', _('Host'));
	o.datatype = 'hostname';
	o.depends('transport', 'httpupgrade');
	o.depends('transport', 'xhttp');
	o.modalonly = true;

	o = s.option(form.Value, 'http_path', _('Path'));
	o.depends('transport', 'http');
	o.depends('transport', 'httpupgrade');
	o.depends('transport', 'xhttp');
	o.modalonly = true;

	o = s.option(form.Value, 'http_method', _('Method'));
	o.value('GET', _('GET'));
	o.value('PUT', _('PUT'));
	o.depends('transport', 'http');
	o.modalonly = true;

	o = s.option(form.Value, 'http_idle_timeout', _('Idle timeout'),
		_('Specifies the period of time (in seconds) after which a health check will be performed using a ping frame if no frames have been received on the connection.<br/>' +
			'Please note that a ping response is considered a received frame, so if there is no other traffic on the connection, the health check will be executed every interval.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;

	o = s.option(form.Value, 'http_ping_timeout', _('Ping timeout'),
		_('Specifies the timeout duration (in seconds) after sending a PING frame, within which a response must be received.<br/>' +
			'If a response to the PING frame is not received within the specified timeout duration, the connection will be closed.'));
	o.datatype = 'uinteger';
	o.depends('transport', 'grpc');
	o.depends({'transport': 'http', 'tls': '1'});
	o.modalonly = true;
	/* HTTP config end */

	/* XHTTP config start */
	o = s.option(form.ListValue, 'xhttp_mode', _('Mode'));
	o.value('auto', 'auto');
	o.value('stream-up', 'stream-up');
	o.value('packet-up', 'packet-up');
	o.value('stream-one', 'stream-one');
	o.default = 'auto';
	o.depends('transport', 'xhttp');
	o.modalonly = true;

	o = s.option(form.Value, 'xhttp_padding_bytes', _('X-Padding Bytes'));
	o.placeholder = '100-1000';
	o.depends('transport', 'xhttp');
	o.modalonly = true;

	o = s.option(form.TextValue, 'xhttp_extra', _('Advanced XHTTP options (JSON)'),
		_('Optional sing-box-extended XHTTP transport fields as a JSON object. Imported VLESS XHTTP links may provide these through the extra parameter. Values here override the corresponding basic fields.'));
	o.rows = 8;
	o.depends('transport', 'xhttp');
	o.modalonly = true;
	/* XHTTP config end */

	/* WebSocket config start */
	o = s.option(form.Value, 'ws_host', _('Host'));
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'ws_path', _('Path'));
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'websocket_early_data', _('Early data'),
		_('Allowed payload size is in the request.'));
	o.datatype = 'uinteger';
	o.value('2048');
	o.depends('transport', 'ws');
	o.modalonly = true;

	o = s.option(form.Value, 'websocket_early_data_header', _('Early data header name'));
	o.value('Sec-WebSocket-Protocol');
	o.depends('transport', 'ws');
	o.modalonly = true;
	/* WebSocket config end */

	o = s.option(form.ListValue, 'packet_encoding', _('Packet encoding'));
	o.value('', _('none'));
	o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
	o.value('xudp', _('Xudp (Xray-core)'));
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;
	/* Transport config end */

	/* Wireguard config start */
	o = s.option(form.DynamicList, 'wireguard_local_address', _('Local address'),
		_('List of IP (v4 or v6) addresses prefixes to be assigned to the interface.'));
	o.datatype = 'cidr';
	o.depends('type', 'wireguard');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_private_key', _('Private key'),
		_('WireGuard requires base64-encoded private keys.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_peer_public_key', _('Peer public key'),
		_('WireGuard peer public key.'));
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_pre_shared_key', _('Pre-shared key'),
		_('WireGuard pre-shared key.'));
	o.password = true;
	o.depends('type', 'wireguard');
	o.validate = L.bind(hp.validateBase64Key, this, 44);
	o.modalonly = true;

	o = s.option(form.DynamicList, 'wireguard_allowed_ips', _('Allowed IPs'),
		_('List of IP prefixes routed through the peer. Defaults to 0.0.0.0/0 and ::/0 if empty.'));
	o.datatype = 'cidr';
	o.depends('type', 'wireguard');
	o.modalonly = true;


	o = s.option(form.Value, 'wireguard_mtu', _('MTU'));
	o.datatype = 'range(0,9000)';
	o.placeholder = '1408';
	o.depends('type', 'wireguard');
	o.modalonly = true;

	o = s.option(form.Value, 'wireguard_persistent_keepalive_interval', _('Persistent keepalive interval'),
		_('In seconds. Disabled by default.'));
	o.datatype = 'uinteger';
	o.depends('type', 'wireguard');
	o.modalonly = true;
	/* Wireguard config end */

	/* Mux config start */
	o = s.option(form.Flag, 'multiplex', _('Multiplex'));
	o.depends('type', 'shadowsocks');
	o.depends('type', 'trojan');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.modalonly = true;

	o = s.option(form.ListValue, 'multiplex_protocol', _('Protocol'),
		_('Multiplex protocol.'));
	o.value('h2mux');
	o.value('smux');
	o.value('yamux');
	o.default = 'h2mux';
	o.depends('multiplex', '1');
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_connections', _('Maximum connections'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_min_streams', _('Minimum streams'),
		_('Minimum multiplexed streams in a connection before opening a new connection.'));
	o.datatype = 'uinteger';
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_max_streams', _('Maximum streams'),
		_('Maximum multiplexed streams in a connection before opening a new connection.<br/>' +
			'Conflict with <code>%s</code> and <code>%s</code>.').format(
				_('Maximum connections'), _('Minimum streams')));
	o.datatype = 'uinteger';
	o.depends({'multiplex': '1', 'multiplex_max_connections': '', 'multiplex_min_streams': ''});
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_padding', _('Enable padding'));
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'multiplex_brutal', _('Enable TCP Brutal'),
		_('Enable TCP Brutal congestion control algorithm'));
	o.depends('multiplex', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_brutal_down', _('Download bandwidth'),
		_('Download bandwidth in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('multiplex_brutal', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'multiplex_brutal_up', _('Upload bandwidth'),
		_('Upload bandwidth in Mbps.'));
	o.datatype = 'uinteger';
	o.depends('multiplex_brutal', '1');
	o.modalonly = true;
	/* Mux config end */

	/* TLS config start */
	o = s.option(form.Flag, 'tls', _('TLS'));
	o.depends('type', 'anytls');
	o.depends('type', 'http');
	o.depends('type', 'hysteria');
	o.depends('type', 'hysteria2');
	o.depends('type', 'shadowtls');
	o.depends('type', 'trojan');
	o.depends('type', 'tuic');
	o.depends('type', 'vless');
	o.depends('type', 'vmess');
	o.validate = function(section_id, _value) {
		if (section_id) {
			let type = this.map.lookupOption('type', section_id)[0].formvalue(section_id);
			let tls = this.map.findElement('id', 'cbid.homeproxy.%s.tls'.format(section_id)).firstElementChild;

			if (['anytls', 'hysteria', 'hysteria2', 'shadowtls', 'trojan', 'tuic'].includes(type)) {
				tls.checked = true;
				tls.disabled = true;
			} else {
				tls.disabled = null;
			}
		}

		return true;
	}
	o.modalonly = true;

	o = s.option(form.Value, 'tls_sni', _('TLS SNI'),
		_('Used to verify the hostname on the returned certificates unless insecure is given.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.DynamicList, 'tls_alpn', _('TLS ALPN'),
		_('List of supported application level protocols, in order of preference.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_insecure', _('Allow insecure'),
		_('Allow insecure connection at TLS client.') +
		'<br/>' +
		_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
	o.depends('tls', '1');
	o.onchange = allowInsecureConfirm;
	o.modalonly = true;

	o = s.option(form.ListValue, 'tls_min_version', _('Minimum TLS version'),
		_('The minimum TLS version that is acceptable.'));
	o.value('', _('default'));
	for (let i of hp.tls_versions)
		o.value(i);
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.ListValue, 'tls_max_version', _('Maximum TLS version'),
		_('The maximum TLS version that is acceptable.'));
	o.value('', _('default'));
	for (let i of hp.tls_versions)
		o.value(i);
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(hp.CBIStaticList, 'tls_cipher_suites', _('Cipher suites'),
		_('The elliptic curves that will be used in an ECDHE handshake, in preference order. If empty, the default will be used.'));
	for (let i of hp.tls_cipher_suites)
		o.value(i);
	o.depends('tls', '1');
	o.optional = true;
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_self_sign', _('Append self-signed certificate'),
		_('If you have the root certificate, use this option instead of allowing insecure.'));
	o.depends('tls_insecure', '0');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_cert_path', _('Certificate path'),
		_('The path to the server certificate, in PEM format.'));
	o.value('/etc/homeproxy/certs/client_ca.pem');
	o.depends('tls_self_sign', '1');
	o.validate = hp.validateCertificatePath;
	o.rmempty = false;
	o.modalonly = true;

	o = s.option(form.Button, '_upload_cert', _('Upload certificate'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_self_sign': '1', 'tls_cert_path': '/etc/homeproxy/certs/client_ca.pem'});
	o.onclick = L.bind(hp.uploadCertificate, this, _('certificate'), 'client_ca');
	o.modalonly = true;

	o = s.option(form.Flag, 'tls_ech', _('Enable ECH'),
		_('ECH (Encrypted Client Hello) is a TLS extension that allows a client to encrypt the first part of its ClientHello message.'));
	o.depends('tls', '1');
	o.modalonly = true;

	o = s.option(form.Value, 'tls_ech_config_path', _('ECH config path'),
		_('The path to the ECH config, in PEM format. If empty, load from DNS will be attempted.'));
	o.value('/etc/homeproxy/certs/client_ech_conf.pem');
	o.depends('tls_ech', '1');
	o.modalonly = true;

	o = s.option(form.Button, '_upload_ech_config', _('Upload ECH config'),
		_('<strong>Save your configuration before uploading files!</strong>'));
	o.inputstyle = 'action';
	o.inputtitle = _('Upload...');
	o.depends({'tls_ech': '1', 'tls_ech_config_path': '/etc/homeproxy/certs/client_ech_conf.pem'});
	o.onclick = L.bind(hp.uploadCertificate, this, _('ECH config'), 'client_ech_conf');
	o.modalonly = true;

	if (features.with_utls) {
		o = s.option(form.ListValue, 'tls_utls', _('uTLS fingerprint'),
			_('uTLS is a fork of "crypto/tls", which provides ClientHello fingerprinting resistance.'));
		o.value('', _('Disable'));
		o.value('360');
		o.value('android');
		o.value('chrome');
		o.value('edge');
		o.value('firefox');
		o.value('ios');
		o.value('qq');
		o.value('random');
		o.value('randomized');
		o.value('safari');
		o.depends({'tls': '1', 'type': /^((?!hysteria2?|tuic$).)+$/});
		o.validate = function(section_id, value) {
			if (section_id) {
				let tls_reality = this.map.findElement('id', 'cbid.homeproxy.%s.tls_reality'.format(section_id)).firstElementChild;
				if (tls_reality.checked && !value)
					return _('Expecting: %s').format(_('non-empty value'));

				let vless_flow = this.map.lookupOption('vless_flow', section_id)[0].formvalue(section_id);
				if ((tls_reality.checked || vless_flow) && ['360', 'android'].includes(value))
					return _('Unsupported fingerprint!');
			}

			return true;
		}
		o.modalonly = true;

		o = s.option(form.Flag, 'tls_reality', _('REALITY'));
		o.depends({'tls': '1', 'type': 'anytls'});
		o.depends({'tls': '1', 'type': 'vless'});
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_public_key', _('REALITY public key'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.rmempty = false;
		o.modalonly = true;

		o = s.option(form.Value, 'tls_reality_short_id', _('REALITY short ID'));
		o.password = true;
		o.depends('tls_reality', '1');
		o.modalonly = true;
	}
	/* TLS config end */

	/* Extra settings start */
	o = s.option(form.Flag, 'tcp_fast_open', _('TCP fast open'));
	o.modalonly = true;

	o = s.option(form.Flag, 'tcp_multi_path', _('MultiPath TCP'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_fragment', _('UDP Fragment'),
		_('Enable UDP fragmentation.'));
	o.modalonly = true;

	o = s.option(form.Flag, 'udp_over_tcp', _('UDP over TCP'),
		_('Enable the SUoT protocol, requires server support. Conflict with multiplex.'));
	o.depends('type', 'socks');
	o.depends({'type': 'shadowsocks', 'multiplex': '0'});
	o.modalonly = true;

	o = s.option(form.ListValue, 'udp_over_tcp_version', _('SUoT version'));
	o.value('1', _('v1'));
	o.value('2', _('v2'));
	o.default = '2';
	o.depends('udp_over_tcp', '1');
	o.modalonly = true;
	/* Extra settings end */

	return s;
}

return view.extend({
	load() {
		return Promise.all([
			uci.load('homeproxy'),
			hp.getBuiltinFeatures()
		]);
	},

	render(data) {
		let m, s, o, ss, so;
		const nodeGridSections = [];
		let main_node = uci.get(data[0], 'config', 'main_node');
		let routing_mode = uci.get(data[0], 'config', 'routing_mode');
		let features = data[1];

		/* Cache subscription information, it will be called multiple times */
		let subinfo = [];
		for (let suburl of (uci.get(data[0], 'subscription', 'subscription_url') || [])) {
			const url = new URL(suburl);
			const urlhash = hp.calcStringMD5(suburl.replace(/#.*$/, ''));
			const title = url.hash ? decodeURIComponent(url.hash.slice(1)) : url.hostname;
			subinfo.push({ 'hash': urlhash, 'title': title });
		}

		m = new form.Map('homeproxy', _('Add and edit nodes'));

		s = m.section(form.NamedSection, 'subscription', 'homeproxy');

		/* Node settings start */
		/* User nodes start */
		s.tab('node', _('Nodes'));
		addTestAllButton(s, 'node', () => {
			let nodes = [];
			uci.sections(data[0], 'node', (res) => {
				if (!subinfo.some((info) => info.hash === res.grouphash))
					nodes.push(res['.name']);
			});
			return nodes;
		});
		o = s.taboption('node', form.SectionValue, '_node', form.GridSection, 'node');
		ss = renderNodeSettings(o.subsection, data, features, main_node, routing_mode);
		nodeGridSections.push(ss);
		ss.addremove = true;
		ss.filter = function(section_id) {
			for (let info of subinfo)
				if (info.hash === uci.get(data[0], section_id, 'grouphash'))
					return false;

			return true;
		}
		/* Import subscription links start */
		/* Thanks to luci-app-shadowsocks-libev */
		ss.handleLinkImport = function() {
			let textarea = new ui.Textarea();
			ui.showModal(_('Import share links'), [
				E('p', _('Supports AnyTLS, HTTP(S), Hysteria/Hysteria2, SOCKS, Shadowsocks, Trojan, TUIC, VLESS and VMess share-link subscriptions, including Reality and ws/grpc/httpupgrade/xhttp transports.')),
				textarea.render(),
				E('div', { class: 'right' }, [
					E('button', {
						class: 'btn',
						click: ui.hideModal
					}, [ _('Cancel') ]),
					'',
					E('button', {
						class: 'btn cbi-button-action',
						click: ui.createHandlerFn(this, () => {
							let input_links = textarea.getValue().trim().split('\n');
							if (input_links && input_links[0]) {
								/* Remove duplicate lines */
								input_links = input_links.reduce((pre, cur) =>
									(!pre.includes(cur) && pre.push(cur), pre), []);

								let allow_insecure = uci.get(data[0], 'subscription', 'allow_insecure');
								let packet_encoding = uci.get(data[0], 'subscription', 'packet_encoding');
								let imported_node = 0;
								input_links.forEach((l) => {
									let config = null;
									try {
										config = parseShareLink(l, features);
									} catch (e) {
										config = null;
									}
									if (config) {
										if (config.tls === '1' && allow_insecure === '1')
											config.tls_insecure = '1'
										if (['vless', 'vmess'].includes(config.type))
											config.packet_encoding = packet_encoding

										let nameHash = hp.calcStringMD5(config.label);
										let sid = uci.add(data[0], 'node', nameHash);
										/* Remove stale options from a previous import of the
											 * same label so old fields cannot leak. */
										let existing = uci.get(data[0], sid) || {};
										Object.keys(existing).forEach((k) => {
											if (!(k in config) && k !== '.type' && k !== '.name')
												uci.unset(data[0], sid, k);
										});
										Object.keys(config).forEach((k) => {
											if (config[k] !== null && config[k] !== undefined)
												uci.set(data[0], sid, k, config[k]);
										});
										imported_node++;
									}
								});

								if (imported_node === 0)
									ui.addNotification(null, E('p', _('No valid share link found.')));
								else
									ui.addNotification(null, E('p', _('Successfully imported %s nodes of total %s.').format(
										imported_node, input_links.length)));

								return uci.save()
									.then(L.bind(this.map.load, this.map))
									.then(L.bind(this.map.reset, this.map))
									.then(L.ui.hideModal)
									.catch(() => {});
							} else {
								return ui.hideModal();
							}
						})
					}, [ _('Import') ])
				])
			])
		}
		ss.renderSectionAdd = function(/* ... */) {
			let el = form.GridSection.prototype.renderSectionAdd.apply(this, arguments),
				nameEl = el.querySelector('.cbi-section-create-name');

			ui.addValidator(nameEl, 'uciname', true, (v) => {
				let button = el.querySelector('.cbi-section-create > .cbi-button-add');
				let uciconfig = this.uciconfig || this.map.config;

				if (!v) {
					button.disabled = true;
					return true;
				} else if (uci.get(uciconfig, v)) {
					button.disabled = true;
					return _('Expecting: %s').format(_('unique UCI identifier'));
				} else {
					button.disabled = null;
					return true;
				}
			}, 'blur', 'keyup');

			el.appendChild(E('button', {
				'class': 'cbi-button cbi-button-add',
				'title': _('Import share links'),
				'click': ui.createHandlerFn(this, 'handleLinkImport')
			}, [ _('Import share links') ]));

			return el;
		}
		/* Import subscription links end */
		/* User nodes end */

		/* Node groups start */
		s.tab('node_group', _('Node groups'));
		o = s.taboption('node_group', form.SectionValue, '_node_group', form.GridSection, 'node_group');
		ss = o.subsection;
		ss.addremove = true;
		ss.sortable = true;
		ss.rowcolors = true;
		ss.nodescriptions = true;
		ss.modaltitle = L.bind(hp.loadModalTitle, this, _('Node group'), _('Add a node group'), data[0]);
		ss.sectiontitle = L.bind(hp.loadDefaultLabel, this, data[0]);
		/* The create input is the group label (Chinese allowed); the UCI
		 * section name is generated so it never has to be typed. */
		ss.renderSectionAdd = function() {
			const section = this;
			const nameEl = E('input', {
				'type': 'text',
				'class': 'cbi-section-create-name',
				'placeholder': _('Enter group name')
			});
			/* The button is never disabled: validation happens on
			 * click with a visible notification, so a missed input
			 * event (IME composition, paste) cannot leave the add
			 * path silently dead. Creation goes through LuCI's own
			 * GridSection.handleAdd, exactly like the node tab. */
			const addBtn = E('button', {
				'class': 'cbi-button cbi-button-add',
				'type': 'button',
				'title': _('Add'),
				'click': (ev) => {
					ev.preventDefault();
					const label = nameEl.value.trim();
					let duplicate = false;
					uci.sections(data[0], 'node_group', (res) => {
						if ((res.label || res['.name']) === label)
							duplicate = true;
					});
					if (!label) {
						ui.addNotification(null, E('p', _('Please enter a group name.')));
						nameEl.focus();
						return;
					}
					if (duplicate) {
						ui.addNotification(null, E('p', _('A group named "%s" already exists.').format(label)));
						nameEl.focus();
						return;
					}
					let sid;
					do {
						sid = 'group_' + hp.calcStringMD5(label + Date.now() + Math.random()).slice(0, 16);
					} while (uci.get(data[0], sid));
					try {
						const result = section.handleAdd(ev, sid);
						/* handleAdd opens the edit modal asynchronously;
						 * setting the label synchronously here means the
						 * modal already shows the typed name. */
						uci.set(data[0], sid, 'label', label);
						nameEl.value = '';
						Promise.resolve(result).catch((err) => {
							ui.addNotification(null, E('p', _('Failed to add group: %s').format(err?.message || err)));
						});
					} catch (err) {
						ui.addNotification(null, E('p', _('Failed to add group: %s').format(err?.message || err)));
					}
				}
			}, [ _('Add') ]);
			nameEl.addEventListener('keydown', (ev) => {
				/* Ignore the Enter that confirms an IME candidate. */
				if (ev.key === 'Enter' && !ev.isComposing) {
					ev.preventDefault();
					addBtn.click();
				}
			});
			return E('div', { 'class': 'cbi-section-create' }, [
				E('div', {}, nameEl), addBtn
			]);
		};

		so = ss.option(form.Value, 'label', _('Label'));
		so.load = L.bind(hp.loadDefaultLabel, this, data[0]);
		so.validate = L.bind(hp.validateUniqueValue, this, data[0], 'node_group', 'label');
		so.modalonly = true;
		/* Delay test button sits right of the label input in the modal
		 * and tests the nodes currently selected below, saved or not. */
		so.renderWidget = function(section_id, option_index, cfgvalue) {
			const widget = form.Value.prototype.renderWidget.apply(this, arguments);
			const testBtn = E('button', {
				'class': 'cbi-button cbi-button-apply',
				'type': 'button',
				'click': (ev) => {
					ev.preventDefault();
					const modal = ev.target.closest('.cbi-map');
					const nodes = modal ? Array.from(
						modal.querySelectorAll('.homeproxy-group-nodes .item input[type="hidden"]')
					).map((input) => input.value).filter((id) =>
						uci.get(data[0], id)?.['.type'] === 'node') : [];
					if (!nodes.length) {
						ui.addNotification(null, E('p', _('No nodes in this group.')));
						return;
					}
					testGroupDelays(nodes, ev.target, _('Test delay'));
				}
			}, [ _('Test delay') ]);
			testBtn.style.flex = '0 0 auto';
			const wrap = E('div', {}, [ widget, testBtn ]);
			wrap.style.display = 'flex';
			wrap.style.alignItems = 'center';
			wrap.style.gap = '0.5em';
			wrap.style.maxWidth = '100%';
			widget.style.flex = '1 1 auto';
			widget.style.minWidth = '0';
			return wrap;
		};

		so = ss.option(hp.CBIStaticList, 'nodes', _('Nodes'),
			_('Select nodes in this group. Drag to reorder. A node may belong to multiple groups. Delay test is a reuse-connection test (same caliber as the running list, works with the service stopped) and uses the current selection, including unsaved changes; editing a node refreshes its name here after saving.'));
		uci.sections(data[0], 'node', (res) => {
			so.value(res['.name'], String.format('%s %s', hp.nodePrefix(res),
				res.label || ((res.address || '') + ':' + (res.port || ''))));
		});
		so.cfgvalue = function(section_id) {
			return groupNodeIds(data, section_id);
		};
		so.textvalue = function(section_id) {
			const count = groupNodeIds(data, section_id).length;
			return count === 1 ? _('1 node') : _('%d nodes').format(count);
		};
		so.renderWidget = function(section_id, option_index, cfgvalue) {
			/* Refresh dropdown titles so renamed nodes show new names. */
			if (Array.isArray(this.keylist) && Array.isArray(this.vallist)) {
				this.keylist.forEach((id, i) => {
					const node = uci.get(data[0], id);
					if (node)
						this.vallist[i] = String.format('%s %s', hp.nodePrefix(node),
							node.label || ((node.address || '') + ':' + (node.port || '')));
				});
			}
			const widget = hp.CBIStaticList.prototype.renderWidget.apply(this, arguments);
			widget.classList.add('homeproxy-group-nodes');
			widget.addEventListener('cbi-dynlist-change', () => decorateGroupNodeList(widget, data, nodeGridSections));
			decorateGroupNodeList(widget, data, nodeGridSections);
			return widget;
		};
		/* Node groups end */

		/* Subscription nodes start */
		for (const info of subinfo) {
			s.tab('sub_' + info.hash, _('Sub (%s)').format(info.title));
			addTestAllButton(s, 'sub_' + info.hash, () => {
				let nodes = [];
				uci.sections(data[0], 'node', (res) => {
					if (res.grouphash === info.hash)
						nodes.push(res['.name']);
				});
				return nodes;
			});
			o = s.taboption('sub_' + info.hash, form.SectionValue, '_sub_' + info.hash, form.GridSection, 'node');
			ss = renderNodeSettings(o.subsection, data, features, main_node, routing_mode);
			nodeGridSections.push(ss);
			ss.filter = function(section_id) {
				return (uci.get(data[0], section_id, 'grouphash') === info.hash);
			}
		}
		/* Subscription nodes end */
		/* Node settings end */

		/* Subscriptions settings start */
		s.tab('subscription', _('Subscriptions'));

		o = s.taboption('subscription', form.Flag, 'auto_update', _('Auto update'),
			_('Auto update subscriptions and geodata.'));
		o.rmempty = false;

		o = s.taboption('subscription', form.ListValue, 'auto_update_time', _('Update time'));
		for (let i = 0; i < 24; i++)
			o.value(i, i + ':00');
		o.default = '2';
		o.depends('auto_update', '1');

		o = s.taboption('subscription', form.Flag, 'update_via_proxy', _('Update via proxy'),
			_('Update subscriptions via proxy.'));
		o.rmempty = false;

		o = s.taboption('subscription', form.DynamicList, 'subscription_url', _('Subscription URL-s'),
			_('Supports AnyTLS, HTTP(S), Hysteria/Hysteria2, SOCKS, Shadowsocks, Trojan, TUIC, VLESS and VMess share-link subscriptions, including Reality and ws/grpc/httpupgrade/xhttp transports.'));
		o.validate = function(section_id, value) {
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

		o = s.taboption('subscription', form.ListValue, 'filter_nodes', _('Filter nodes'),
			_('Drop/keep specific nodes from subscriptions.'));
		o.value('disabled', _('Disable'));
		o.value('blacklist', _('Blacklist mode'));
		o.value('whitelist', _('Whitelist mode'));
		o.default = 'disabled';
		o.rmempty = false;

		o = s.taboption('subscription', form.DynamicList, 'filter_keywords', _('Filter keywords'),
			_('Drop/keep nodes that contain the specific keywords. <a target="_blank" href="https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_Expressions">Regex</a> is supported.'));
		o.depends({'filter_nodes': 'disabled', '!reverse': true});
		o.rmempty = false;

		o = s.taboption('subscription', form.Value, 'user_agent', _('User-Agent'));
		o.placeholder = 'Wget/1.21 (HomeProxy, like v2rayN)';

		o = s.taboption('subscription', form.Flag, 'allow_insecure', _('Allow insecure'),
			_('Allow insecure connection by default when add nodes from subscriptions.') +
			'<br/>' +
			_('This is <strong>DANGEROUS</strong>, your traffic is almost like <strong>PLAIN TEXT</strong>! Use at your own risk!'));
		o.rmempty = false;
		o.onchange = allowInsecureConfirm;

		o = s.taboption('subscription', form.ListValue, 'packet_encoding', _('Default packet encoding'));
		o.value('', _('none'));
		o.value('packetaddr', _('packet addr (v2ray-core v5+)'));
		o.value('xudp', _('Xudp (Xray-core)'));

		o = s.taboption('subscription', form.Button, '_save_subscriptions', _('Save subscriptions settings'),
			_('NOTE: Save current settings before updating subscriptions.'));
		o.inputstyle = 'apply';
		o.inputtitle = _('Save current settings');
		o.onclick = function() {
			return this.map.save(null, true).then(() => {
				ui.changes.apply(true);
			});
		}

		o = s.taboption('subscription', form.Button, '_update_subscriptions', _('Update nodes from subscriptions'));
		o.inputstyle = 'apply';
		o.inputtitle = function(section_id) {
			let sublist = uci.get(data[0], section_id, 'subscription_url') || [];
			if (sublist.length > 0) {
				return _('Update %s subscriptions').format(sublist.length);
			} else {
				this.readonly = true;
				return _('No subscription available')
			}
		}
		o.onclick = function() {
			return fs.exec_direct('/etc/homeproxy/scripts/update_subscriptions.uc').then((res) => {
				return location.reload();
			}).catch((err) => {
				ui.addNotification(null, E('p', _('An error occurred during updating subscriptions: %s').format(err)));
				return this.map.reset();
			});
		}

		o = s.taboption('subscription', form.Button, '_remove_subscriptions', _('Remove all nodes from subscriptions'));
		o.inputstyle = 'reset';
		o.inputtitle = function() {
			let subnodes = [];
			uci.sections(data[0], 'node', (res) => {
				if (res.grouphash)
					subnodes = subnodes.concat(res['.name'])
			});

			if (subnodes.length > 0) {
				return _('Remove %s nodes').format(subnodes.length);
			} else {
				this.readonly = true;
				return _('No subscription node');
			}
		}
		o.onclick = function() {
			let subnodes = [];
			uci.sections(data[0], 'node', (res) => {
				if (res.grouphash)
					subnodes = subnodes.concat(res['.name'])
			});

			for (let i in subnodes)
				uci.remove(data[0], subnodes[i]);

			if (subnodes.includes(uci.get(data[0], 'config', 'main_node')) || (uci.get(data[0], 'config', 'main_node') == 'select' && subnodes.includes(uci.get(data[0], 'config', 'main_select_node'))))
				uci.set(data[0], 'config', 'main_node', 'urltest');
				uci.set(data[0], 'config', 'enabled', '0');

			if (subnodes.includes(uci.get(data[0], 'config', 'main_udp_node')))
				uci.set(data[0], 'config', 'main_udp_node', 'nil');

			this.inputtitle = _('%s nodes removed').format(subnodes.length);
			this.readonly = true;

			return this.map.save(null, true);
		}
		/* Subscriptions settings end */

		return m.render();
	}
});
