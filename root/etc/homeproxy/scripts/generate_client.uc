#!/usr/bin/ucode
/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2023-2025 ImmortalWrt.org
 */

'use strict';

import { readfile, writefile } from 'fs';
import { isnan } from 'math';
import { connect } from 'ubus';
import { cursor } from 'uci';

import {
	isEmpty, parseURL, strToBool, strToInt, strToTime, strToMs,
	removeBlankAttrs, validation, HP_DIR, RUN_DIR
} from 'homeproxy';

const ubus = connect();

function getWebsocketTransportPath(node) {
	let path = node.ws_path || '/';
	let early_data = node.websocket_early_data || '';
	let legacy = match(early_data, /^(\d+)&(.+)$/);

	if (legacy) {
		let path_parts = split(path, '?');
		let query = (path_parts.length > 1) ? path_parts[1] : '';
		let params = query ? split(query, '&') : [];

		for (let param in split(legacy[2], '&')) {
			let key = split(param, '=')[0];
			let exists = false;

			for (let item in params) {
				if (split(item, '=')[0] === key) {
					exists = true;
					break;
				}
			}

			if (!exists) {
				push(params, param);
				query = query ? query + '&' + param : param;
			}
		}

		path = path_parts[0] + (query ? '?' + query : '');
	}

	return path;
}

function getWebsocketEarlyData(node) {
	let value = node.websocket_early_data || '';
	let legacy = match(value, /^(\d+)&(.+)$/);

	return legacy ? legacy[1] : value;
}

/* XHTTP helpers start */
/* sing-box-extended accepts Xray's "auto" as well (verified with
 * sing-box check on the pinned kernel); unknown or missing values
 * fall back to auto, Xray's default. */
function normalizeXhttpMode(mode) {
	return (mode in ['auto', 'packet-up', 'stream-up', 'stream-one']) ? mode : 'auto';
}

function xhttpStr(value) {
	if (type(value) === 'string')
		return isEmpty(value) ? null : value;
	if (type(value) in ['int', 'double'])
		return sprintf('%d', value);
	return null;
}

/* Xray int32-range fields may be a number or a "min-max" string.
 * sing-box int fields take a single value: use the upper bound for
 * maximums and the lower bound for minimums. */
function xhttpInt(value, use_lower) {
	if (type(value) in ['int', 'double'])
		return int(value);
	if (type(value) === 'string') {
		let range = match(trim(value), /^(\d+)(-(\d+))?$/);
		if (range)
			return int(use_lower ? range[1] : (range[3] || range[1]));
	}
	return null;
}

function xhttpBool(value) {
	if (type(value) === 'bool')
		return value;
	if (value === '1' || value === 1)
		return true;
	if (value === '0' || value === 0)
		return false;
	return null;
}

function xhttpHeaders(value) {
	if (type(value) !== 'object' || isEmpty(value))
		return null;

	let headers = {};
	for (let key in value) {
		let header_value = xhttpStr(value[key]);
		if (header_value !== null)
			headers[key] = header_value;
	}
	return isEmpty(headers) ? null : headers;
}

function translateXhttpXmux(xmux) {
	if (type(xmux) !== 'object' || isEmpty(xmux))
		return null;

	const map = {
		maxConcurrency: 'max_concurrency',
		max_concurrency: 'max_concurrency',
		maxConnections: 'max_connections',
		max_connections: 'max_connections',
		cMaxReuseTimes: 'c_max_reuse_times',
		c_max_reuse_times: 'c_max_reuse_times',
		hMaxRequestTimes: 'h_max_request_times',
		h_max_request_times: 'h_max_request_times',
		hMaxReusableSecs: 'h_max_reusable_secs',
		h_max_reusable_secs: 'h_max_reusable_secs',
		hKeepAlivePeriod: 'h_keep_alive_period',
		h_keep_alive_period: 'h_keep_alive_period'
	};
	/* Range-string fields in sing-box-extended, the rest are ints. */
	const string_fields = ['max_concurrency', 'h_max_request_times', 'h_max_reusable_secs'];

	let result = {};
	for (let key in xmux) {
		let target = map[key];
		if (!target)
			continue;
		let value = (target in string_fields) ? xhttpStr(xmux[key]) : xhttpInt(xmux[key], false);
		if (value !== null)
			result[target] = value;
	}
	return isEmpty(result) ? null : result;
}

function translateXhttpTls(tls) {
	if (type(tls) !== 'object' || isEmpty(tls))
		return null;

	let result = { enabled: true };
	if (!isEmpty(tls.server_name))
		result.server_name = tls.server_name;
	if (!isEmpty(tls.alpn))
		result.alpn = tls.alpn;
	if (xhttpBool(tls.insecure))
		result.insecure = true;
	if (type(tls.utls) === 'object' && !isEmpty(tls.utls.fingerprint))
		result.utls = { enabled: true, fingerprint: tls.utls.fingerprint };
	if (type(tls.reality) === 'object' && !isEmpty(tls.reality.public_key)) {
		result.reality = { enabled: true, public_key: tls.reality.public_key };
		if (!isEmpty(tls.reality.short_id))
			result.reality.short_id = tls.reality.short_id;
	}
	return result;
}

let translateXhttpExtra;

/* Translate Xray downloadSettings (or a snake_case download object)
 * into sing-box-extended's transport.download. */
function translateXhttpDownload(download, mode) {
	if (type(download) !== 'object' || isEmpty(download))
		return null;

	let result = {};

	/* Snake_case form, as written by hand in the UI. */
	if (!isEmpty(download.server) || !isEmpty(download.host) || !isEmpty(download.path)) {
		let extra = translateXhttpExtra(download, true, mode);
		for (let key in extra)
			result[key] = extra[key];
		if (!isEmpty(download.server))
			result.server = download.server;
		if (xhttpInt(download.server_port, false) !== null)
			result.server_port = xhttpInt(download.server_port, false);
		let tls = translateXhttpTls(download.tls);
		if (tls)
			result.tls = tls;
		if (!isEmpty(download.detour))
			result.detour = download.detour;
		if (isEmpty(result.x_padding_bytes))
			result.x_padding_bytes = '100-1000';
		return isEmpty(result) ? null : result;
	}

	/* Xray downloadSettings form. */
	if (!isEmpty(download.address))
		result.server = download.address;
	if (xhttpInt(download.port, false) !== null)
		result.server_port = xhttpInt(download.port, false);

	let settings = download.xhttpSettings;
	if (type(settings) === 'object') {
		if (!isEmpty(settings.host))
			result.host = settings.host;
		if (!isEmpty(settings.path))
			result.path = settings.path;
		if (type(settings.extra) === 'object') {
			let extra = translateXhttpExtra(settings.extra, true, mode);
			for (let key in extra)
				result[key] = extra[key];
		}
	}

	if (download.security in ['tls', 'reality']) {
		let source = (download.security === 'reality')
			? (download.realitySettings || {}) : (download.tlsSettings || {});
		let tls = {
			enabled: true,
			server_name: source.serverName || result.host || result.server
		};
		if (!isEmpty(source.alpn))
			tls.alpn = source.alpn;
		if (xhttpBool(source.allowInsecure))
			tls.insecure = true;
		if (!isEmpty(source.fingerprint))
			tls.utls = { enabled: true, fingerprint: source.fingerprint };
		if (download.security === 'reality' && !isEmpty(source.publicKey)) {
			tls.reality = { enabled: true, public_key: source.publicKey };
			if (!isEmpty(source.shortId))
				tls.reality.short_id = source.shortId;
		}
		result.tls = tls;
	}

	if (!isEmpty(result) && isEmpty(result.x_padding_bytes))
		result.x_padding_bytes = '100-1000';
	return isEmpty(result) ? null : result;
}

/*
 * Translate an XHTTP "extra" object into sing-box-extended transport
 * fields. Accepts both the Xray camelCase form carried by share links
 * and the snake_case form written by hand in the UI. Server-only and
 * unknown fields are dropped instead of failing the whole node.
 */
