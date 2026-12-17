'use strict';

/**
 * parakeetModel.cjs — opt-in download + verify of NVIDIA Parakeet TDT 0.6B v3
 * (int8 ONNX, istupakov export). Originally adapted from FreeFall's local_speech.py (MIT).
 * Pins were taken from the HuggingFace tree API on 2026-12-17 because the earlier revision
 * (36f28a2de19134f6ff12d6fe9da639041b92ae7f) was removed upstream (history rewritten, 404s);
 * FreeFall v0.3.0 still pins that removed revision.
 * Nothing downloads until install() is called. install() never throws.
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const MODEL = Object.freeze({
  id: 'parakeet-tdt-0.6b-v3-int8',
  repo: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
  revision: '12905fe4f1766394867ef901b8ef4673a1f4fe2b',
  files: Object.freeze([
    { name: 'config.json', size: 221, sha256: 'eaab520009b972fb278a2ecdadb80661031aac7d14cda8b23b6a89eefe1ddd1c' },
    { name: 'vocab.txt', size: 93939, sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d' },
    { name: 'decoder_joint-model.int8.onnx', size: 30045854, sha256: 'f47653b884df8e3ff8fb8153140398c2e3cbc76ef90d1265e2051041e6822c2c' },
    { name: 'encoder-model.int8.onnx', size: 636386400, sha256: 'e8d4ad9e39f32d3fa75d7b688bd125fb9e4e471f84ef633254d8407982c80642' },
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
