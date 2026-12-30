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
	let legacy = early_data.match(/^(\\d+)&(.+)$/);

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
	let legacy = value.match(/^(\\d+)&(.+)$/);

	return legacy ? legacy[1] : value;
}

/* const features = ubus.call('luci.homeproxy', 'singbox_get_features') || {}; */

/* UCI config start */
/* ... */
