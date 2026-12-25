'use strict';
import { describe, it, expect } from 'vitest';
const fs = require('fs');
const path = require('path');
const {
  checkProjectVideoToolRunnable,
  missionAfterSave,
  mcpToolNamesFromScope,
  PROJECT_VIDEO_WRITE_ID,
  PROJECT_VIDEO_REVIEW_WRITE_ID,
} = require('../projectVideoToolCheck.cjs');

const CWD = '/tmp/proj';
const splitTools = (line) => line.split(',').map((s) => s.trim()).filter(Boolean);

function depsFor({ exists = true, tools = null } = {}) {
  return {
    assertAgentTypeWritable: async (cwd, name) => {
      if (!exists) {
        throw new Error(`agentType '${name}' does not resolve to a readable mission or agent file (persona_missing) — checked ${cwd}/.claude/agents/${name}.md and ~/.claude/agents/${name}.md. Available agents: demo-video-builder, dev-lead`);
      }
    },
    resolvePrdPersonaForSpawn: async () => ({ model: 'x', systemPrompt: 's', personaPath: '/p.md', tools, refusal: null }),
  };
}

// Mirror of scripts/scheduler-mcp-server.cjs jobToolScope's name rule, kept
// as a fixed-string oracle (src/main never requires from scripts/).
function jobToolScopeNames(entries) {
  const names = new Set();
  for (const entry of entries) {
    if (!entry.startsWith('mcp__')) continue;
    const i = entry.indexOf('__', 5);
    if (i > 0) names.add(entry.slice(i + 2));
  }
  return names;
}

describe('checkProjectVideoToolRunnable', () => {
  it('rejects a persona that does not resolve, with the available personas', async () => {
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'claude', job: {} }, depsFor({ exists: false }));
    expect(r.ok).toBe(false);
    expect(r.error.startsWith('A Project Video tool runs as a scheduled job, so its mission or agent must be a shipped mission or a file in <cwd>/.claude/missions/, <cwd>/.claude/agents/ or ~/.claude/agents/:')).toBe(true);
    expect(r.error).toContain("agentType 'claude' does not resolve");
    expect(r.error).toContain('Available agents: demo-video-builder, dev-lead');
  });

  it('reports a persona refusal (persona_invalid) from the resolver instead of crashing', async () => {
    const deps = {
      ...depsFor(),
      resolvePrdPersonaForSpawn: async () => ({
        model: null, systemPrompt: null, personaPath: '/p.md', tools: null,
        refusal: { code: 'persona_invalid', detail: "agentType 'v' persona /p.md frontmatter is invalid: model: model is required" },
      }),
    };
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'v', job: {} }, deps);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^A Project Video tool runs as a scheduled job/);
    expect(r.error).toContain('persona_invalid: ');
    expect(r.error).toContain('model is required');
  });

  it('rejects a missing agentName as an unresolved persona', async () => {
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: '', job: {} }, depsFor());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^A Project Video tool runs as a scheduled job/);
  });

  it('rejects the real tiktok-animator tools line (no MCP tools)', async () => {
    const tools = splitTools('Read, Grep, Glob, Bash, Edit, Write');
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'tiktok-animator', job: { review: true } }, depsFor({ tools }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain(PROJECT_VIDEO_WRITE_ID);
    expect(r.error).toContain(PROJECT_VIDEO_REVIEW_WRITE_ID);
    expect(r.error).toContain('a scheduled job can call only the MCP tools its agent lists');
  });

  it('without review, only project_video_write is required', async () => {
    const tools = splitTools('Read, Write');
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: {} }, depsFor({ tools }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain(PROJECT_VIDEO_WRITE_ID);
    expect(r.error).not.toContain(PROJECT_VIDEO_REVIEW_WRITE_ID);
  });

  it('a review tool listing only project_video_write names the review tool as missing', async () => {
    const tools = ['Read', PROJECT_VIDEO_WRITE_ID];
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: { review: true } }, depsFor({ tools }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain(PROJECT_VIDEO_REVIEW_WRITE_ID);
    expect(r.error).not.toContain(PROJECT_VIDEO_WRITE_ID);
  });

  it('a review tool listing both tools is ok', async () => {
    const tools = ['Read', PROJECT_VIDEO_WRITE_ID, PROJECT_VIDEO_REVIEW_WRITE_ID];
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: { review: true } }, depsFor({ tools }));
    expect(r).toEqual({ ok: true });
  });

  it('a non-review tool listing project_video_write is ok', async () => {
    const tools = ['Read', PROJECT_VIDEO_WRITE_ID];
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: {} }, depsFor({ tools }));
    expect(r).toEqual({ ok: true });
  });

  it('an unscoped persona (no tools list, or *) is ok', async () => {
    expect(await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: { review: true } }, depsFor({ tools: null }))).toEqual({ ok: true });
    expect(await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'a', job: { review: true } }, depsFor({ tools: ['*'] }))).toEqual({ ok: true });
  });
});