translateXhttpExtra = function(extra, is_download, mode) {
	if (type(extra) !== 'object' || isEmpty(extra))
		return {};

	const string_map = {
		host: 'host',
		path: 'path',
		domainStrategy: 'domain_strategy',
		domain_strategy: 'domain_strategy',
		xPaddingBytes: 'x_padding_bytes',
		x_padding_bytes: 'x_padding_bytes',
		xPaddingKey: 'x_padding_key',
		x_padding_key: 'x_padding_key',
		xPaddingHeader: 'x_padding_header',
		x_padding_header: 'x_padding_header',
		xPaddingPlacement: 'x_padding_placement',
		x_padding_placement: 'x_padding_placement',
		xPaddingMethod: 'x_padding_method',
		x_padding_method: 'x_padding_method',
		uplinkHTTPMethod: 'uplink_http_method',
		uplinkHttpMethod: 'uplink_http_method',
		uplink_http_method: 'uplink_http_method',
		sessionIDPlacement: 'session_placement',
		sessionPlacement: 'session_placement',
		session_placement: 'session_placement',
		sessionIDKey: 'session_key',
		sessionKey: 'session_key',
		session_key: 'session_key',
		seqPlacement: 'seq_placement',
		seq_placement: 'seq_placement',
		seqKey: 'seq_key',
		seq_key: 'seq_key',
		uplinkDataPlacement: 'uplink_data_placement',
		uplink_data_placement: 'uplink_data_placement',
		uplinkDataKey: 'uplink_data_key',
		uplink_data_key: 'uplink_data_key',
		congestionController: 'congestion_controller',
		congestion_controller: 'congestion_controller',
		server: 'server'
	};
	const bool_map = {
		noGRPCHeader: 'no_grpc_header',
		noGrpcHeader: 'no_grpc_header',
		no_grpc_header: 'no_grpc_header',
		xPaddingObfsMode: 'x_padding_obfs_mode',
		x_padding_obfs_mode: 'x_padding_obfs_mode'
	};
	/* target -> use lower bound of an Xray range string */
	const int_map = {
		scMaxEachPostBytes: ['sc_max_each_post_bytes', false],
		sc_max_each_post_bytes: ['sc_max_each_post_bytes', false],
		scMinPostsIntervalMs: ['sc_min_posts_interval_ms', true],
		sc_min_posts_interval_ms: ['sc_min_posts_interval_ms', true],
		uplinkChunkSize: ['uplink_chunk_size', false],
		uplink_chunk_size: ['uplink_chunk_size', false],
		cwnd: ['cwnd', false],
		serverPort: ['server_port', false],
		server_port: ['server_port', false]
	};

	let result = {};
	for (let key in extra) {
		let value = extra[key];

		if (key === 'headers') {
			let headers = xhttpHeaders(value);
			if (headers)
				result.headers = headers;
		} else if (key === 'xmux') {
			let xmux = translateXhttpXmux(value);
			if (xmux)
				result.xmux = xmux;
		} else if (key === 'mode' && !is_download) {
			result.mode = normalizeXhttpMode(value);
		} else if ((key === 'downloadSettings' || key === 'download') && !is_download) {
			let download = translateXhttpDownload(value, mode || normalizeXhttpMode(extra.mode));
			if (download)
				result.download = download;
		} else if (string_map[key]) {
			let str = xhttpStr(value);
			if (str !== null)
				result[string_map[key]] = str;
		} else if (bool_map[key]) {
			let bool = xhttpBool(value);
			if (bool !== null)
				result[bool_map[key]] = bool;
		} else if (int_map[key]) {
			let num = xhttpInt(value, int_map[key][1]);
			if (num !== null)
				result[int_map[key][0]] = num;
		}
		/* Everything else (noSSEHeader, scMaxBufferedPosts,
		 * scStreamUpServerSecs, serverMaxHeaderBytes,
		 * trustedXForwardedFor, sessionIDTable/Length, h2Params,
		 * type, unknown keys) has no client-side sing-box-extended
		 * equivalent and is dropped. */
	}
	/* Uplink data in a header is only valid in packet-up mode;
	 * sing-box rejects the whole config otherwise. */
	if (mode !== 'packet-up' && result.uplink_data_placement === 'header') {
		delete result.uplink_data_placement;
		delete result.uplink_data_key;
	}
	return result;
};

/* Build the transport object with only the fields that belong to the
 * selected transport type, so stale UCI options from a previously
 * selected transport cannot leak into the generated config. */
function generate_transport(node) {
	if (isEmpty(node.transport))
		return null;

	switch (node.transport) {
	case 'grpc':
		return {
			type: 'grpc',
			service_name: node.grpc_servicename,
			idle_timeout: strToTime(node.http_idle_timeout),
			ping_timeout: strToTime(node.http_ping_timeout),
			permit_without_stream: strToBool(node.grpc_permit_without_stream)
		};
	case 'http':
		return {
			type: 'http',
			host: node.http_host,
			path: node.http_path,
			method: node.http_method,
			idle_timeout: strToTime(node.http_idle_timeout),
			ping_timeout: strToTime(node.http_ping_timeout)
		};
	case 'httpupgrade':
		return {
			type: 'httpupgrade',
			host: node.httpupgrade_host,
			path: node.http_path,
			headers: node.ws_host ? { Host: node.ws_host } : null
		};
	case 'ws':
		return {
			type: 'ws',
			path: getWebsocketTransportPath(node),
			headers: node.ws_host ? { Host: node.ws_host } : null,
			max_early_data: strToInt(getWebsocketEarlyData(node)),
			early_data_header_name: node.websocket_early_data_header
		};
	case 'quic':
		return { type: 'quic' };
	case 'xhttp': {
		/* The pinned kernel resolves xhttp "auto" unconditionally to
		 * packet-up; Xray resolves Reality to stream-one. Translate
		 * here so Reality nodes match Xray/v2rayN behaviour. */
		const effective_mode = (mode) => {
			mode = normalizeXhttpMode(mode);
			return (mode === 'auto' && node.tls_reality === '1') ? 'stream-one' : mode;
		};
		let transport = {
			type: 'xhttp',
			host: node.httpupgrade_host,
			path: node.http_path,
			mode: effective_mode(node.xhttp_mode),
			x_padding_bytes: (isEmpty(node.xhttp_padding_bytes) || node.xhttp_padding_bytes === '0')
				? '100-1000' : node.xhttp_padding_bytes
		};

		if (!isEmpty(node.xhttp_extra)) {
			let extra = null;
			try {
				extra = json(node.xhttp_extra);
			} catch (e) {
				die(sprintf("Invalid XHTTP advanced JSON in node '%s': %s", node.label || node['.name'], e));
			}
			if (type(extra) !== 'object' || isEmpty(extra))
				die(sprintf("XHTTP advanced options in node '%s' must be a non-empty JSON object.", node.label || node['.name']));

			let translated = translateXhttpExtra(extra, false,
				effective_mode(extra.mode || node.xhttp_mode));
			for (let key in translated)
				transport[key] = translated[key];
			transport.mode = effective_mode(extra.mode || node.xhttp_mode);
		}
		return transport;
	}
	default:
		return null;
	}
}
/* XHTTP helpers end */

/* const features = ubus.call('luci.homeproxy', 'singbox_get_features') || {}; */

/* UCI config start */
const uci = cursor();

const uciconfig = 'homeproxy';
uci.load(uciconfig);

const uciinfra = 'infra',
      ucimain = 'config',
      ucicontrol = 'control';

const ucidnssetting = 'dns',
      ucidnsserver = 'dns_server',
      ucidnsrule = 'dns_rule';

const uciroutingsetting = 'routing',
      uciroutingnode = 'routing_node',
      uciroutingrule = 'routing_rule';

const ucinode = 'node';
const uciruleset = 'ruleset';

const routing_mode = uci.get(uciconfig, ucimain, 'routing_mode') || 'bypass_mainland_china';

let wan_dns = ubus.call('network.interface', 'status', {'interface': 'wan'})?.['dns-server']?.[0];
if (!wan_dns)
	wan_dns = (routing_mode in ['proxy_mainland_china', 'global']) ? '8.8.8.8' : '223.5.5.5';

const dns_port = uci.get(uciconfig, uciinfra, 'dns_port') || '5333';

const ntp_server = uci.get(uciconfig, uciinfra, 'ntp_server') || 'time.apple.com';

const ipv6_support = uci.get(uciconfig, ucimain, 'ipv6_support') || '0';
/* Dual-stack opt-in: only meaningful with ipv6_support on and a node
 * server that has IPv6 egress. Default off keeps foreign domains on
 * IPv4 while domestic IPv6 goes direct (see DNS rules below). */
const ipv6_proxy = uci.get(uciconfig, ucimain, 'ipv6_proxy') || '0';

let main_node, main_select_node, main_udp_node, dedicated_udp_node, default_outbound, default_outbound_dns,
    domain_strategy, dns_server, china_dns_server, dns_default_strategy, dns_default_server,
    dns_disable_cache, dns_disable_cache_expire, dns_client_subnet,
    cache_file_store_dns, direct_domain_list, proxy_domain_list;

if (routing_mode !== 'custom') {
	/* Main strategy: urltest/fallback/select. Legacy configs stored a
	 * node section name in main_node; treat that as select + that node.
	 * "nil"/empty keeps the legacy disabled meaning (enable switch). */
	const raw_main_node = uci.get(uciconfig, ucimain, 'main_node') || 'nil';
	main_select_node = uci.get(uciconfig, ucimain, 'main_select_node');
	if (raw_main_node in ['urltest', 'fallback', 'select', 'nil']) {
		main_node = raw_main_node;
	} else if (uci.get(uciconfig, raw_main_node, 'type')) {
		main_node = 'select';
		main_select_node = raw_main_node;
	} else {
		main_node = 'nil';
	}
	main_udp_node = uci.get(uciconfig, ucimain, 'main_udp_node') || 'nil';
	dedicated_udp_node = !isEmpty(main_udp_node) && !(main_udp_node in ['same', main_node]);

	dns_server = uci.get(uciconfig, ucimain, 'dns_server');
	if (isEmpty(dns_server) || dns_server === 'wan')
		dns_server = wan_dns;

	if (routing_mode === 'bypass_mainland_china') {
		china_dns_server = uci.get(uciconfig, ucimain, 'china_dns_server');
		if (isEmpty(china_dns_server) || type(china_dns_server) !== 'string' || china_dns_server === 'wan')
			china_dns_server = wan_dns;
	}
	dns_default_strategy = uci.get(uciconfig, ucidnssetting, 'default_strategy') ||
		((ipv6_support !== '1') ? 'ipv4_only' : null);

	direct_domain_list = trim(readfile(HP_DIR + '/resources/direct_list.txt'));
	if (direct_domain_list)
		direct_domain_list = split(direct_domain_list, /[\r\n]/);

	proxy_domain_list = trim(readfile(HP_DIR + '/resources/proxy_list.txt'));
	if (proxy_domain_list)
		proxy_domain_list = split(proxy_domain_list, /[\r\n]/);
} else {
	/* DNS settings */
	dns_default_strategy = uci.get(uciconfig, ucidnssetting, 'default_strategy');
	dns_default_server = uci.get(uciconfig, ucidnssetting, 'default_server');
	dns_disable_cache = uci.get(uciconfig, ucidnssetting, 'disable_cache');
	dns_disable_cache_expire = uci.get(uciconfig, ucidnssetting, 'disable_cache_expire');
	dns_client_subnet = uci.get(uciconfig, ucidnssetting, 'client_subnet');
	cache_file_store_dns = uci.get(uciconfig, ucidnssetting, 'cache_file_store_dns') || uci.get(uciconfig, ucidnssetting, 'cache_file_store_rdrc');

	/* Routing settings */
	default_outbound = uci.get(uciconfig, uciroutingsetting, 'default_outbound') || 'nil';
	default_outbound_dns = uci.get(uciconfig, uciroutingsetting, 'default_outbound_dns') || 'default-dns';
	domain_strategy = uci.get(uciconfig, uciroutingsetting, 'domain_strategy');
}

