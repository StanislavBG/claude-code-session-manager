'use strict';

/**
 * macroJobEntry.cjs — names the project video entry a queue row feeds.
 * The row's own output paths answer first. A project Video tool with
 * job.repoPaths writes a committing PRD with no artifactPaths, so for those
 * only the review dispatch record links the row's slug to an entry.
 *
 * Pure: no I/O, no Electron imports.
 */

const { bareSlug } = require('../prd/depSlugResolve.cjs');

// VIDEO_INDEX_REL and REVIEW_MATERIAL_REL in macroJobDispatch.cjs, with its ENTRY_ID_RE as the id.
const ENTRY_PATH_RE = /^session-manager-operations\/project-pages\/videos\/([a-z0-9][a-z0-9-]{0,63})\/(?:index\.html|review\/material\.json)$/;

const listOf = (v) => (Array.isArray(v) ? v : []);
const slugKey = (v) => (typeof v === 'string' ? bareSlug(v) : '');

/**
 * @param {{ slug?: string, artifactPaths?: string[]|null, files?: string[] }|null|undefined} row queue row
 * @param {Array<{ entryId: string, dispatch?: { slug?: string }|null }>|null|undefined} reviews videoReview.listReviews output
 * @returns {string|null} entry id, or null when nothing links the row to an entry
 */
function jobEntryId(row, reviews) {
  for (const p of [...listOf(row?.artifactPaths), ...listOf(row?.files)]) {
    const m = typeof p === 'string' ? ENTRY_PATH_RE.exec(p) : null;
    if (m) return m[1];
  }
  const slug = slugKey(row?.slug);
  if (!slug) return null;
  const review = listOf(reviews).find((r) => slugKey(r?.dispatch?.slug) === slug);
  return typeof review?.entryId === 'string' && review.entryId ? review.entryId : null;
}

module.exports = { jobEntryId };
