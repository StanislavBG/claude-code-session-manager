'use strict';

/**
 * freefallControlSocket.cjs — one request/response over Freefall.app's
 * newline-JSON control socket (~/.freefall/control-<port>.sock), the same
 * protocol upstream's MCP Bridge.call speaks. `connect` is injectable so tests
 * never open a real AF_UNIX socket.
 */

const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_SOCKET = path.join(os.homedir(), '.freefall', 'control-8765.sock');

function fail(reason, message) {
  const e = new Error(message || reason);
  /** @type {any} */ (e).reason = reason;
  return e;
}

function call(op, args = {}, opts = {}) {
  const connect = opts.connect || ((p) => net.createConnection(p));
  const socketPath = opts.socketPath || DEFAULT_SOCKET;
  const timeoutMs = opts.timeoutMs || 15000;
  return new Promise((resolve, reject) => {
    let done = false; let buf = ''; let sock; let timer;
    const end = (err, val) => {
      if (done) return; done = true; clearTimeout(timer);
      try { sock && sock.destroy(); } catch { /* ignore */ }
      if (err) reject(err); else resolve(val);
    };
    try { sock = connect(socketPath); } catch { return end(fail('brain-not-running')); }
    timer = setTimeout(() => end(fail('timeout')), timeoutMs);
    sock.on('error', () => end(fail('brain-not-running')));
    sock.on('close', () => end(fail('bad-response')));
    sock.on('end', () => end(fail('bad-response')));
    if (typeof sock.setEncoding === 'function') sock.setEncoding('utf8');
    sock.on('data', (d) => {
      buf += typeof d === 'string' ? d : d.toString('utf8');
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let r;
      try { r = JSON.parse(buf.slice(0, i)); } catch { return end(fail('bad-response')); }
      if (!r || typeof r !== 'object') return end(fail('bad-response'));
      if (typeof r.error === 'string' && r.error) return end(fail('freefall-error', r.error));
      if (r.offline === true || !('value' in r)) return end(fail('brain-not-running'));
      end(null, r.value);
    });
    // net buffers writes until the connection opens.
    try { sock.write(JSON.stringify({ ...args, op }) + '\n'); } catch { end(fail('brain-not-running')); }
  });
}

module.exports = { call, DEFAULT_SOCKET };
