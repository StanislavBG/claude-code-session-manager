'use strict';

/**
 * pendingBackgroundTasks.cjs — does a job's stream-json log show a background
 * task (a workflow) still running, and is its last `result` really the end?
 *
 * `claude -p` prints a `result` as soon as the agent says it is waiting, then
 * runs a second turn when the workflow ends. Observed order (CLI 2.1.357):
 * background_tasks_changed, task_started, …, task_notification,
 * background_tasks_changed (empty), result (first), system/init, assistant,
 * result (last). So a result ends the run only when no task is pending and no
 * system/init follows it.
 */

const fs = require('node:fs');

const READ_CHUNK_BYTES = 1024 * 1024;
/** A longer line cannot be an event we track; its bytes are dropped, not held. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;

function taskIdOf(ev) {
  const id = ev.task_id ?? ev.taskId ?? ev.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

function createTaskState() {
  return {
    open: new Set(), // ids started and not yet notified
    openWithoutId: 0, // starts that carried no id
    listed: false, // last background_tasks_changed named a task
    resultSubtype: null,
    ended: false, // a result was seen and no system/init followed it
    activity: 0, // grows on every system/init and task_started
  };
}

function applyNotification(state, ev) {
  const id = taskIdOf(ev);
  if (id !== null && state.open.delete(id)) return;
  // Ids cannot be matched: count instead. A known id with no open start
  // belongs to a start outside the text, so it closes no other known id.
  if (state.openWithoutId > 0) state.openWithoutId -= 1;
  else if (id === null && state.open.size) state.open.delete(state.open.values().next().value);
}

/** Fold one log line into `state`. Torn and foreign lines are ignored. */
function applyLine(state, line) {
  if (!line.includes('"system"') && !line.includes('"result"')) return;
  let ev;
  try { ev = JSON.parse(line); } catch { return; }
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'result') {
    state.resultSubtype = typeof ev.subtype === 'string' && ev.subtype ? ev.subtype : null;
    state.ended = true;
    return;
  }
  if (ev.type !== 'system') return;
  if (ev.subtype === 'init') {
    state.ended = false;
    state.activity += 1;
  } else if (ev.subtype === 'task_started') {
    const id = taskIdOf(ev);
    if (id === null) state.openWithoutId += 1;
    else state.open.add(id);
    state.activity += 1;
  } else if (ev.subtype === 'task_notification') {
    applyNotification(state, ev);
  } else if (ev.subtype === 'background_tasks_changed') {
    const list = Array.isArray(ev.tasks) ? ev.tasks : Object.values(ev).find(Array.isArray);
    state.listed = !!list && list.length > 0;
  }
}

function isPending(state) {
  return state.open.size > 0 || state.openWithoutId > 0 || state.listed;
}

/**
 * True when the text shows a task_started with no matching task_notification,
 * or a last background_tasks_changed with a non-empty list. Never throws.
 * @param {string} logTail
 * @returns {boolean}
 */
function hasPendingTasks(logTail) {
  if (typeof logTail !== 'string') return false;
  const state = createTaskState();
  for (const line of logTail.split('\n')) applyLine(state, line);
  return isPending(state);
}

/**
 * Per-run tracker: each poll() folds in only the bytes written since the last
 * one, so a task_started stays known however long the log grows. finish() also
 * reads an unterminated last line; call it once the child has exited.
 * `settled` is true when the last result really ends the run. Never throws.
 * @param {string} logPath
 */
function createTurnTracker(logPath) {
  const state = createTaskState();
  let offset = 0;
  /** @type {Buffer[]} */
  let partial = [];
  let partialBytes = 0;
  let skippingLine = false;

  const hold = (bytes) => {
    if (skippingLine || !bytes.length) return;
    if (partialBytes + bytes.length > MAX_LINE_BYTES) {
      partial = [];
      partialBytes = 0;
      skippingLine = true;
      return;
    }
    partial.push(Buffer.from(bytes));
    partialBytes += bytes.length;
  };

  const endLine = () => {
    if (partialBytes) applyLine(state, Buffer.concat(partial).toString('utf8'));
    partial = [];
    partialBytes = 0;
    skippingLine = false;
  };

  const readNew = () => {
    let fd;
    try {
      fd = fs.openSync(logPath, 'r');
      const buf = Buffer.alloc(Math.min(READ_CHUNK_BYTES, Math.max(0, fs.fstatSync(fd).size - offset)));
      while (buf.length) {
        const n = fs.readSync(fd, buf, 0, buf.length, offset);
        if (n <= 0) break;
        offset += n;
        const chunk = buf.subarray(0, n);
        let from = 0;
        for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, from)) {
          hold(chunk.subarray(from, nl));
          endLine();
          from = nl + 1;
        }
        hold(chunk.subarray(from));
      }
    } catch { /* missing or unreadable log: the next poll tries again */ } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
    }
  };

  const snapshot = () => {
    const pending = isPending(state);
    return { pending, settled: state.ended && !pending, resultSubtype: state.resultSubtype, activity: state.activity };
  };

  return {
    poll() { readNew(); return snapshot(); },
    finish() { readNew(); endLine(); return snapshot(); },
  };
}

module.exports = { hasPendingTasks, createTurnTracker };
