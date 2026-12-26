/**
 * agentOpsParity.test.cjs — locks in two owner rules:
 *  1. Every ipcRenderer.invoke / ipcRenderer.send channel in src/preload/index.cjs
 *     is accounted for in exactly one map: an agent op (CHANNEL_TO_OP, checked
 *     against listOps()), an existing MCP tool (CHANNEL_TO_TOOL, checked against
 *     scripts/scheduler-mcp-server.cjs TOOLS), HUMAN_ONLY, UI_LOCAL, or one of the
 *     ratcheted gap lists (UNCOVERED_WRITES / UNCOVERED_READS).
 *  2. The MCP tool count is pinned (TOOL_BUDGET): new features become ops.
 *
 * The preload is parsed with the TypeScript compiler API, not regexes.
 * Run: timeout 120 npx vitest run src/main/__tests__/agentOpsParity.test.cjs
 */
'use strict';

import { test, expect } from 'vitest';
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { listOps } = require('../lib/agentOps/agentOps.cjs');
const { TOOLS } = require('../../../scripts/scheduler-mcp-server.cjs');

const REPO = path.join(__dirname, '../../..');
const PRELOAD_REL = 'src/preload/index.cjs';

/** MCP tool count when this test landed. Raise it only by deliberate decision. */
const TOOL_BUDGET = 59;

