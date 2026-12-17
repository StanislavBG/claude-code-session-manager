/**
 * freefallPin.cjs — reads the tracked FreeFall release pin
 * (freefall.lock.json) and picks the artifact for an OS/arch. Pure: no
 * network, no writes. Every FreeFall installer/runtime/bump reads this.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { z } = require('zod');

const DEFAULT_LOCK_PATH = path.join(__dirname, 'freefall.lock.json');

const AssetSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]+$/).refine((n) => n !== '.' && n !== '..', 'invalid asset name'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

const PinSchema = z.object({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  tag: z.string().regex(/^v\d+\.\d+\.\d+$/),
  protocol: z.string().min(1),
  publishedAt: z.string().min(1),
  mcpTools: z.array(z.string().min(1)),
  assets: z.record(z.string(), AssetSchema),
}).strict();

function issuesText(error) {
  return error.issues.map((i) => {
    const field = [...i.path, ...(i.keys || [])].join('.') || '(root)';
    return `${field}: ${i.message}`;
  }).join('; ');
}

/** Validates a candidate lock object against PinSchema. @returns {{ok:true,data:object}|{ok:false,error:string}} */
function validatePin(obj) {
  const r = PinSchema.safeParse(obj);
  return r.success ? { ok: true, data: r.data } : { ok: false, error: issuesText(r.error) };
}

/** @param {string} [lockPath] */
function readPin(lockPath = DEFAULT_LOCK_PATH) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (e) {
    throw new Error(`freefall lock unreadable at ${lockPath}: ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`freefall lock is not valid JSON at ${lockPath}: ${e.message}`);
  }
  const r = validatePin(data);
  if (!r.ok) throw new Error(`freefall lock invalid at ${lockPath}: ${r.error}`);
  return r.data;
}

/** @returns {{name:string, sha256:string, url:string} | null} */
function assetFor(pin, platform, arch) {
  if (typeof platform !== 'string' || typeof arch !== 'string') return null;
  const assets = pin && pin.assets;
  if (!assets || typeof assets !== 'object') return null;
  const key = `${platform}-${arch}`;
  if (!Object.prototype.hasOwnProperty.call(assets, key)) return null;
  const a = assets[key];
  if (!a) return null;
  return {
    name: a.name,
    sha256: a.sha256,
    url: `https://github.com/${pin.repo}/releases/download/${pin.tag}/${a.name}`,
  };
}

module.exports = { readPin, validatePin, assetFor, PinSchema, DEFAULT_LOCK_PATH };