const proxy_mode = uci.get(uciconfig, ucimain, 'proxy_mode') || 'redirect_tproxy',
      default_interface = uci.get(uciconfig, ucicontrol, 'bind_interface');

const mixed_port = uci.get(uciconfig, uciinfra, 'mixed_port') || '5330';

let self_mark, redirect_port, tproxy_port, tun_name,
    tun_addr4, tun_addr6, tun_mtu, tcpip_stack,
    endpoint_independent_nat, udp_timeout;

if (routing_mode === 'custom')
	udp_timeout = uci.get(uciconfig, uciroutingsetting, 'udp_timeout');
else
	udp_timeout = uci.get(uciconfig, 'infra', 'udp_timeout');

if (match(proxy_mode, /redirect/)) {
	self_mark = uci.get(uciconfig, 'infra', 'self_mark') || '100';
	redirect_port = uci.get(uciconfig, 'infra', 'redirect_port') || '5331';
}
if (match(proxy_mode, /tproxy/))
	if (main_udp_node !== 'nil' || routing_mode === 'custom')
		tproxy_port = uci.get(uciconfig, 'infra', 'tproxy_port') || '5332';
if (match(proxy_mode, /tun/)) {
	tun_name = uci.get(uciconfig, uciinfra, 'tun_name') || 'singtun0';
	tun_addr4 = uci.get(uciconfig, uciinfra, 'tun_addr4') || '172.19.0.1/30';
	tun_addr6 = uci.get(uciconfig, uciinfra, 'tun_addr6') || 'fdfe:dcba:9876::1/126';
	tun_mtu = uci.get(uciconfig, uciinfra, 'tun_mtu') || '9000';
	tcpip_stack = 'system';
	if (routing_mode === 'custom') {
		tcpip_stack = uci.get(uciconfig, uciroutingsetting, 'tcpip_stack') || 'system';
		endpoint_independent_nat = uci.get(uciconfig, uciroutingsetting, 'endpoint_independent_nat');
	}
}

const log_level = uci.get(uciconfig, ucimain, 'log_level') || 'warn';
/* UCI config end */

/* Expand main_urltest_nodes entries: "group:<section>" expands to the
 * group's nodes in group order; plain entries are node sections.
 * Deleted nodes/groups and duplicates are dropped. */
function expand_main_nodes(entries) {
	const result = [];
	const add_node = (name) => {
		if (!isEmpty(name) && uci.get(uciconfig, name, 'type') &&
		    !~index(result, name))
			push(result, name);
	};
	for (let entry in (entries || [])) {
		if (type(entry) === 'string' && substr(entry, 0, 6) === 'group:') {
			const group = uci.get_all(uciconfig, substr(entry, 6)) || {};
			if (group['.type'] === 'node_group') {
				const nodes = (type(group.nodes) === 'array') ? group.nodes :
					(isEmpty(group.nodes) ? [] : [group.nodes]);
				for (let name in nodes)
					add_node(name);
			}
		} else {
			add_node(entry);
		}
	}
	return result;
}

/* Rule split (preset modes only; custom routing keeps its own rules).
 * Enabled rules in UCI order; first match wins. Match descriptors are
 * resolved here so DNS, outbound and route generation share them. */
const split_presets = ['google', 'openai', 'youtube', 'telegram', 'github',
	'microsoft', 'apple', 'netflix', 'google-gemini', 'anthropic',
	'twitter-x', 'twitter', 'x', 'xai'];
/* Legacy quick-add stored preset=google under preset-named labels;
 * migrate by exact label so old rules generate their named preset.
 * Custom labels keep the stored preset. */