describe('checkProjectVideoToolRunnable with a mission', () => {
  /** Resolves each name to its own tools list and records the names asked for. */
  function namedDeps(toolsByName) {
    const asked = [];
    return {
      asked,
      assertAgentTypeWritable: async (_cwd, name) => {
        asked.push(name);
        if (!(name in toolsByName)) throw new Error(`agentType '${name}' does not resolve`);
      },
      resolvePrdPersonaForSpawn: async ({ agentType }) => {
        asked.push(agentType);
        return { model: 'x', systemPrompt: 's', personaPath: `/${agentType}.md`, tools: toolsByName[agentType], refusal: null };
      },
    };
  }

  it("checks the mission's tools, not the agent's", async () => {
    const deps = namedDeps({ sm: ['Read'], 'my-video': ['Read', PROJECT_VIDEO_WRITE_ID] });
    expect(await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', mission: 'my-video', job: {} }, deps)).toEqual({ ok: true });
    expect(deps.asked).toEqual(['my-video', 'my-video']);
  });

  it('with review, a mission without the review tool is refused and its file is named', async () => {
    const deps = namedDeps({ sm: ['Read'], 'my-video': ['Read', PROJECT_VIDEO_WRITE_ID] });
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', mission: 'my-video', job: { review: true } }, deps);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Mission 'my-video'");
    expect(r.error).toContain(`Add ${PROJECT_VIDEO_REVIEW_WRITE_ID} to the tools: line of /my-video.md`);
  });

  it('refuses a mission that does not resolve', async () => {
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', mission: 'gone', job: {} }, namedDeps({ sm: ['Read'] }));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^A Project Video tool runs as a scheduled job/);
    expect(r.error).toContain("agentType 'gone' does not resolve");
  });

  const SM_TOOLS = {
    'a tools list without the save tool': ['Read'],
    'a tools list with the save tool': ['Read', PROJECT_VIDEO_WRITE_ID, PROJECT_VIDEO_REVIEW_WRITE_ID],
    'tools: *': ['*'],
    'no tools line': null,
  };
  const smRefusal = (ids) => ({
    ok: false,
    error: expect.stringContaining(`Set \`mission\` to a mission that lists ${ids} (a shipped mission or a file in <cwd>/.claude/missions/)`),
  });

  it.each(Object.entries(SM_TOOLS))('refuses sm with no mission before reading sm.md: %s', async (_label, tools) => {
    const errors = new Set();
    for (const mission of [undefined, null, '']) {
      const deps = namedDeps({ sm: tools });
      const plain = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', mission, job: {} }, deps);
      expect(plain).toEqual(smRefusal(PROJECT_VIDEO_WRITE_ID));
      expect(plain.error).not.toContain(PROJECT_VIDEO_REVIEW_WRITE_ID);
      const review = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', mission, job: { review: true } }, deps);
      expect(review).toEqual(smRefusal(`${PROJECT_VIDEO_WRITE_ID}, ${PROJECT_VIDEO_REVIEW_WRITE_ID}`));
      expect(deps.asked).toEqual([]);
      errors.add(review.error);
    }
    // The message does not depend on sm.md: the same as for an sm that does not resolve.
    errors.add((await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'sm', job: { review: true } }, namedDeps({}))).error);
    expect(errors.size).toBe(1);
  });

  it('another agent needs no mission: no tools line is ok, a list without the save tool names its file', async () => {
    const deps = namedDeps({ open: null, scoped: ['Read'] });
    expect(await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'open', job: {} }, deps)).toEqual({ ok: true });
    const r = await checkProjectVideoToolRunnable({ cwd: CWD, agentName: 'scoped', job: {} }, deps);
    expect(r.ok).toBe(false);
    expect(r.error).toContain(`Add ${PROJECT_VIDEO_WRITE_ID} to the tools: line of /scoped.md`);
  });
});

describe('missionAfterSave', () => {
  const stored = { agentName: 'sm', mission: 'stored' };
  it('sent wins, null removes, omitted keeps the stored one only while the agent is sm', () => {
    expect(missionAfterSave({ agentName: 'sm', mission: 'sent' }, stored)).toBe('sent');
    expect(missionAfterSave({ agentName: 'sm', mission: null }, stored)).toBe(null);
    expect(missionAfterSave({ agentName: 'sm' }, stored)).toBe('stored');
    expect(missionAfterSave({ agentName: 'other' }, stored)).toBeUndefined();
    expect(missionAfterSave({ agentName: 'sm' }, undefined)).toBeUndefined();
  });
});

describe('mcpToolNamesFromScope', () => {
  it('agrees with jobToolScope on fixed strings', () => {
    const entries = [
      'mcp__session-manager-scheduler__project_video_write',
      'mcp__session-manager-scheduler',
      'Read',
    ];
    const ours = mcpToolNamesFromScope({ tools: entries });
    const theirs = jobToolScopeNames(entries);
    expect([...ours].sort()).toEqual([...theirs].sort());
    expect([...ours]).toEqual(['project_video_write']);
  });

});

describe('lib layout', () => {
  it('lists projectVideoToolCheck under persona-macro', () => {
    const layout = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../../../scripts/lib-layout.json'), 'utf8'));
    expect(layout.projectVideoToolCheck).toBe('persona-macro');
  });
});
