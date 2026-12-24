/**
 * freefallPin.cjs — reads the tracked FreeFall release pin
 * (freefall.lock.json) and picks the artifact for an OS/arch. Pure: no
 * network, no writes. Every FreeFall installer/runtime/bump reads this.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { z } = require('zod');
const { assetName } = require('./smArchiveLayout.cjs');

const DEFAULT_LOCK_PATH = path.join(__dirname, 'freefall.lock.json');

/** Platform-arch keys SM builds its own kernel for. */
const SM_SUPPORTED = ['linux-x64', 'win32-x64', 'darwin-arm64'];

/** Asset name from the archive contract (smArchiveLayout.cjs). @param {string} key */
function smAssetName(key) {
  return assetName(key);
}

/** 'upstream' | 'sm' (default upstream). */
function kernelSourceOf(pin) {
  return pin && pin.kernelSource === 'sm' ? 'sm' : 'upstream';
}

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
  kernelSource: z.enum(['upstream', 'sm']).optional(),
  smRepo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).optional(),
  smReleaseTag: z.string().regex(/^[A-Za-z0-9._-]+$/).refine((n) => n !== '.' && n !== '..', 'invalid tag').optional(),
  smAssets: z.record(z.string(), AssetSchema).optional(),
  // true only for an smReleaseTag built with patch 0008 (client --supervised drive).
  smSupervisedDrive: z.boolean().optional(),
  smUinputInput: z.boolean().optional(),
}).strict().superRefine((p, ctx) => {
  if ((p.kernelSource || 'upstream') !== 'sm') return;
  if (!p.smRepo) ctx.addIssue({ code: 'custom', path: ['smRepo'], message: 'required when kernelSource is sm' });
  if (!p.smReleaseTag) ctx.addIssue({ code: 'custom', path: ['smReleaseTag'], message: 'required when kernelSource is sm' });
  for (const key of SM_SUPPORTED) {
    const a = p.smAssets && p.smAssets[key];
    if (!a) ctx.addIssue({ code: 'custom', path: ['smAssets', key], message: 'required when kernelSource is sm' });
    else if (a.name !== smAssetName(key)) ctx.addIssue({ code: 'custom', path: ['smAssets', key, 'name'], message: `must be ${smAssetName(key)}` });
  }
});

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

/** Whether the pin's SM kernel supports supervised drive (patch 0008). */
function smSupervisedDriveOf(pin) {
  return !!pin && kernelSourceOf(pin) === 'sm' && pin.smSupervisedDrive === true;
}

/** @returns {{name:string, sha256:string, url:string} | null} */
function assetFor(pin, platform, arch) {
  if (typeof platform !== 'string' || typeof arch !== 'string') return null;
  const sm = kernelSourceOf(pin) === 'sm';
  const assets = pin && (sm ? pin.smAssets : pin.assets);
  if (!assets || typeof assets !== 'object') return null;
  const key = `${platform}-${arch}`;
  if (!Object.prototype.hasOwnProperty.call(assets, key)) return null;
  const a = assets[key];
  if (!a) return null;
  return {
    name: a.name,
    sha256: a.sha256,
    url: sm
      ? `https://github.com/${pin.smRepo}/releases/download/${pin.smReleaseTag}/${a.name}`
      : `https://github.com/${pin.repo}/releases/download/${pin.tag}/${a.name}`,
  };
}

/** True when the sm kernel injects input via /dev/uinput (no portal RemoteDesktop needed). */
function smUinputInputOf(pin) {
  return !!pin && kernelSourceOf(pin) === 'sm' && pin.smUinputInput === true;
}

/** First Darwin kernel major the Mac kernel supports (macOS 14). */
const MIN_DARWIN_MAJOR = 23;

/**
 * Why this Mac cannot use desktop control, or null (allowed, or not a Mac). Pure.
 * A null pin counts as one that lists no Mac kernel.
 * @returns {'mac-intel-unsupported'|'mac-os-too-old'|'mac-embedded-kernel-pending'|null}
 */
function macRefusal({ platform, arch, osRelease = os.release(), pin }) {
  if (platform !== 'darwin') return null;
  if (arch !== 'arm64') return 'mac-intel-unsupported';
  if (Number.parseInt(osRelease, 10) < MIN_DARWIN_MAJOR) return 'mac-os-too-old';
  return smSupervisedDriveOf(pin) && assetFor(pin, platform, arch) ? null : 'mac-embedded-kernel-pending';
}

/** macRefusal with the pin read only on a Mac; an unreadable pin counts as null. Never throws. */
function macRefusalFromLock({ platform, arch, osRelease, readPin: read = readPin }) {
  if (platform !== 'darwin') return null;
  let pin = null;
  try { pin = read(); } catch { /* unreadable: lists no Mac kernel */ }
  return macRefusal({ platform, arch, osRelease, pin });
}

module.exports = { macRefusal, macRefusalFromLock, kernelSourceOf, smSupervisedDriveOf, smUinputInputOf, smAssetName, SM_SUPPORTED, readPin, validatePin, assetFor, PinSchema, DEFAULT_LOCK_PATH };