/** Channel -> agent op name (listOps()). */
const CHANNEL_TO_OP = {
  // Former UNCOVERED_READS -> grouped view ops (lib/agentOps/ops/views.cjs) + app.status.
  'app:seed-status': 'app.status', 'app:prereqs': 'app.status',
  'agentCli:detect': 'agents.view', 'agents:armory': 'agents.view', 'agents:list-missions': 'agents.view', 'agents:context-start': 'agents.view', 'agents:get-persona-body': 'agents.view',
  'agents:resolve-epic-effort': 'agents.view', 'agents:resolve-epic-model': 'agents.view', 'agents:resolve-model-info': 'agents.view',
  'config:can-write': 'config.view', 'config:exists': 'config.view', 'config:list-dir': 'config.view',
  'config:parse-imports': 'config.view', 'config:read-json': 'config.view', 'config:read-text': 'config.view',
  'customerFeedback:inbox-image': 'feedback.view', 'customerFeedback:inbox-list': 'feedback.view',
  'customerFeedback:list': 'feedback.view', 'customerFeedback:owner-info': 'feedback.view',
  'siteFeedback:inbox-image': 'feedback.view', 'needsYou:list': 'feedback.view',
  'desktop:get-settings': 'desktop.view',
  'app:engage-rules-path': 'project.view', 'artifacts:worktrees': 'project.view', 'git:file-status': 'project.view',
  'promptSessions:get-worktree-disabled': 'project.view', 'tasks:get-switch': 'project.view',
  'macros:job-status': 'scheduler.view', 'opsRetention:preview': 'scheduler.view', 'schedule:lint-queue': 'scheduler.view',
  'schedule:queue-health': 'scheduler.view', 'schedule:worktree-base': 'scheduler.view', 'supervisor:get-log': 'scheduler.view',
  'mcp:check-server': 'mcp.view', 'mcp:status': 'mcp.view', 'packs:list': 'mcp.view', 'plugins:list': 'mcp.view',
  'otel:config-path': 'telemetry.view', 'otel:status': 'telemetry.view', 'telemetry:config-path': 'telemetry.view',
  'telemetry:recent-records': 'telemetry.view', 'telemetry:status': 'telemetry.view',
  'transcript:exists': 'transcript.view', 'transcript:path': 'transcript.view', 'transcript:readRef': 'transcript.view',
  'voice:engine-status': 'voice.view', 'voice:get-tts-enabled': 'voice.view', 'voice:get-turn-detector': 'voice.view', 'voice:get-submit': 'voice.view',
  'voice:wizard-state': 'voice.view', 'webRemote:audit-tail': 'web_remote.view', 'webRemote:services-list': 'web_remote.view',
  'agents:dismiss-persona-upgrade': 'persona.dismiss_upgrade',
  'agents:retire-persona': 'persona.retire',
  'agents:dismiss-persona-retire': 'persona.dismiss_retire',
  'agents:reset-default-config': 'persona.reset_default_config',
  'agents:take-bundled-persona': 'persona.take_bundled',
  'app:test-fire-hook': 'hook.test_fire',
  'customerFeedback:inbox-set-status': 'feedback.customer_set_status',
  'desktop:install': 'desktop.install',
  'desktop:remove': 'desktop.remove',
  'desktop:run-task': 'desktop.run_task',
  'desktop:set-settings': 'desktop.set_settings',
  'desktop:status': 'desktop.status',
  'docedit:run-in-session': 'doc.edit_in_session',
  'epic:refresh-agent-snapshot': 'epic.refresh_snapshot',
  'plugins:abort': 'plugin.abort',
  'promptSessions:create-worktree': 'epic.create_worktree',
  'telemetry:flush-now': 'telemetry.flush',
  'updater:cancel-deferred': 'updater.cancel_deferred',
  'updater:check': 'updater.check',
  'updater:install': 'updater.install',
  'voice:install-engine': 'voice.install_engine',
  'voice:set-engine': 'voice.set_engine',
  'voice:set-tts-enabled': 'voice.set_tts',
  'voice:set-turn-detector': 'voice.set_turn_detector', 'voice:set-submit': 'voice.set_submit',
  'voice:wizard-complete': 'voice.wizard_complete',
  'agents:delete-persona': 'persona.delete',
  'agents:save-persona': 'persona.save',
  'app:archive-project': 'project.folder_archive',
  'app:claude-bin-status': 'app.status',
  'app:create-project-folder': 'project.folder_create',
  'app:delegation-readiness': 'app.status',
  'app:git-branch': 'git.status',
  'app:home-self-check': 'app.status',
  'app:install-destructive-git-guard': 'guard.install',
  'app:install-inline-implementation-guard': 'guard.install',
  'app:install-prd-write-guard': 'guard.install',
  'app:install-self-schedule-guard': 'guard.install',
  'app:prereqs-run-fix': 'app.prereqs_fix',
  'app:version': 'app.status',
  'appPreview:list': 'preview.list',
  'appPreview:scripts': 'preview.scripts',
  'appPreview:start': 'preview.start',
  'appPreview:stop': 'preview.stop',
  'billing:fetch': 'billing.usage',
  'claudeConfig:patch': 'claude.patch',
  'claudeConfig:read': 'claude.config',
  'customerFeedback:inbox-link-epic': 'feedback.link_epic',
  'customerFeedback:inbox-pull': 'feedback.pull',
  'customerFeedback:mark-seen': 'feedback.mark_seen',
  'customerFeedback:refresh-status': 'feedback.refresh_status',
  'diagnostics:heap-snapshot': 'diagnostics.heap_snapshot',
  'docedit:run': 'doc.edit',
  'epicChanges:get': 'epic.changes',
  'epicDelegationStats:get': 'epic.delegation_stats',
  'exchanges:list': 'exchanges.list',
  'git:status': 'git.status',
  'history:aggregate': 'history.get',
  'history:dashboard': 'history.get',
  'history:loop-efficiency': 'history.get',
  'history:validation-quality': 'history.get',
  'loginItem:set-enabled': 'app.option_set',
  'loginItem:status': 'app.option',
  'macros:remove-from-project': 'macro.remove_from_project',
  'macros:set-project': 'macro.set_project',
  'memory:agents': 'memory.agents',
  'memory:aggregate': 'memory.aggregate',
  'memory:archive': 'memory.archive',
  'memory:ask': 'memory.ask',
  'memory:create': 'memory.create',
  'memory:delete': 'memory.delete',
  'memory:list': 'memory.list',
  'memory:listArchived': 'memory.list_archived',
  'memory:proposeFix': 'memory.propose_fix',
  'memory:read': 'memory.read',
  'memory:restore': 'memory.restore',
  'memory:stale': 'memory.stale',
  'memory:verify': 'memory.verify',
  'memory:write': 'memory.write',
  'models:catalog': 'models.catalog',
  'opsRetention:get': 'app.option',
  'opsRetention:set': 'app.option_set',
  'otel:get-config': 'app.option',
  'otel:set-config': 'app.option_set',
  'plugins:install': 'plugin.install',
  'plugins:set-enabled': 'plugin.set_enabled',
  'plugins:uninstall': 'plugin.uninstall',
  'project-brief:get': 'brief.get',
  'project-brief:refresh': 'brief.refresh',
  'project-brief:set-pin': 'brief.set_pin',
  'project-brief:update': 'brief.update',
  'project-pages:delete': 'page.delete',
  'project-pages:get': 'page.get',
  'project-pages:md-network': 'page.md_network',
  'project-pages:md-review': 'page.md_review',
  'project-pages:rename': 'page.rename',
  'project-videos:rebuild-with-script': 'video.rebuild',
  'project-videos:review-decide': 'video.review_decide',
  'project-videos:review-list': 'video.reviews',
  'project-videos:review-retry': 'video.review_retry',
  'project-videos:styles-delete': 'video.styles_delete',
  'project-videos:styles-list': 'video.styles',
  'project-videos:styles-save': 'video.styles_save',
  'promptSessions:list-archived': 'epic.archived',
  'promptSessions:merge-to-main': 'epic.merge',
  'promptSessions:owner-comment': 'epic.comment',
  'promptSessions:read-archived': 'epic.archived',
  'promptSessions:read-session-transcript': 'epic.transcript',
  'promptSessions:reopen': 'epic.reopen',
  'promptSessions:send-back': 'epic.send_back',
  'promptSessions:set-worktree-disabled': 'epic.worktree_set',
  'schedule:adopt-prd': 'scheduler.adopt_prd',
  'schedule:clear-queue': 'scheduler.clear_queue',
  'schedule:force-tick': 'scheduler.force_tick',
  'schedule:get-history': 'scheduler.history',
  'schedule:health': 'scheduler.health',
  'schedule:read-log': 'scheduler.log',
  'schedule:rescan': 'scheduler.rescan',
  'schedule:run-now': 'scheduler.run_now',
  'schedule:set-config': 'scheduler.config_set',
  'schedule:set-prd-disposition': 'scheduler.set_disposition',
  'schedule:state': 'scheduler.state',
  'siteFeedback:drain-now': 'feedback.drain_now',
  'siteFeedback:inbox-link-epic': 'feedback.link_epic',
  'siteFeedback:inbox-remove': 'feedback.remove',
  'supervisor:tick-now': 'supervisor.tick',
  'telemetry:get-config': 'app.option',
  'telemetry:set-config': 'app.option_set',
  'toolRisk:read': 'app.option',
  'toolRisk:write': 'app.option_set',
  'transcript:page': 'transcript.page',
  'transcript:usageFor': 'transcript.usage',
  'updater:set-enabled': 'app.option_set',
  'updater:status': 'app.option',
  'videos:script-switch-get': 'video.script_switch',
  'voices:approve': 'voice.approve',
  'voices:delete': 'voice.delete',
  'voices:unapprove': 'voice.unapprove',
  'watchers:add': 'watcher.add',
  'watchers:kill-tab': 'watcher.kill_tab',
  'watchers:list': 'watcher.list',
  'watchers:remove': 'watcher.remove',
  'webRemote:disable': 'web_remote.set_enabled',
  'webRemote:enable': 'web_remote.set_enabled',
  'webRemote:get-status': 'web_remote.status',
};

