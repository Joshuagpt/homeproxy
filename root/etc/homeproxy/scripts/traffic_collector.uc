#!/usr/bin/ucode
/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Resident traffic collector: polls the Clash API every 10 seconds
 * and aggregates per-exit / per-domain bytes since service start
 * into a tmpfs file the LuCI traffic page reads. Started and
 * stopped by init.d together with the client service (and only
 * when traffic_stats_enabled is on), so aggregates reset on every
 * service restart. Lightweight by design for 256M routers: one
 * small ucode process, bounded seen/host tables, no flash writes.
 */

'use strict';

import { popen, writefile } from 'fs';

const API = getenv('HP_TRAFFIC_API') || 'http://127.0.0.1:19090/connections';
const OUT = getenv('HP_TRAFFIC_FILE') || '/var/run/homeproxy/traffic.json';
const INTERVAL = int(getenv('HP_TRAFFIC_INTERVAL_MS') || '10000');
const ITERATIONS = int(getenv('HP_TRAFFIC_ITERATIONS') || '0');

let seen = {};
let exits = {};
let hosts = {};
let prev_up = null;
let prev_down = null;

function exit_key(chains) {
	for (let tag in (chains || [])) {
		if (tag === 'main-out')
			return 'main';
		let m = match(tag, /^split-([A-Za-z0-9_]+)-out$/);
		if (m)
			return 'split:' + m[1];
		if (tag === 'direct-out' || tag === 'direct')
			return 'direct';
	}
	let last = length(chains || []) ? chains[length(chains) - 1] : '';
	let nm = match(last, /^cfg-([A-Za-z0-9_]+)-out$/);
	return nm ? 'node:' + nm[1] : ('other:' + (last || 'unknown'));
}

function prune_hosts() {
	if (length(keys(hosts)) <= 500)
		return;
	let entries = [];
	for (let h in hosts)
		push(entries, [h, hosts[h]]);
	sort(entries, (a, b) => b[1] - a[1]);
	hosts = {};
	for (let i = 0; i < 200 && i < length(entries); i++)
		hosts[entries[i][0]] = entries[i][1];
}

function fetch() {
	let fd = popen('/usr/bin/wget -qT3 -O- \'' + API + '\' 2>/dev/null');
	if (!fd)
		return null;
	let output = '';
	for (let line = fd.read('line'); length(line); line = fd.read('line'))
		output += line;
	fd.close();
	let data = null;
	try { data = json(output); } catch (e) {}
	return (type(data) === 'object') ? data : null;
}

function collect(data) {
	let up_total = data.uploadTotal || 0;
	let down_total = data.downloadTotal || 0;
	/* Totals going backwards means the core restarted: reset. */
	if (prev_up !== null && (up_total < prev_up || down_total < prev_down)) {
		seen = {};
		exits = {};
		hosts = {};
	}
	prev_up = up_total;
	prev_down = down_total;

	let alive = {};
	for (let c in (data.connections || [])) {
		let id = c.id || '';
		if (!id)
			continue;
		alive[id] = true;
		let prev = seen[id] || { upload: 0, download: 0 };
		let du = (c.upload || 0) - prev.upload;
		let dd = (c.download || 0) - prev.download;
		if (du < 0)
			du = 0;
		if (dd < 0)
			dd = 0;
		seen[id] = { upload: c.upload || 0, download: c.download || 0 };
		if (!du && !dd)
			continue;
		let key = exit_key(c.chains);
		exits[key] = (exits[key] || 0) + du + dd;
		let host = c.metadata?.host || c.metadata?.destinationIP || '';
		if (host)
			hosts[host] = (hosts[host] || 0) + du + dd;
	}
	/* Bound memory: forget closed connection ids when large. */
	if (length(keys(seen)) > 2000) {
		let kept = {};
		for (let id in alive)
			kept[id] = seen[id];
		seen = kept;
	}
	prune_hosts();

	let payload = sprintf('%J', {
		updated: time(),
		upload_total: up_total,
		download_total: down_total,
		exits: exits,
		hosts: hosts
	});
	/* Atomic replace so readers never see a partial file; a
	 * corrupt or missing file is simply rebuilt next round. */
	if (writefile(OUT + '.tmp', payload))
		system('mv ' + OUT + '.tmp ' + OUT + ' 2>/dev/null');
}

let round = 0;
while (true) {
	let data = fetch();
	if (data)
		collect(data);
	/* API unavailable: keep aggregates, retry next round. */
	round++;
	if (ITERATIONS > 0 && round >= ITERATIONS)
		break;
	sleep(INTERVAL);
}
