'use strict';

/**
 * parakeetModel.cjs — opt-in download + verify of NVIDIA Parakeet TDT 0.6B v3
 * (int8 ONNX, istupakov export). Pins mirror FreeFall's local_speech.py (MIT).
 * Nothing downloads until install() is called. install() never throws.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MODEL = Object.freeze({
  id: 'parakeet-tdt-0.6b-v3-int8',
  repo: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
  revision: '36f28a2de19134f6ff12d6fe9da639041b92ae7f',
  files: Object.freeze([
    { name: 'config.json', size: 131, sha256: '7bca5613d27a6afbd685bc7fed04a216e75370c5e62db1d14dbd97bbdc8b29cd' },
    { name: 'vocab.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    { name: 'decoder_joint-model.int8.onnx', size: 18202004, sha256: 'eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70' },
    { name: 'encoder-model.int8.onnx', size: 652183999, sha256: '6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09' },
  ].map(Object.freeze)),
});

const FILE_TIMEOUT_MS = 900 * 1000;

function modelDir(home, model = MODEL) {
  return path.join(home, '.claude', 'session-manager', 'models', model.id);
}

function fileUrl(model, name) {
  return `https://huggingface.co/${model.repo}/resolve/${model.revision}/${name}`;
}

function isInstalled(home, model = MODEL) {
  try {
    const dir = modelDir(home, model);
    return model.files.every((f) => {
      try {
        const st = fs.statSync(path.join(dir, f.name));
        return st.isFile() && st.size === f.size;
      } catch { return false; }
    });
  } catch { return false; }
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

async function alreadyVerified(file, spec) {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size !== spec.size) return false;
    return (await sha256File(file)) === spec.sha256;
  } catch { return false; }
}

async function downloadOne({ model, spec, dir, fetchImpl, onProgress, timeoutMs }) {
  const final = path.join(dir, spec.name);
  const part = `${final}.part`;
  if (await alreadyVerified(final, spec)) return null;
  const fail = async (reason, detail) => {
    await fsp.rm(part, { force: true }).catch(() => {});
    return { ok: false, reason, file: spec.name, ...(detail ? { detail } : {}) };
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let handle;
  try {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    handle = await fsp.open(part, 'w'); // truncates any stale .part
    let res;
    try {
      res = await fetchImpl(fileUrl(model, spec.name), { signal: ac.signal, redirect: 'follow' });
    } catch (err) {
      await handle.close(); handle = null;
      return fail('download-failed', String(err && err.message || err));
    }
    if (!res || res.status !== 200 || !res.body) {
      await handle.close(); handle = null;
      return fail('download-failed', `HTTP ${res ? res.status : 'no response'}`);
    }
    try {
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        hash.update(buf);
        await handle.write(buf);
        bytes += buf.length;
        if (onProgress) { try { onProgress({ file: spec.name, bytes, total: spec.size }); } catch { /* caller bug */ } }
      }
    } catch (err) {
      await handle.close(); handle = null;
      return fail('download-failed', String(err && err.message || err));
    }
    await handle.close(); handle = null;
    if (bytes !== spec.size) return fail('size-mismatch', `got ${bytes}, want ${spec.size}`);
    const got = hash.digest('hex');
    if (got !== spec.sha256) return fail('checksum-mismatch', `got ${got}`);
    await fsp.rename(part, final);
    return null;
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    return fail('download-failed', String(err && err.message || err));
  } finally {
    clearTimeout(timer);
  }
}

let running = false;

async function install({ home, fetchImpl = globalThis.fetch, onProgress, model = MODEL, timeoutMs = FILE_TIMEOUT_MS } = {}) {
  if (running) return { ok: false, reason: 'already-running' };
  running = true;
  try {
    const dir = modelDir(home, model);
    try { await fsp.mkdir(dir, { recursive: true }); } catch (err) {
      return { ok: false, reason: 'download-failed', file: null, detail: String(err && err.message || err) };
    }
    for (const spec of model.files) {
      const r = await downloadOne({ model, spec, dir, fetchImpl, onProgress, timeoutMs });
      if (r) return r;
    }
    return { ok: true, dir };
  } catch (err) {
    return { ok: false, reason: 'download-failed', file: null, detail: String(err && err.message || err) };
  } finally {
    running = false;
  }
}

module.exports = { MODEL, modelDir, isInstalled, install, fileUrl };