const split_preset_labels = {
	Google: 'google', OpenAI: 'openai', YouTube: 'youtube',
	Telegram: 'telegram', GitHub: 'github', Microsoft: 'microsoft',
	Apple: 'apple', Netflix: 'netflix', Gemini: 'google-gemini',
	Claude: 'anthropic', 'Twitter/X': 'twitter-x', Grok: 'xai'
};
const split_rules = [];
const split_rulesets = [];
if (routing_mode !== 'custom') {
	const seen_ruleset = {};
	uci.foreach(uciconfig, 'routing_split_rule', (cfg) => {
		if (cfg.enabled !== '1')
			return;
		const strategy = (cfg.strategy in ['urltest', 'fallback', 'select', 'direct', 'reject'])
			? cfg.strategy : 'urltest';
		/* A proxy-class rule whose exit node/group was deleted is
		 * inert: emit no DNS/route rule for it, so matched traffic
		 * falls back to the main strategy instead of leaking direct. */
		let nodes = [];
		if (strategy in ['urltest', 'fallback'])
			nodes = expand_main_nodes((type(cfg.nodes) === 'array') ? cfg.nodes :
				(isEmpty(cfg.nodes) ? [] : [cfg.nodes]));
		else if (strategy === 'select' && uci.get(uciconfig, cfg.select_node, 'type'))
			nodes = [cfg.select_node];
		if (!(strategy in ['direct', 'reject']) && !length(nodes))
			return;
		let match_desc = null;
		const effective_preset = split_preset_labels[cfg.label] || cfg.preset;
		if (cfg.match_type === 'preset' && effective_preset in split_presets) {
			/* Twitter/X is one preset backed by both rule sets;
			 * legacy twitter/x values map to the same combination. */
			const preset_sets = (effective_preset in ['twitter-x', 'twitter', 'x'])
				? ['twitter', 'x'] : [effective_preset];
			const tags = [];
			for (let preset_set in preset_sets) {
				const tag = 'geosite-' + preset_set;
				push(tags, tag);
				if (!seen_ruleset[tag]) {
					seen_ruleset[tag] = true;
					push(split_rulesets, {
						type: 'remote', tag: tag, format: 'binary',
						url: 'https://fastly.jsdelivr.net/gh/1715173329/sing-geosite@rule-set-unstable/geosite-' + preset_set + '.srs',
						update_interval: '1d'
					});
				}
			}
			match_desc = { rule_set: (length(tags) === 1) ? tags[0] : tags };
		} else if (cfg.match_type === 'remote_ruleset' &&
			   type(cfg.ruleset_url) === 'string' &&
			   match(cfg.ruleset_url, /^https?:\/\//)) {
			let tag = seen_ruleset[cfg.ruleset_url];
			if (!tag) {
				tag = 'split-' + cfg['.name'] + '-rule';
				seen_ruleset[cfg.ruleset_url] = tag;
				push(split_rulesets, {
					type: 'remote', tag: tag, format: 'binary',
					url: cfg.ruleset_url, update_interval: '1d'
				});
			}
			match_desc = { rule_set: tag };
		} else if (cfg.match_type === 'custom_domain') {
			const raw = (type(cfg.domain_suffix) === 'array') ? cfg.domain_suffix :
				(isEmpty(cfg.domain_suffix) ? [] : [cfg.domain_suffix]);
			const suffixes = [];
			for (let domain in raw) {
				domain = trim(domain);
				if (substr(domain, 0, 2) === '*.')
					domain = substr(domain, 2);
				if (!isEmpty(domain) && !~index(suffixes, domain))
					push(suffixes, domain);
			}
			if (length(suffixes))
				match_desc = { domain_suffix: suffixes };
		}
		if (!match_desc)
			return;
		push(split_rules, {
			name: cfg['.name'], strategy: strategy, match: match_desc, nodes: nodes,
			tag: 'split-' + cfg['.name'] + '-out'
		});
	});
}

/* Config helper start */
function parse_port(strport) {
	if (type(strport) !== 'array' || isEmpty(strport))
		return null;

	let ports = [];
	for (let i in strport)
		push(ports, int(i));

	return ports;

}

function parse_dnsserver(server_addr, default_protocol) {
	if (isEmpty(server_addr))
		return null;

	if (!match(server_addr, /:\/\//))
		server_addr = (default_protocol || 'udp') + '://' + (validation('ip6addr', server_addr) ? `[${server_addr}]` : server_addr);
	server_addr = parseURL(server_addr);

	return {
		type: server_addr.protocol,
		server: server_addr.hostname,
		server_port: strToInt(server_addr.port),
		path: (server_addr.pathname !== '/') ? server_addr.pathname : null,
	}
}

function parse_dnsquery(strquery) {
	if (type(strquery) !== 'array' || isEmpty(strquery))
		return null;

	let querys = [];
	for (let i in strquery)
		isnan(int(i)) ? push(querys, i) : push(querys, int(i));

	return querys;

}

function generate_endpoint(node) {
	if (type(node) !== 'object' || isEmpty(node))
		return null;

	const endpoint = {
		type: node.type,
		tag: 'cfg-' + node['.name'] + '-out',
		routing_mark: strToInt(self_mark),
		address: node.wireguard_local_address,
		mtu: strToInt(node.wireguard_mtu),
		private_key: node.wireguard_private_key,
		peers: (node.type === 'wireguard') ? [
			{
				address: node.address,
				port: strToInt(node.port),
				allowed_ips: !isEmpty(node.wireguard_allowed_ips)
					? node.wireguard_allowed_ips : [
					'0.0.0.0/0',
					'::/0'
				],
				persistent_keepalive_interval: strToInt(node.wireguard_persistent_keepalive_interval),
				public_key: node.wireguard_peer_public_key,
				pre_shared_key: node.wireguard_pre_shared_key,
			}
		] : null,
		system: (node.type === 'wireguard') ? false : null
	};

	return endpoint;
}

const direct_overrides = {};

function generate_outbound(node) {
	if (type(node) !== 'object' || isEmpty(node))
		return null;

	/* Protocols whose TLS is mandatory in the UI; do not let a missing
	 * or stale tls flag generate a plaintext outbound for them. */
	const tls_enabled = (node.tls === '1') ||
		(node.type in ['anytls', 'hysteria', 'hysteria2', 'shadowtls', 'tuic']);
	const tls_alpn = (type(node.tls_alpn) === 'string' && !isEmpty(node.tls_alpn))
		? split(node.tls_alpn, ',') : node.tls_alpn;
	const multiplex_enabled = (node.multiplex === '1') &&
		(node.type in ['shadowsocks', 'trojan', 'vless', 'vmess']);
	const udp_over_tcp_enabled = (node.udp_over_tcp === '1') && !multiplex_enabled &&
		(node.type in ['shadowsocks', 'socks']);

	const outbound = {
		type: node.type,
		tag: 'cfg-' + node['.name'] + '-out',
		routing_mark: strToInt(self_mark),

		server: node.address,
		server_port: strToInt(node.port),
		/* Hysteria(2) */
		server_ports: node.hysteria_hopping_port,

		username: (node.type !== 'ssh') ? node.username : null,
		user: (node.type === 'ssh') ? node.username : null,
		password: node.password,

		/* AnyTLS */
		idle_session_check_interval: strToTime(node.anytls_idle_session_check_interval),
		idle_session_timeout: strToTime(node.anytls_idle_session_timeout),
		min_idle_session: strToInt(node.anytls_min_idle_session),
		/* Hysteria (2) */
		hop_interval: strToTime(node.hysteria_hop_interval),
		up_mbps: strToInt(node.hysteria_up_mbps),
		down_mbps: strToInt(node.hysteria_down_mbps),
		/* Hysteria obfs is a plain string, Hysteria2 obfs is an object;
		 * decide by protocol type, not by which UCI fields are present. */
		obfs: (node.type === 'hysteria2' && !isEmpty(node.hysteria_obfs_password)) ? {
			type: node.hysteria_obfs_type || 'salamander',
			password: node.hysteria_obfs_password
		} : ((node.type === 'hysteria') ? node.hysteria_obfs_password : null),
		auth: (node.hysteria_auth_type === 'base64') ? node.hysteria_auth_payload : null,
		auth_str: (node.hysteria_auth_type === 'string') ? node.hysteria_auth_payload : null,
		recv_window_conn: strToInt(node.hysteria_recv_window_conn),
		recv_window: strToInt(node.hysteria_recv_window || node.hysteria_revc_window),
		disable_mtu_discovery: strToBool(node.hysteria_disable_mtu_discovery),
		/* Shadowsocks */
		method: node.shadowsocks_encrypt_method,
		plugin: node.shadowsocks_plugin,
		plugin_opts: node.shadowsocks_plugin_opts,
		/* ShadowTLS / Socks */
		version: (node.type === 'shadowtls') ? strToInt(node.shadowtls_version) : ((node.type === 'socks') ? node.socks_version : null),
		/* SSH */
		client_version: node.ssh_client_version,
		host_key: node.ssh_host_key,
		host_key_algorithms: node.ssh_host_key_algo,
		private_key: node.ssh_priv_key,
		private_key_passphrase: node.ssh_priv_key_pp,
		/* Tuic */
		uuid: node.uuid,
		congestion_control: node.tuic_congestion_control,
		udp_relay_mode: node.tuic_udp_relay_mode,
		udp_over_stream: isEmpty(node.tuic_udp_relay_mode) ? strToBool(node.tuic_udp_over_stream) : null,
		zero_rtt_handshake: strToBool(node.tuic_enable_zero_rtt),
		heartbeat: strToTime(node.tuic_heartbeat),
		/* VLESS / VMess */
		flow: (node.type === 'vless' && (isEmpty(node.transport) || node.transport === 'xhttp')) ? node.vless_flow : null,
		alter_id: strToInt(node.vmess_alterid),
		security: node.vmess_encrypt,
		global_padding: strToBool(node.vmess_global_padding),
		authenticated_length: strToBool(node.vmess_authenticated_length),
		packet_encoding: node.packet_encoding,

		multiplex: multiplex_enabled ? {
			enabled: true,
			protocol: node.multiplex_protocol,
			max_connections: strToInt(node.multiplex_max_connections),
			min_streams: strToInt(node.multiplex_min_streams),
			max_streams: strToInt(node.multiplex_max_streams),
			padding: strToBool(node.multiplex_padding),
			brutal: (node.multiplex_brutal === '1') ? {
				enabled: true,
				up_mbps: strToInt(node.multiplex_brutal_up),
				down_mbps: strToInt(node.multiplex_brutal_down)
			} : null
		} : null,
		tls: tls_enabled ? {
			enabled: true,
			server_name: node.tls_sni,
			insecure: strToBool(node.tls_insecure),
			alpn: tls_alpn,
			min_version: node.tls_min_version,
			max_version: node.tls_max_version,
			cipher_suites: node.tls_cipher_suites,
			certificate_path: (node.tls_self_sign === '1') ? node.tls_cert_path : null,
			ech: (node.tls_ech === '1') ? {
				enabled: true,
				config: node.tls_ech_config,
				config_path: node.tls_ech_config_path
			} : null,
			/* uTLS is TCP-only; it breaks XHTTP over h3/QUIC. Keep it for h2. */
			utls: (!isEmpty(node.tls_utls) && !(node.type in ['hysteria', 'hysteria2', 'tuic']) &&
				!(node.transport === 'xhttp' && type(tls_alpn) === 'array' && ('h3' in tls_alpn))) ? {
				enabled: true,
				fingerprint: node.tls_utls
			} : null,
			reality: (node.tls_reality === '1' && (node.type in ['anytls', 'vless'])) ? {
				enabled: true,
				public_key: node.tls_reality_public_key,
				short_id: node.tls_reality_short_id
			} : null
		} : null,
		transport: (node.type in ['trojan', 'vless', 'vmess']) ? generate_transport(node) : null,
		udp_over_tcp: udp_over_tcp_enabled ? {
			enabled: true,
			version: strToInt(node.udp_over_tcp_version)
		} : null,
		tcp_fast_open: strToBool(node.tcp_fast_open),
		tcp_multi_path: strToBool(node.tcp_multi_path),
		udp_fragment: strToBool(node.udp_fragment)
	};

	if (node.type === 'direct' && (!isEmpty(node.override_address) || !isEmpty(node.override_port)))
		direct_overrides[node['.name']] = {
			override_address: node.override_address,
			override_port: strToInt(node.override_port)
		};

	/* ShadowTLS wraps another outbound; without a detour the node
	 * cannot be used on its own. The detour node outbound itself is
	 * materialized after the main outbounds are assembled. */
	if (node.type === 'shadowtls' && !isEmpty(node.shadowtls_detour_node) &&
	    node.shadowtls_detour_node !== node['.name'])
		outbound.detour = 'cfg-' + node.shadowtls_detour_node + '-out';

	/* Drop fields that do not belong to this protocol type, so stale
	 * UCI options left over from another type cannot leak into the
	 * generated config and make sing-box reject it. */
	const common_fields = ['type', 'tag', 'routing_mark', 'server', 'server_port',
		'tcp_fast_open', 'tcp_multi_path', 'udp_fragment'];
	const type_fields = {
		direct: [],
		anytls: ['password', 'idle_session_check_interval', 'idle_session_timeout',
			'min_idle_session', 'tls'],
		http: ['username', 'password', 'tls'],
		hysteria: ['server_ports', 'hop_interval', 'up_mbps', 'down_mbps', 'obfs',
			'auth', 'auth_str', 'recv_window_conn', 'recv_window',
			'disable_mtu_discovery', 'tls'],
		hysteria2: ['server_ports', 'hop_interval', 'up_mbps', 'down_mbps', 'obfs',
			'password', 'tls'],
		shadowsocks: ['password', 'method', 'plugin', 'plugin_opts', 'multiplex',
			'udp_over_tcp'],
		shadowtls: ['password', 'version', 'tls', 'detour'],
		socks: ['username', 'password', 'version', 'udp_over_tcp'],
		ssh: ['user', 'password', 'client_version', 'host_key',
			'host_key_algorithms', 'private_key', 'private_key_passphrase'],
		trojan: ['password', 'multiplex', 'tls', 'transport'],
		tuic: ['password', 'uuid', 'congestion_control', 'udp_relay_mode',
			'udp_over_stream', 'zero_rtt_handshake', 'heartbeat', 'tls'],
		vless: ['uuid', 'flow', 'packet_encoding', 'multiplex', 'tls', 'transport'],
		vmess: ['uuid', 'alter_id', 'security', 'global_padding',
			'authenticated_length', 'packet_encoding', 'multiplex', 'tls',
			'transport']
	};
	const allowed = type_fields[node.type];
	if (allowed) {
		for (let key in outbound) {
			if (!(key in common_fields) && !(key in allowed))
				delete outbound[key];
			/* Direct outbounds have no server endpoint. */
			if (node.type === 'direct' && (key in ['server', 'server_port']))
				delete outbound[key];
		}
	}

	return outbound;
}

function get_outbound(cfg) {
	if (isEmpty(cfg))
		return null;

	if (type(cfg) === 'array') {
		if ('any-out' in cfg)
			return 'any';

		let outbounds = [];
		for (let i in cfg)
			push(outbounds, get_outbound(i));
		return outbounds;
	} else {
		switch (cfg) {
		case 'block-out':
		case 'direct-out':
			return cfg;
		default:
			const node = uci.get(uciconfig, cfg, 'node');
			if (isEmpty(node))
				die(sprintf("%s's node is missing, please check your configuration.", cfg));
			else if (node === 'urltest')
				return 'cfg-' + cfg + '-out';
			else
				return 'cfg-' + node + '-out';
		}
	}
}

function get_direct_override(outbound_selector) {
	if (type(outbound_selector) === 'array' || isEmpty(outbound_selector))
		return null;

	switch (outbound_selector) {
	case 'direct-out':
	case 'block-out':
		return null;
	default:
		const node = uci.get(uciconfig, outbound_selector, 'node');
		return (!isEmpty(node) && node !== 'urltest') ? (direct_overrides[node] || null) : null;
	}
}

function get_resolver(cfg) {
	if (isEmpty(cfg))
		return null;

	switch (cfg) {
	case 'default-dns':
	case 'system-dns':
		return cfg;
	default:
		return 'cfg-' + cfg + '-dns';
	}
}

function parse_headers(headers) {
	if (isEmpty(headers))
		return null;

	if (type(headers) === 'object')
		return headers;

	const lines = (type(headers) === 'array') ? headers : [headers];
	const out = {};
	for (let line in lines) {
		const pos = index(line, ':');
		if (pos > 0)
			out[trim(substr(line, 0, pos))] = trim(substr(line, pos + 1));
	}

	return isEmpty(out) ? null : out;
}

function get_ruleset(cfg) {
	if (isEmpty(cfg))
		return null;

	let rules = [];
	for (let i in cfg)
		push(rules, isEmpty(i) ? null : 'cfg-' + i + '-rule');
	return rules;
}

function isDirectOutboundTag(tag) {
	if (isEmpty(tag) || tag === 'block-out')
		return false;
	if (tag === 'direct-out')
		return true;

	let node_name = tag;
	if (match(node_name, /^cfg-.+-out$/))
		node_name = substr(node_name, 4, length(node_name) - 8);

	if (node_name === 'main-out') {
		if (isEmpty(main_node) || main_node === 'urltest' || main_node === 'fallback')
			return false;
		node_name = main_select_node;
	}

	const routing_node = uci.get_all(uciconfig, node_name);
	if (!isEmpty(routing_node) && !isEmpty(routing_node.node) && routing_node.node !== 'urltest')
		node_name = routing_node.node;

	const node = uci.get_all(uciconfig, node_name);
	return !isEmpty(node) && node.type === 'direct';
}

const http_clients = [];
const http_seen = {};

function http_client_for(detour) {
	if (isEmpty(detour))
		detour = (routing_mode === 'custom') ? (get_outbound(default_outbound) || 'direct-out') : 'direct-out';
	if (detour === 'block-out')
		detour = 'direct-out';

	const tag = 'hp-' + detour;
	if (http_seen[detour])
		return tag;

	http_seen[detour] = true;
	const client = { tag: tag };
	if (!(isEmpty(self_mark) && isDirectOutboundTag(detour)))
		client.detour = detour;

	push(http_clients, client);
	return tag;
}
/* Config helper end */

/*
 * Node delay-test mode: generate_client.uc node-test <node>...
 * Writes a minimal config containing only the requested node outbounds
 * (plus ShadowTLS detours) and a Clash API on HP_NODE_TEST_PORT, so the
 * rpcd node_delay method can probe nodes that are not part of the
 * running client config. Output path: HP_NODE_TEST_OUTPUT.
 */
/* NB: no leading dashes, some ucode builds eat --options after the script name */
if (length(ARGV) && (ARGV[0] === 'node-test' || ARGV[0] === '--node-test')) {
	/* Keep the routing mark so the temporary instance bypasses the
	 * main service's redirect/tproxy rules instead of looping into it. */
	if (isEmpty(self_mark))
		self_mark = uci.get(uciconfig, uciinfra, 'self_mark') || '100';

	const test_outbounds = [{ type: 'direct', tag: 'direct-out' }];
	const test_endpoints = [];
	const test_seen = {};

	function add_test_node(name) {
		if (isEmpty(name) || test_seen[name])
			return;
		test_seen[name] = true;

		const node_cfg = uci.get_all(uciconfig, name) || {};
		if (isEmpty(node_cfg.type))
			return;

		if (node_cfg.type === 'wireguard')
			push(test_endpoints, generate_endpoint(node_cfg));
		else
			push(test_outbounds, generate_outbound(node_cfg));

		if (node_cfg.type === 'shadowtls')
			add_test_node(node_cfg.shadowtls_detour_node);
	}

	for (let i = 1; i < length(ARGV); i++)
		add_test_node(ARGV[i]);

	if (length(test_outbounds) < 2 && !length(test_endpoints))
		die('node-test: no valid node given');

	/* Selector + mixed inbound let the delay probe reuse one
	   connection per node (unified-delay style) via SOCKS5. */
	const selector_members = map(filter(test_outbounds, (o) => o.tag !== 'direct-out'), (o) => o.tag);
	if (length(selector_members))
		push(test_outbounds, { type: 'selector', tag: 'test-out', outbounds: selector_members, default: selector_members[0] });

	const test_config = {
		log: { disabled: true },
		inbounds: [{ type: 'mixed', tag: 'test-in', listen: '127.0.0.1', listen_port: int(getenv('HP_NODE_TEST_MIXED') || '19092') }],
		dns: {
			servers: [
				{ tag: 'default-dns', type: 'udp', server: wan_dns },
				{ tag: 'system-dns', type: 'local' }
			],
			final: 'default-dns',
			strategy: (ipv6_support !== '1') ? 'ipv4_only' : null
		},
		outbounds: test_outbounds,
		endpoints: length(test_endpoints) ? test_endpoints : null,
		route: { final: length(selector_members) ? 'test-out' : 'direct-out', default_domain_resolver: 'default-dns' },
		experimental: {
			clash_api: {
				external_controller: '127.0.0.1:' + (getenv('HP_NODE_TEST_PORT') || '19091')
			}
		},
		http_clients: length(http_clients) ? http_clients : null
	};

	system('mkdir -p ' + RUN_DIR);
	writefile(getenv('HP_NODE_TEST_OUTPUT') || (RUN_DIR + '/node-test.json'),
		sprintf('%.J\n', removeBlankAttrs(test_config)));
	exit(0);
}

const config = {};

/* Log */
config.log = {
	disabled: false,
	level: log_level,
	output: RUN_DIR + '/sing-box-c.log',
	timestamp: true
};

/* NTP */
if (!isEmpty(ntp_server))
	config.ntp = {
		enabled: true,
		server: ntp_server,
		detour: 'direct-out',
		domain_resolver: 'default-dns',
	};

/* DNS start */
/* Default settings */
config.dns = {
	servers: [
		{
			tag: 'default-dns',
			type: 'udp',
			server: wan_dns,
			detour: self_mark ? 'direct-out' : null
		},
		{
			tag: 'system-dns',
			type: 'local',
			detour: self_mark ? 'direct-out' : null
		}
	],
	rules: [],
	/* With IPv6 support on, an ipv4_only strategy would strip AAAA
	 * answers even for direct-class domains routed to china-dns
	 * (verified against the pinned core), defeating both the
	 * domestic-IPv6-direct and dual-stack paths. prefer_ipv4 keeps
	 * internal resolution IPv4-first; LAN AAAA answers are governed
	 * by the exit-class rules below. */
	strategy: (routing_mode !== 'custom' && ipv6_support === '1' &&
		dns_default_strategy === 'ipv4_only') ? 'prefer_ipv4' : dns_default_strategy,
	disable_cache: strToBool(dns_disable_cache),
	disable_expire: strToBool(dns_disable_cache_expire),
	client_subnet: dns_client_subnet
};

/* dns.strategy only affects internal resolution; the DNS inbound
 * still answers AAAA to LAN clients, which then prefer IPv6
 * destinations that IPv4-only node egress cannot reach.
 *
 * AAAA handling in preset modes with IPv6 support on:
 * - ipv6_proxy on (dual-stack): AAAA is answered for every class;
 *   domestic IPv6 still goes direct at the nft layer, foreign IPv6
 *   enters the proxy.
 * - ipv6_proxy off: AAAA/HTTPS answers follow the exit class (see
 *   the structured rules in the main_node block below): direct-class
 *   domains keep AAAA via china-dns/default-dns, proxy-class AAAA
 *   and SVCB/HTTPS (ipv6hint) are rejected so LAN clients fall back
 *   to IPv4 through the node. This overrides an explicit
 *   prefer_ipv4 default_strategy for LAN answers; ipv6_only keeps
 *   its meaning and only rejects A.
 * Custom mode and IPv6-support-off keep the legacy behaviour:
 * ipv4_only rejects all AAAA, ipv6_only rejects all A. */
const aaaa_by_exit = routing_mode !== 'custom' && ipv6_support === '1' &&
	ipv6_proxy !== '1' && dns_default_strategy !== 'ipv6_only';
if (!aaaa_by_exit && !(routing_mode !== 'custom' && ipv6_support === '1' &&
		ipv6_proxy === '1' && dns_default_strategy === 'ipv4_only')) {
	if (dns_default_strategy === 'ipv4_only')
		push(config.dns.rules, { query_type: [28], action: 'reject' });
	else if (dns_default_strategy === 'ipv6_only')
		push(config.dns.rules, { query_type: [1], action: 'reject' });
}

if (!isEmpty(main_node)) {
	/* Main DNS */
	push(config.dns.servers, {
		tag: 'main-dns',
		domain_resolver: {
			server: 'default-dns',
			strategy: (ipv6_support !== '1') ? 'ipv4_only' : null
		},
		detour: 'main-out',
		...parse_dnsserver(dns_server, 'tcp')
	});
	config.dns.final = 'main-dns';

	/* Split DNS follows the exit, ahead of preset DNS rules;
	 * evaluate/match_response stays later. With aaaa_by_exit, a
	 * proxy-class split rule rejects AAAA/HTTPS first (first match
	 * wins, so split order still decides), a direct split rule
	 * answers AAAA via the direct resolver. */
	for (let rule in split_rules) {
		if (rule.strategy === 'reject')
			push(config.dns.rules, { ...rule.match, action: 'reject' });
		else if (rule.strategy === 'direct')
			push(config.dns.rules, { ...rule.match, action: 'route',
				server: (routing_mode === 'bypass_mainland_china') ? 'china-dns' : 'default-dns' });
		else {
			if (aaaa_by_exit)
				push(config.dns.rules, { ...rule.match,
					query_type: [28, 64, 65], action: 'reject' });
			push(config.dns.rules, { ...rule.match, action: 'route', server: 'main-dns' });
		}
	}

	if (length(direct_domain_list))
		push(config.dns.rules, {
			rule_set: 'direct-domain',
			action: 'route',
			server: (routing_mode === 'bypass_mainland_china') ? 'china-dns' : 'default-dns'
		});

	/* Filter out SVCB/HTTPS queries for "exquisite" Apple devices.
	 * With aaaa_by_exit the structured rejects below cover this;
	 * with dual-stack the ipv6hint is fine (IPv6 enters the proxy). */
	if (!aaaa_by_exit && ipv6_proxy !== '1' &&
	    (routing_mode === 'gfwlist' || length(proxy_domain_list)))
		push(config.dns.rules, {
			rule_set: (routing_mode !== 'gfwlist') ? 'proxy-domain' : null,
			query_type: [64, 65],
			action: 'reject'
		});

	/* Proxy list is proxy-class: reject its AAAA/HTTPS before the
	 * geosite-cn direct answer below can claim the domain. */
	if (aaaa_by_exit && length(proxy_domain_list) &&
	    routing_mode !== 'bypass_mainland_china')
		push(config.dns.rules, {
			rule_set: 'proxy-domain',
			query_type: [28, 64, 65],
			action: 'reject'
		});

	if (routing_mode === 'bypass_mainland_china') {
		push(config.dns.servers, {
			tag: 'china-dns',
			domain_resolver: {
				server: 'default-dns',
				strategy: 'prefer_ipv6'
			},
			detour: self_mark ? 'direct-out' : null,
			...parse_dnsserver(china_dns_server)
		});

		if (length(proxy_domain_list)) {
			if (aaaa_by_exit)
				push(config.dns.rules, {
					rule_set: 'proxy-domain',
					query_type: [28, 64, 65],
					action: 'reject'
				});
			push(config.dns.rules, {
				rule_set: 'proxy-domain',
				action: 'route',
				server: 'main-dns'
			});
		}

		/* Direct-class: domestic domains keep AAAA (and HTTPS
		 * records) via china-dns; nft sends domestic IPv6 direct. */
		push(config.dns.rules, {
			rule_set: 'geosite-cn',
			action: 'route',
			server: 'china-dns'
		});
		if (aaaa_by_exit) {
			/* Domains geosite-cn misses: evaluate the AAAA answer
			 * and keep it only when it lands in geoip-cn. */
			push(config.dns.rules, {
				query_type: [28],
				action: 'evaluate',
				server: 'main-dns'
			});
			push(config.dns.rules, {
				type: 'logical',
				mode: 'and',
				rules: [
					{
						rule_set: 'geosite-noncn',
						invert: true
					},
					{
						match_response: true,
						rule_set: 'geoip-cn'
					}
				],
				action: 'route',
				server: 'china-dns'
			});
			/* Everything else is proxy-class: no AAAA, no
			 * ipv6hint; LAN clients use IPv4 through the node. */
			push(config.dns.rules, {
				query_type: [28, 64, 65],
				action: 'reject'
			});
		}
		/* sing-box 1.14: query_type rules cannot coexist with legacy
		 * address-filter DNS rules; evaluate first, then match the
		 * response against geoip-cn. */
		push(config.dns.rules, {
			action: 'evaluate',
			server: 'main-dns'
		});
		push(config.dns.rules, {
			type: 'logical',
			mode: 'and',
			rules: [
				{
					rule_set: 'geosite-noncn',
					invert: true
				},
				{
					match_response: true,
					rule_set: 'geoip-cn'
				}
			],
			action: 'route',
			server: 'china-dns'
		});
	} else if (aaaa_by_exit && routing_mode === 'global') {
		/* Global: everything not already direct-class above is
		 * proxy-class. */
		push(config.dns.rules, {
			query_type: [28, 64, 65],
			action: 'reject'
		});
	} else if (aaaa_by_exit && routing_mode === 'proxy_mainland_china') {
		/* Only mainland is proxied here, so geosite-cn is the
		 * proxy class; foreign AAAA stays direct. The geosite-cn
		 * rule-set is added in the route rule_set section. */
		push(config.dns.rules, {
			rule_set: 'geosite-cn',
			query_type: [28, 64, 65],
			action: 'reject'
		});
	}
	/* gfwlist: unmatched domains are direct, so only the
	 * proxy-class rejects above apply; AAAA is answered. */
} else if (!isEmpty(default_outbound)) {
	/* DNS servers */
	uci.foreach(uciconfig, ucidnsserver, (cfg) => {
		if (cfg.enabled !== '1')
			return;

		let outbound = get_outbound(cfg.outbound);
		if (outbound === 'direct-out' && isEmpty(self_mark))
			outbound = null;

		push(config.dns.servers, {
			tag: 'cfg-' + cfg['.name'] + '-dns',
			type: cfg.type,
			server: cfg.server,
			server_port: strToInt(cfg.server_port),
			path: cfg.path,
			headers: parse_headers(cfg.headers),
			tls: cfg.tls_sni ? {
				enabled: true,
				server_name: cfg.tls_sni
			} : null,
			domain_resolver: (cfg.address_resolver || cfg.address_strategy) ? {
				server: get_resolver(cfg.address_resolver || dns_default_server),
				strategy: cfg.address_strategy
			} : null,
			detour: outbound
		});
	});

	/* DNS rules */
	const builtin_dns_rules = [];
	uci.foreach(uciconfig, ucidnsrule, (cfg) => {
		if (cfg.enabled !== '1')
			return;

		const rule = {
			ip_version: strToInt(cfg.ip_version),
			query_type: parse_dnsquery(cfg.query_type),
			network: cfg.network,
			protocol: cfg.protocol,
			domain: cfg.domain,
			domain_suffix: cfg.domain_suffix,
			domain_keyword: cfg.domain_keyword,
			domain_regex: cfg.domain_regex,
			port: parse_port(cfg.port),
			port_range: cfg.port_range,
			source_ip_cidr: cfg.source_ip_cidr,
			source_ip_is_private: strToBool(cfg.source_ip_is_private),
			source_port: parse_port(cfg.source_port),
			source_port_range: cfg.source_port_range,
			process_name: cfg.process_name,
			process_path: cfg.process_path,
			process_path_regex: cfg.process_path_regex,
			user: cfg.user,
			rule_set: get_ruleset(cfg.rule_set),
			rule_set_ip_cidr_match_source: strToBool(cfg.rule_set_ip_cidr_match_source),
			invert: strToBool(cfg.invert),
			action: cfg.action === 'route-options' ? 'route' : cfg.action,
			server: get_resolver(cfg.server),
			disable_cache: strToBool(cfg.dns_disable_cache),
			rewrite_ttl: strToInt(cfg.rewrite_ttl),
			client_subnet: cfg.client_subnet,
			method: cfg.reject_method,
			no_drop: strToBool(cfg.reject_no_drop),
			rcode: cfg.predefined_rcode,
			answer: cfg.predefined_answer,
			ns: cfg.predefined_ns,
			extra: cfg.predefined_extra
		};

		if ((rule.action === 'route' || rule.action === 'evaluate') && isEmpty(rule.server)) {
			warn(sprintf("homeproxy: DNS rule '%s' has no server configured, skipping it.", cfg['.name']));
			return;
		}

		/* sing-box 1.14 requires response matching for legacy DNS address filters. */
		const legacy_filter = !isEmpty(cfg.ip_cidr) || strToBool(cfg.ip_is_private) === true;
		if (legacy_filter && !rule.match_response && rule.action === 'route') {
			const eval_tag = '_hp_eval_' + cfg['.name'];
			const eval_rule = {
				action: 'evaluate',
				server: get_resolver(cfg.server),
				tag: eval_tag
			};
			const eval_match_fields = [
				'inbound', 'ip_version', 'query_type', 'network', 'protocol',
				'domain', 'domain_suffix', 'domain_keyword', 'domain_regex',
				'port', 'port_range', 'source_ip_cidr', 'source_ip_is_private',
				'source_port', 'source_port_range', 'process_name', 'process_path',
				'process_path_regex', 'user', 'rule_set',
				'rule_set_ip_cidr_match_source', 'invert'
			];
			for (let field in eval_match_fields)
				eval_rule[eval_match_fields[field]] = rule[eval_match_fields[field]];
			push(builtin_dns_rules, eval_rule);
			rule.match_response = eval_tag;
		}

		if (rule.match_response) {
			rule.ip_cidr = cfg.ip_cidr;
			rule.ip_is_private = strToBool(cfg.ip_is_private);
		}

		push(builtin_dns_rules, rule);
	});
	config.dns.rules = [...config.dns.rules, ...builtin_dns_rules];

	if (isEmpty(config.dns.rules))
		config.dns.rules = null;

	config.dns.final = get_resolver(dns_default_server);
}
/* DNS end */

/* Inbound start */
config.inbounds = [];

push(config.inbounds, {
	type: 'direct',
	tag: 'dns-in',
	listen: '::',
	listen_port: int(dns_port)
});

push(config.inbounds, {
	type: 'mixed',
	tag: 'mixed-in',
	listen: '::',
	listen_port: int(mixed_port),
	udp_timeout: strToTime(udp_timeout),
	set_system_proxy: false
});

if (match(proxy_mode, /redirect/))
	push(config.inbounds, {
		type: 'redirect',
		tag: 'redirect-in',

		listen: '::',
		listen_port: int(redirect_port)
	});
if (match(proxy_mode, /tproxy/))
	push(config.inbounds, {
		type: 'tproxy',
		tag: 'tproxy-in',

		listen: '::',
		listen_port: int(tproxy_port),
		network: 'udp',
		udp_timeout: strToTime(udp_timeout)
	});
if (match(proxy_mode, /tun/))
	push(config.inbounds, {
		type: 'tun',
		tag: 'tun-in',

		interface_name: tun_name,
		address: (ipv6_support === '1') ? [tun_addr4, tun_addr6] : [tun_addr4],
		mtu: strToInt(tun_mtu),
		auto_route: false,
		endpoint_independent_nat: strToBool(endpoint_independent_nat),
		udp_timeout: strToTime(udp_timeout),
		stack: tcpip_stack
	});
/* Inbound end */

/* Outbound start */
config.endpoints = [];

/* Default outbounds */
config.outbounds = [
	{
		type: 'direct',
		tag: 'direct-out',
		routing_mark: strToInt(self_mark)
	}
];

/* Main outbounds */
if (!isEmpty(main_node)) {
	let urltest_nodes = [];

	if (main_node === 'urltest' || main_node === 'fallback') {
		const main_urltest_nodes = expand_main_nodes(
			uci.get(uciconfig, ucimain, 'main_urltest_nodes') || []);
		const main_urltest_interval = uci.get(uciconfig, ucimain, 'main_urltest_interval');

		if (!length(main_urltest_nodes)) {
			/* Selected group deleted/empty or all nodes gone: degrade
			 * to direct instead of emitting an empty group outbound
			 * that sing-box would reject at startup. */
			push(config.outbounds, {
				type: 'direct',
				tag: 'main-out',
				routing_mark: strToInt(self_mark)
			});
		} else if (main_node === 'fallback') {
			push(config.outbounds, {
				type: 'fallback',
				tag: 'main-out',
				outbounds: map(main_urltest_nodes, (k) => `cfg-${k}-out`),
				blacklist_timeout: strToTime(main_urltest_interval || '300')
			});
		} else {
			const main_urltest_tolerance = uci.get(uciconfig, ucimain, 'main_urltest_tolerance');
			push(config.outbounds, {
				type: 'urltest',
				tag: 'main-out',
				outbounds: map(main_urltest_nodes, (k) => `cfg-${k}-out`),
				interval: strToTime(main_urltest_interval || '300'),
				tolerance: strToInt(main_urltest_tolerance),
				idle_timeout: (strToInt(main_urltest_interval) > 1800) ? `${main_urltest_interval * 2}s` : null,
			});
		}
		urltest_nodes = main_urltest_nodes;
	} else {
		/* select (including legacy main_node=<node>) */
		const main_node_cfg = uci.get_all(uciconfig, main_select_node) || {};
		if (isEmpty(main_node_cfg.type)) {
			push(config.outbounds, {
				type: 'direct',
				tag: 'main-out',
				routing_mark: strToInt(self_mark)
			});
		} else if (main_node_cfg.type === 'wireguard') {
			push(config.endpoints, generate_endpoint(main_node_cfg));
			config.endpoints[length(config.endpoints)-1].tag = 'main-out';
		} else {
			push(config.outbounds, generate_outbound(main_node_cfg));
			config.outbounds[length(config.outbounds)-1].tag = 'main-out';
		}
	}

	if (main_udp_node === 'urltest') {
		const main_udp_urltest_nodes = uci.get(uciconfig, ucimain, 'main_udp_urltest_nodes') || [];
		const main_udp_urltest_interval = uci.get(uciconfig, ucimain, 'main_udp_urltest_interval');
		const main_udp_urltest_tolerance = uci.get(uciconfig, ucimain, 'main_udp_urltest_tolerance');

		push(config.outbounds, {
			type: 'urltest',
			tag: 'main-udp-out',
			outbounds: map(main_udp_urltest_nodes, (k) => `cfg-${k}-out`),
			interval: strToTime(main_udp_urltest_interval || '300'),
			tolerance: strToInt(main_udp_urltest_tolerance),
			idle_timeout: (strToInt(main_udp_urltest_interval) > 1800) ? `${main_udp_urltest_interval * 2}s` : null,
		});
		urltest_nodes = [...urltest_nodes, ...filter(main_udp_urltest_nodes, (l) => !~index(urltest_nodes, l))];
	} else if (dedicated_udp_node) {
		const main_udp_node_cfg = uci.get_all(uciconfig, main_udp_node) || {};
		if (main_udp_node_cfg.type === 'wireguard') {
			push(config.endpoints, generate_endpoint(main_udp_node_cfg));
			config.endpoints[length(config.endpoints)-1].tag = 'main-udp-out';
		} else {
			push(config.outbounds, generate_outbound(main_udp_node_cfg));
			config.outbounds[length(config.outbounds)-1].tag = 'main-udp-out';
		}
	}

	/* Split rule exits: one outbound group per rule so the Clash API
	 * can report its current node (step 3). Rules with a deleted
	 * exit were already dropped above, so nodes is never empty. */
	const split_interval = uci.get(uciconfig, ucimain, 'main_urltest_interval');
	const split_tolerance = uci.get(uciconfig, ucimain, 'main_urltest_tolerance');
	for (let rule in split_rules) {
		if (rule.strategy in ['direct', 'reject'])
			continue;
		if (rule.strategy === 'select') {
			const node_cfg = uci.get_all(uciconfig, rule.nodes[0]) || {};
			if (node_cfg.type === 'wireguard') {
				push(config.endpoints, generate_endpoint(node_cfg));
				config.endpoints[length(config.endpoints)-1].tag = rule.tag;
			} else {
				push(config.outbounds, generate_outbound(node_cfg));
				config.outbounds[length(config.outbounds)-1].tag = rule.tag;
			}
		} else if (rule.strategy === 'fallback') {
			push(config.outbounds, {
				type: 'fallback', tag: rule.tag,
				outbounds: map(rule.nodes, (k) => `cfg-${k}-out`),
				blacklist_timeout: strToTime(split_interval || '300')
			});
			urltest_nodes = [...urltest_nodes,
				...filter(rule.nodes, (l) => !~index(urltest_nodes, l))];
		} else {
			push(config.outbounds, {
				type: 'urltest', tag: rule.tag,
				outbounds: map(rule.nodes, (k) => `cfg-${k}-out`),
				interval: strToTime(split_interval || '300'),
				tolerance: strToInt(split_tolerance),
				idle_timeout: (strToInt(split_interval) > 1800) ? `${split_interval * 2}s` : null
			});
			urltest_nodes = [...urltest_nodes,
				...filter(rule.nodes, (l) => !~index(urltest_nodes, l))];
		}
	}

	for (let i in urltest_nodes) {
		const urltest_node = uci.get_all(uciconfig, i) || {};
		if (urltest_node.type === 'wireguard') {
			push(config.endpoints, generate_endpoint(urltest_node));
			config.endpoints[length(config.endpoints)-1].tag = 'cfg-' + i + '-out';
		} else {
			push(config.outbounds, generate_outbound(urltest_node));
			config.outbounds[length(config.outbounds)-1].tag = 'cfg-' + i + '-out';
		}
	}
} else if (!isEmpty(default_outbound)) {
	let urltest_nodes = [],
	    routing_nodes = [];

	uci.foreach(uciconfig, uciroutingnode, (cfg) => {
		if (cfg.enabled !== '1')
			return;

		if (cfg.node === 'urltest') {
			push(config.outbounds, {
				type: 'urltest',
				tag: 'cfg-' + cfg['.name'] + '-out',
				outbounds: map(cfg.urltest_nodes, (k) => `cfg-${k}-out`),
				url: cfg.urltest_url,
				interval: strToTime(cfg.urltest_interval),
				tolerance: strToInt(cfg.urltest_tolerance),
				idle_timeout: strToTime(cfg.urltest_idle_timeout),
				interrupt_exist_connections: strToBool(cfg.urltest_interrupt_exist_connections)
			});
			urltest_nodes = [...urltest_nodes, ...filter(cfg.urltest_nodes, (l) => !~index(urltest_nodes, l))];
		} else {
			const outbound = uci.get_all(uciconfig, cfg.node) || {};
			if (outbound.type === 'wireguard') {
				push(config.endpoints, generate_endpoint(outbound));
				config.endpoints[length(config.endpoints)-1].bind_interface = cfg.bind_interface;
				config.endpoints[length(config.endpoints)-1].detour = get_outbound(cfg.outbound);
				if (cfg.domain_resolver)
					config.endpoints[length(config.endpoints)-1].domain_resolver = {
						server: get_resolver(cfg.domain_resolver),
						strategy: cfg.domain_strategy
					};
			} else {
				push(config.outbounds, generate_outbound(outbound));
				config.outbounds[length(config.outbounds)-1].bind_interface = cfg.bind_interface;
				config.outbounds[length(config.outbounds)-1].detour = get_outbound(cfg.outbound);
				if (cfg.domain_resolver)
					config.outbounds[length(config.outbounds)-1].domain_resolver = {
						server: get_resolver(cfg.domain_resolver),
						strategy: cfg.domain_strategy
					};
			}
			push(routing_nodes, cfg.node);
		}
	});

	for (let i in filter(urltest_nodes, (l) => !~index(routing_nodes, l))) {
		const urltest_node = uci.get_all(uciconfig, i) || {};
		if (urltest_node.type === 'wireguard')
			push(config.endpoints, generate_endpoint(urltest_node));
		else
			push(config.outbounds, generate_outbound(urltest_node));
	}
}

/* Materialize ShadowTLS detour nodes that are not already part of
 * the assembled outbounds/endpoints (e.g. a shadowtls main node
 * wrapping a shadowsocks node). */
{
	let pending = true;
	while (pending) {
		pending = false;
		let tags = {};
		for (let outbound in config.outbounds)
			tags[outbound.tag] = true;
		for (let endpoint in (config.endpoints || []))
			tags[endpoint.tag] = true;

		for (let outbound in config.outbounds) {
			if (outbound.type !== 'shadowtls' || isEmpty(outbound.detour) ||
			    tags[outbound.detour])
				continue;

			let detour_name = replace(outbound.detour, /^cfg-(.+)-out$/, '$1');
			let detour_cfg = uci.get_all(uciconfig, detour_name) || {};
			if (isEmpty(detour_cfg.type))
				continue;

			if (detour_cfg.type === 'wireguard')
				push(config.endpoints, generate_endpoint(detour_cfg));
			else
				push(config.outbounds, generate_outbound(detour_cfg));
			pending = true;
		}
	}
}

if (isEmpty(config.endpoints))
	config.endpoints = null;
/* Outbound end */

/* Routing rules start */
/* Default settings */
config.route = {
	rules: [
		{
			inbound: 'dns-in',
			action: 'hijack-dns'
		},
		{
			action: 'sniff'
		}
	],
	rule_set: [],
	auto_detect_interface: isEmpty(default_interface) ? true : null,
	default_interface: default_interface
};

/* Routing rules */
if (!isEmpty(main_node)) {
	/* Avoid DNS loop */
	config.route.default_domain_resolver = {
		server: (routing_mode === 'bypass_mainland_china') ? 'china-dns' : 'default-dns',
		strategy: (ipv6_support !== '1') ? 'prefer_ipv4' : null
	};

	/* Split rules first (after hijack-dns/sniff): first match wins,
	 * ahead of preset rules and the dedicated UDP rule, so a split
	 * rule covers both TCP and UDP for its domains. Unmatched
	 * traffic falls through to the preset mode / main strategy. */
	for (let rule in split_rules) {
		if (rule.strategy === 'reject')
			push(config.route.rules, { ...rule.match, action: 'reject' });
		else if (rule.strategy === 'direct')
			push(config.route.rules, { ...rule.match, action: 'route', outbound: 'direct-out' });
		else
			push(config.route.rules, { ...rule.match, action: 'route', outbound: rule.tag });
	}

	/* Direct list */
	if (length(direct_domain_list))
		push(config.route.rules, {
			rule_set: 'direct-domain',
			action: 'route',
			outbound: 'direct-out'
		});

	/* Main UDP out */
	if (dedicated_udp_node) {
		const udp_override = direct_overrides[main_udp_node] || null;
		push(config.route.rules, {
			network: 'udp',
			action: 'route',
			outbound: 'main-udp-out',
			override_address: udp_override ? udp_override.override_address : null,
			override_port: udp_override ? udp_override.override_port : null
		});
	}

	const main_override = (main_node === 'select') ? (direct_overrides[main_select_node] || null) : null;
	if (main_override)
		push(config.route.rules, {
			action: 'route-options',
			override_address: main_override.override_address,
			override_port: main_override.override_port
		});

	config.route.final = 'main-out';

	/* Rule set */
	/* Direct list */
	if (length(direct_domain_list))
		push(config.route.rule_set, {
			type: 'inline',
			tag: 'direct-domain',
			rules: [
				{
					domain_keyword: direct_domain_list,
				}
			]
		});

	/* Proxy list */
	if (length(proxy_domain_list))
		push(config.route.rule_set, {
			type: 'inline',
			tag: 'proxy-domain',
			rules: [
				{
					domain_keyword: proxy_domain_list,
				}
			]
		});

	if (routing_mode === 'bypass_mainland_china') {
		push(config.route.rule_set, {
			type: 'remote',
			tag: 'geoip-cn',
			format: 'binary',
			url: 'https://fastly.jsdelivr.net/gh/1715173329/IPCIDR-CHINA@rule-set/cn.srs',
			http_client: http_client_for('main-out')
		});
		push(config.route.rule_set, {
			type: 'remote',
			tag: 'geosite-cn',
			format: 'binary',
			url: 'https://fastly.jsdelivr.net/gh/1715173329/sing-geosite@rule-set-unstable/geosite-geolocation-cn.srs',
			http_client: http_client_for('main-out')
		});
		push(config.route.rule_set, {
			type: 'remote',
			tag: 'geosite-noncn',
			format: 'binary',
			url: 'https://fastly.jsdelivr.net/gh/1715173329/sing-geosite@rule-set-unstable/geosite-geolocation-!cn.srs',
			http_client: http_client_for('main-out')
		});
	}

	if (aaaa_by_exit && routing_mode === 'proxy_mainland_china')
		push(config.route.rule_set, {
			type: 'remote',
			tag: 'geosite-cn',
			format: 'binary',
			url: 'https://fastly.jsdelivr.net/gh/1715173329/sing-geosite@rule-set-unstable/geosite-geolocation-cn.srs',
			http_client: http_client_for('main-out')
		});

	for (let ruleset in split_rulesets)
		push(config.route.rule_set, { ...ruleset, http_client: http_client_for('main-out') });

	if (isEmpty(config.route.rule_set))
		config.route.rule_set = null;
} else if (!isEmpty(default_outbound)) {
	config.route.default_domain_resolver = {
		server: get_resolver(default_outbound_dns)
	};

	if (domain_strategy)
		push(config.route.rules, {
			action: 'resolve',
			strategy: domain_strategy
		});

	uci.foreach(uciconfig, uciroutingrule, (cfg) => {
		if (cfg.enabled !== '1')
			return null;

		const rule_outbound = get_outbound(cfg.outbound);
		const rule_direct_override = get_direct_override(cfg.outbound);
		let rule_override_address = cfg.override_address,
		    rule_override_port = strToInt(cfg.override_port);
		if (isEmpty(rule_override_address) && isEmpty(rule_override_port) && rule_direct_override) {
			rule_override_address = rule_direct_override.override_address;
			rule_override_port = rule_direct_override.override_port;
		}

		push(config.route.rules, {
			ip_version: strToInt(cfg.ip_version),
			protocol: cfg.protocol,
			network: cfg.network,
			domain: cfg.domain,
			domain_suffix: cfg.domain_suffix,
			domain_keyword: cfg.domain_keyword,
			domain_regex: cfg.domain_regex,
			source_ip_cidr: cfg.source_ip_cidr,
			source_ip_is_private: strToBool(cfg.source_ip_is_private),
			ip_cidr: cfg.ip_cidr,
			ip_is_private: strToBool(cfg.ip_is_private),
			source_port: parse_port(cfg.source_port),
			source_port_range: cfg.source_port_range,
			port: parse_port(cfg.port),
			port_range: cfg.port_range,
			process_name: cfg.process_name,
			process_path: cfg.process_path,
			process_path_regex: cfg.process_path_regex,
			user: cfg.user,
			rule_set: get_ruleset(cfg.rule_set),
			rule_set_ip_cidr_match_source: strToBool(cfg.rule_set_ip_cidr_match_source),
			invert: strToBool(cfg.invert),
			action: cfg.action,
			outbound: rule_outbound,
			override_address: rule_override_address,
			override_port: rule_override_port,
			udp_disable_domain_unmapping: strToBool(cfg.udp_disable_domain_unmapping),
			udp_connect: strToBool(cfg.udp_connect),
			udp_timeout: strToTime(cfg.udp_timeout),
			tls_fragment: strToBool(cfg.tls_fragment),
			tls_fragment_fallback_delay: strToMs(cfg.tls_fragment_fallback_delay),
			tls_record_fragment: strToBool(cfg.tls_record_fragment)
		});
	});

	const final_override = get_direct_override(default_outbound);
	if (final_override)
		push(config.route.rules, {
			action: 'route-options',
			override_address: final_override.override_address,
			override_port: final_override.override_port
		});

	const final_outbound = get_outbound(default_outbound);
	if (final_outbound === 'block-out') {
		push(config.route.rules, { action: 'reject' });
		config.route.final = 'direct-out';
	} else {
		config.route.final = final_outbound;
	}

	/* Rule set */
	uci.foreach(uciconfig, uciruleset, (cfg) => {
		if (cfg.enabled !== '1')
			return null;

		push(config.route.rule_set, {
			type: cfg.type,
			tag: 'cfg-' + cfg['.name'] + '-rule',
			format: cfg.format,
			path: cfg.path,
			url: cfg.url,
			http_client: (cfg.type === 'remote') ? http_client_for(get_outbound(cfg.outbound) || get_outbound(default_outbound)) : null,
			update_interval: cfg.update_interval
		});
	});
}
/* Routing rules end */

/* Experimental start */
if (routing_mode in ['bypass_mainland_china', 'custom'] || length(split_rulesets)) {
	config.experimental = {
		cache_file: {
			enabled: true,
			path: RUN_DIR + '/cache.db',
			store_dns: strToBool(cache_file_store_dns),
		}
	};
}

/*
 * Always enable Clash API when the client is active.
 * Node latency tests (outbound_delay RPC) rely on
 * http://127.0.0.1:19090/proxies/<tag>/delay. Previously this was only
 * enabled for urltest/fallback main nodes, causing timeout on normal nodes.
 * sing-box-extended builds with with_clash_api by default.
 */
if (!isEmpty(main_node) || !isEmpty(default_outbound)) {
	if (!config.experimental)
		config.experimental = {};
	config.experimental.clash_api = {
		external_controller: '127.0.0.1:19090'
	};
}
if (length(http_clients))
	config.http_clients = http_clients;

/* Experimental end */

system('mkdir -p ' + RUN_DIR);
writefile(RUN_DIR + '/sing-box-c.json', sprintf('%.J\n', removeBlankAttrs(config)));