/** Channel -> existing MCP tool name (TOOLS). */
const CHANNEL_TO_TOOL = {
  'agents:list-personas': 'agent_list',
  'artifacts:list': 'artifact_list',
  'chat:create-prd': 'scheduler_create_prd',
  'customerFeedback:submit': 'customer_feedback_submit',
  'desktop:stop-task': 'desktop_stop',
  'macros:delete': 'macro_delete',
  'macros:list': 'macro_list',
  'macros:save': 'macro_save',
  'project-pages:matrix': 'project_matrix_read',
  'promptSessions:repaired-refutations': 'epic_get',
  'schedule:archive-prd': 'scheduler_archive_prd',
  'schedule:list-prds': 'scheduler_list_prds',
  'schedule:pause': 'scheduler_pause',
  'schedule:read-prd': 'scheduler_get_prd',
  'schedule:reset-job': 'scheduler_reset_job',
  'schedule:resume': 'scheduler_resume',
  'schedule:retag-prd': 'scheduler_retag_prd',
  'schedule:session-slots': 'scheduler_slots_get',
  'schedule:set-session-slots': 'scheduler_slots_set',
  'siteFeedback:inbox-get': 'customer_feedback_get',
  'siteFeedback:inbox-list': 'customer_feedback_list',
  'siteFeedback:inbox-set-status': 'customer_feedback_set_status',
  'siteFeedback:widget-create': 'feedback_widget_create',
  'siteFeedback:widget-delete': 'feedback_widget_delete',
  'siteFeedback:widget-list': 'feedback_widget_list',
  'siteFeedback:widget-snippet': 'feedback_widget_snippet',
  'siteFeedback:widget-update': 'feedback_widget_update',
  'tasks:get': 'task_get',
  'tasks:list': 'task_list',
  'tasks:set-switch': 'task_switch_set',
  'videos:script-switch-set': 'video_script_switch_set',
  'voices:list': 'voice_list',
  'voices:preview': 'voice_preview',
};

