#!/usr/bin/ucode
/* Reuse-connection delay probe: SOCKS5 via mixed inbound, two HTTP
 * requests on one connection, print second round-trip ms or -1.
 * Usage: delay_probe.uc <mixed_port> */
'use strict';
import { create as sock_create, AF_INET, SOCK_STREAM, SOL_SOCKET, SO_RCVTIMEO, SO_SNDTIMEO } from 'socket';

const port = int(ARGV[0] || '19092');
let sock = sock_create(AF_INET, SOCK_STREAM);
if (!sock)
	exit(1);
sock.setopt(SOL_SOCKET, SO_RCVTIMEO, 5);
sock.setopt(SOL_SOCKET, SO_SNDTIMEO, 5);
if (!sock.connect('127.0.0.1', port))
	exit(1);
sock.send(chr(5) + chr(1) + chr(0));
let resp = sock.recv(2);
if (!resp || length(resp) < 2 || ord(resp, 1) !== 0)
	exit(1);
const host = 'www.gstatic.com';
sock.send(chr(5) + chr(1) + chr(0) + chr(3) + chr(length(host)) + host + chr(0) + chr(80));
resp = sock.recv(4);
if (!resp || length(resp) < 4 || ord(resp, 1) !== 0)
	exit(1);
const atyp = ord(resp, 3);
let addr_len = (atyp === 1) ? 4 : (atyp === 4) ? 16 : 0;
if (atyp === 3) {
	const len_byte = sock.recv(1);
	addr_len = len_byte ? ord(len_byte, 0) : 0;
}
if (addr_len)
	sock.recv(addr_len + 2);
const req = 'GET /generate_204 HTTP/1.1\r\nHost: www.gstatic.com\r\nConnection: keep-alive\r\n\r\n';
let delay = -1;
for (let round = 0; round < 2; round++) {
	const start = clock();
	if (!sock.send(req))
		break;
	let buf = '';
	while (index(buf, '\r\n\r\n') === -1) {
		const chunk = sock.recv(1024);
		if (!chunk || !length(chunk))
			break;
		buf += chunk;
		if (length(buf) > 8192)
			break;
	}
	if (index(buf, ' 204') === -1 && index(buf, ' 200') === -1)
		break;
	if (round === 1) {
		const end = clock();
		delay = int((end[0] - start[0]) * 1000 + (end[1] - start[1]) / 1000000);
	}
}
sock.close();
print(delay, '\n');
