'use strict';
// What OpenCode starts as its MCP server: it only passes bytes to the fixed operations, which run beside OpenCode.
// Usage: node bridge.js <socket>
const path = require('path');
const { shortPath } = require('./contain');

const at = process.argv[2];
const socket = require('net').connect(shortPath(require('fs').openSync(path.dirname(at), 'r'), path.basename(at)));
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit());
process.stdin.pipe(socket);
socket.pipe(process.stdout);