/** Human-only: an agent must never drive these. */
const HUMAN_ONLY = {
  'ambient:set-enabled': 'the owner turns the Ambient Agent on/off at the desktop',
  'ambient:turn': 'carries the owner\'s dictated or typed ambient turn',
  'ambient:stop': 'the owner interrupts the Ambient Agent',
  'ambient:answer': 'answering an ambient confirmation is the human decision itself',
  'ambient:status': 'desktop-only ambient state read for the owner\'s window',
  'ambient:focus-report': 'reports the owner\'s focused Epic from the window',
  'ambient:open-session': 'the owner clicks Open session on a needs-you card',
  'ambient:fit': 'window plumbing — the widget sizes its own window to its content, not a human decision',
  'ambient:set-mode': 'window plumbing — the widget toggles its mini/panel layout, not a human decision',
  'ambient:speak-state': 'window plumbing — the widget reports whether its TTS is playing, not a human decision',
  'desktop:confirm-answer': 'approving a supervised drive action is the owner at the keyboard',
  'history:scan-projects': 'all-projects scan stays a window action (cost)',
  'history:token-attribution': '7-day transcript scan (~1.4 GB) stays a window action (cost)',
  'needsYou:answer': 'answering an open question is the human decision itself',
  'epic:purge': 'only a human purges an Epic',
  'promptSessions:create-epic': 'SINGLE-CREATOR LAW: only a human pressing New Epic mints an Epic',
  'macros:dispatch-job': 'a macro press is a New Session mint (single-creator law)',
  'schedule:write-prd': 'PRD authoring is API-only (scheduler_create_prd); never a raw write',
  'scheduler:confirm-tool': 'a human decision on a risky tool resumes the session',
  'app:reboot-app': 'restarting the app kills every running job, the caller included',
  'webRemote:pair': 'device pairing needs the on-screen code',
  'webRemote:confirm-sas': 'pairing SAS confirmation is a human check',
  'webRemote:revoke-device': 'device revocation is human-only',
  'webRemote:revoke-all': 'device revocation is human-only',
  'webRemote:relay-client-revoke': 'device revocation is human-only',
  'webRemote:enable-control': 'granting remote control is a human grant',
  'webRemote:disable-control': 'remote-control grant is a human grant',
  'webRemote:service-pair-start': 'service pairing needs the on-screen code',
  'webRemote:service-pair-cancel': 'service pairing is human-driven',
  'webRemote:service-confirm-sas': 'pairing SAS confirmation is a human check',
  'webRemote:service-revoke': 'service revocation is human-only',
  'webRemote:service-set-start-work': 'the start-work grant is a human grant',
  'chat:note-queued-human-prompt': 'records human-origin evidence in the human-prompt ledger; an agent driving it would forge a human quote',
  'chat:note-queued-human-prompt-removed': 'clears human-origin evidence in the human-prompt ledger; human-only like its pair',
};

/** Window-bound: meaningless without the renderer window. */
const UI_LOCAL = {
  'localModels:list': 'local Ollama probe for the New Session model picker; agents can query Ollama directly',
  'clipboard:paste-image': 'clipboard', 'clipboard:paste-text': 'clipboard', 'clipboard:write-text': 'clipboard',
  'shell:open': 'shell', 'schedule:open-folder': 'shell (opens a folder in the OS file manager)',
  'pty:alive': 'pty', 'pty:kill': 'pty', 'pty:resize': 'pty', 'pty:spawn': 'pty', 'pty:write': 'pty',
  'agentCli:terminal-command': 'pty (terminal launch command)', 'packs:terminal-args': 'pty (terminal launch args)',
  'layout:load': 'layout', 'layout:save': 'layout',
  'sessions:load': 'sessions load/save', 'sessions:save': 'sessions load/save',
  'voice:get-hotkey-config': 'voice hotkey', 'voice:set-hotkey': 'voice hotkey',
  'voice:ensure-mic': 'OS microphone permission prompt for this window',
  'voice:get-device-pref': 'voice mic', 'voice:set-device-pref': 'voice mic',
  'voice:set-recording': 'voice mic', 'voice:transcribe': 'voice mic',
  'transcript:subscribe': 'transcript subscribe', 'transcript:unsubscribe': 'transcript unsubscribe',
  'transcript:buffer': 'transcript buffer', 'transcript:close': 'transcript close',
  'project-pages:watch': 'project-pages watch', 'project-pages:unwatch': 'project-pages unwatch',
  'config:watch': 'file watch for the open editor', 'config:unwatch': 'file watch for the open editor',
  'app:pick-directory': 'directory picker',
  'app:is-e2e': 'e2e flag', 'app:launch-mode': 'launch flags', 'app:cwd': 'launch flags', 'app:home-dir': 'launch flags',
  'files:create': 'files:*', 'files:delete': 'files:*', 'files:duplicate': 'files:*', 'files:list': 'files:*',
  'files:read': 'files:*', 'files:rename': 'files:*', 'files:save-binary': 'files:*', 'files:write': 'files:*',
  'log:dir': 'log internals', 'log:write': 'log internals', 'auditLog:append': 'audit internals',
  'chat:run': 'chat run plumbing', 'chat:cancel': 'chat run plumbing', 'chat:classify-ticket': 'chat run plumbing',
  'chat:external-new-session-result': 'chat run plumbing', 'chat:external-send-result': 'chat run plumbing',
  'promptSessions:archiveTranscript': 'promptSessions persistence', 'promptSessions:write-archive': 'promptSessions persistence',
  'promptSessions:load-active-index': 'promptSessions persistence', 'promptSessions:merge-active-index': 'promptSessions persistence',
  'promptSessions:list-restorable': 'promptSessions persistence', 'promptSessions:list-restorable-recent': 'promptSessions persistence',
  'promptSessionTranscript:append': 'promptSessions persistence', 'promptSessionTranscript:read': 'promptSessions persistence',
  'config:write-json': 'raw file write: agents use native file tools; named files are claude.patch / app.settings_set',
  'config:write-text': 'raw file write: agents use native file tools; named files are claude.patch / app.settings_set',
};

/** Write channels no op or tool covers yet. RATCHET: this list may only shrink. */
const UNCOVERED_WRITES = {};
const UNCOVERED_WRITES_SIZE = 0;

/** Read channels no op or tool covers yet. RATCHET: this list may only shrink. */
const UNCOVERED_READS = {};
const UNCOVERED_READS_SIZE = 0;

const MAPS = { CHANNEL_TO_OP, CHANNEL_TO_TOOL, HUMAN_ONLY, UI_LOCAL, UNCOVERED_WRITES, UNCOVERED_READS };

function collectChannels() {
  const text = fs.readFileSync(path.join(REPO, PRELOAD_REL), 'utf8');
  const sf = ts.createSourceFile(PRELOAD_REL, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const channels = new Set();
  const nonLiteral = [];
  const walk = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const pa = node.expression;
      if (ts.isIdentifier(pa.expression) && pa.expression.text === 'ipcRenderer'
        && (pa.name.text === 'invoke' || pa.name.text === 'send')) {
        const a = node.arguments[0];
        if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a))) channels.add(a.text);
        else nonLiteral.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return { channels, nonLiteral };
}

test('every preload channel argument is a string literal', () => {
  const { channels, nonLiteral } = collectChannels();
  expect(channels.size).toBeGreaterThan(100);
  expect(nonLiteral, `non-literal ipcRenderer channel at ${PRELOAD_REL} line(s)`).toEqual([]);
});

test('every preload channel sits in exactly one map', () => {
  const { channels } = collectChannels();
  const problems = [];
  for (const ch of channels) {
    const hits = Object.entries(MAPS).filter(([, m]) => Object.prototype.hasOwnProperty.call(m, ch)).map(([n]) => n);
    if (hits.length !== 1) problems.push(`${ch}: in ${hits.length ? hits.join(', ') : 'no map'}`);
  }
  for (const [name, m] of Object.entries(MAPS)) {
    for (const ch of Object.keys(m)) if (!channels.has(ch)) problems.push(`${ch}: in ${name} but not in the preload (remove it)`);
  }
  expect(problems).toEqual([]);
});

test('CHANNEL_TO_OP names registered ops', () => {
  const ops = new Set(listOps().map((o) => o.name));
  const missing = Object.entries(CHANNEL_TO_OP).filter(([, op]) => !ops.has(op));
  expect(missing).toEqual([]);
});

test('CHANNEL_TO_TOOL names existing MCP tools', () => {
  const tools = new Set(TOOLS.map((t) => t.name));
  const missing = Object.entries(CHANNEL_TO_TOOL).filter(([, t]) => !tools.has(t));
  expect(missing).toEqual([]);
});

test('HUMAN_ONLY, UI_LOCAL and gap entries carry a reason; required human-only channels are listed', () => {
  for (const m of [HUMAN_ONLY, UI_LOCAL, UNCOVERED_WRITES, UNCOVERED_READS]) {
    for (const [ch, reason] of Object.entries(m)) expect(typeof reason === 'string' && reason.length > 0, ch).toBe(true);
  }
  for (const ch of ['needsYou:answer', 'epic:purge', 'promptSessions:create-epic', 'schedule:write-prd',
    'webRemote:pair', 'webRemote:revoke-device', 'webRemote:service-pair-start', 'webRemote:service-revoke']) {
    expect(HUMAN_ONLY[ch], ch).toBeTruthy();
  }
});

test('uncovered gap lists only shrink (ratchet)', () => {
  const w = Object.keys(UNCOVERED_WRITES).length;
  const r = Object.keys(UNCOVERED_READS).length;
  expect(w, 'UNCOVERED_WRITES grew: add an op to src/main/lib/agentOps/ops instead').toBeLessThanOrEqual(UNCOVERED_WRITES_SIZE);
  expect(r, 'UNCOVERED_READS grew: add an op to src/main/lib/agentOps/ops instead').toBeLessThanOrEqual(UNCOVERED_READS_SIZE);
  // Shrank? Lower the pinned size so the ratchet holds.
  expect(w, 'UNCOVERED_WRITES shrank: lower UNCOVERED_WRITES_SIZE').toBe(UNCOVERED_WRITES_SIZE);
  expect(r, 'UNCOVERED_READS shrank: lower UNCOVERED_READS_SIZE').toBe(UNCOVERED_READS_SIZE);
});

test('MCP tool count stays within TOOL_BUDGET', () => {
  expect(TOOLS.length, 'add an op to src/main/lib/agentOps/ops instead of a new MCP tool').toBeLessThanOrEqual(TOOL_BUDGET);
});
