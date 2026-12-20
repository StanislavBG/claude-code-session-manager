'use strict';

/**
 * SHIPPED_PERSONA_SEEDS — every distinct version this app has ever bundled
 * for the four seed personas (`src/main/seedAgentPersonas.cjs`'s `PERSONAS`),
 * keyed by persona name. One entry per version actually shipped in
 * `src/seed/agents/<name>.md`'s git history; exact duplicates (same body
 * hash and same `fm`) are dropped.
 *
 * `seedAgentPersonas.cjs`'s upgrade pass only replaces an installed persona
 * file when its body hash matches one of the `bodySha256` values below — a
 * body that never shipped from this app (hand-written, or hand-edited after
 * install) is left alone, never overwritten. `fm` holds every frontmatter
 * key that version had, except `name` and `seedVersion` — those two are
 * never diffed against this list.
 *
 * When you change a bundled persona, add its new version here. The test in
 * seedAgentPersonas.test.cjs prints the entry to paste.
 */

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

const SHIPPED_PERSONA_SEEDS = deepFreeze({
  "sm": [
    {
      commit: "seed-v1",
      bodySha256: "2220598c576485dcedd1cb53ca49259189291ae542eceb7d030ad5d171fe266b",
      fm: {
        description: "Session Manager's operator — the one Actor you talk to in a session. Runs the app's operations (scheduler, hot keys, Tasks, feedback, releases) itself and leads development through the /develop skill, which holds the develop loop's rules.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch, Task",
        model: "opus",
        effort: "medium",
        environment: "open-web",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Operator",
        mcpServers: "session-manager-scheduler",
        packs: "session-manager-dev",
      },
    },
  ],
  "architect": [
    {
      commit: "dba99697",
      bodySha256: "40a4d41445e7fdb128f4f1d8d3eef88b857ca466726b3719b36cb69933f09168",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        tags: "feature, bug, discussion",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "767c3b8e",
      bodySha256: "40a4d41445e7fdb128f4f1d8d3eef88b857ca466726b3719b36cb69933f09168",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        tags: "feature, bug, discussion",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "0c6e625f",
      bodySha256: "40a4d41445e7fdb128f4f1d8d3eef88b857ca466726b3719b36cb69933f09168",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "f91d78eb",
      bodySha256: "f0b9bf01ddb9dc4c52a2c446dd20759070347ccc5b125ddbe812bb82cfec17c6",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "2651bc05",
      bodySha256: "522f0bd3b4119a4fe7a01571907657de2cc2c01129171cf5b60aa16eecaf4375",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "3861-finish-whole-job",
      bodySha256: "c769191b123d30ab967e89066171e3ff73bb90b3fc403c0939bb3a5c394304a1",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, decomposes work into scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a PRD itself — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "seed-v7-two-lanes",
      bodySha256: "468d365253a94fb7c48ff181a90c1bea133743748a93290dc0f781dcd49fa6c8",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, does operations and small provable tweaks itself, queues substantial work as scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a queued PRD — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        model: "opus",
        effort: "medium",
        environment: "open-web",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        tools: "Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch, Task",
      },
    },
    {
      commit: "seed-v8",
      bodySha256: "468d365253a94fb7c48ff181a90c1bea133743748a93290dc0f781dcd49fa6c8",
      fm: {
        description: "The primary Actor for an Epic's whole interactive conversation — owns overall plan and decomposition, clarifies scope, searches before building, does operations and small provable tweaks itself, queues substantial work as scheduled PRDs via /develop, tracks them to completion, and verifies before calling anything done. Never implements a queued PRD — that's dev-lead's job, one PRD at a time, headless. Task-type framing is the Epic's Mission tag's job, not this persona's.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch, Task",
        model: "opus",
        effort: "medium",
        environment: "open-web",
        tags: "feature, bug, discussion, art",
        title: "Engineering — Architect",
        mcpServers: "session-manager-scheduler",
        packs: "session-manager-dev",
      },
    },
  ],
  "dev-lead": [
    {
      commit: "dba99697",
      bodySha256: "7821f5bf3f1617fb4c9ea80c81fc37680bfc4c61346e59f58da456c69ef74a90",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. Not currently wired to run automatically; a PRD must name this persona explicitly (e.g. in its Implementation notes) for an executor to adopt it.",
        model: "fable",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "07b73fac",
      bodySha256: "21284b34473fd4a9b727e8fa2a0702379751d3af0985392a9814f91a4fdc8551",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "2751c9f5",
      bodySha256: "375b46dd6f1edc7b7e304e0be5bf32a4e61ca4adf329bc73d65ba2224e3c7b8a",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "9f8286d7",
      bodySha256: "86e5d8a679c3be879b162140d403f905a1ef9edbcc54b3bf4b3a278425dea841",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "ab4be752",
      bodySha256: "dbd5500968b75cbbe6549e612dc3df5de8d1569fa902cac173705542ea095225",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "535b04f8",
      bodySha256: "91232cfd7ce5fb1dc608ff639a07dcb1c5c13c22502ae4790f51707f498ec917",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "767c3b8e",
      bodySha256: "91232cfd7ce5fb1dc608ff639a07dcb1c5c13c22502ae4790f51707f498ec917",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        effort: "medium",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "2129verify",
      bodySha256: "82b93c1da9a5e3b7dfcfadd1b4689d988a4bd19de2d897ebd3f3158969d741fc",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        model: "sonnet",
        effort: "medium",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "9e400786",
      bodySha256: "82b93c1da9a5e3b7dfcfadd1b4689d988a4bd19de2d897ebd3f3158969d741fc",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        effort: "medium",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "seed-v6",
      bodySha256: "2f774cedfc73f0593e64fca70110c40b46c0cc0614a1dc9e4a22e847e23c2400",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        effort: "medium",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      "commit": "mm-registry",
      "bodySha256": "049f6a9a8578638dd426defd430ba481e1aea9073241ff0ee2b0e094924e3086",
      "fm": {
        "description": "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        "effort": "medium",
        "executorOnly": "true",
        "model": "sonnet",
        "title": "Engineering — Software Engineer",
        "tools": "Read, Grep, Glob, Bash, Edit, Write"
      }
    },
    {
      commit: "followup-commit-trailers",
      bodySha256: "ca65b05026e3d9f603c5a6efeb0d456686d4413089080ad7596cb9f051162646",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        effort: "medium",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Software Engineer",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
      },
    },
    {
      commit: "seed-v9",
      bodySha256: "ca65b05026e3d9f603c5a6efeb0d456686d4413089080ad7596cb9f051162646",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
        model: "sonnet",
        effort: "medium",
        title: "Engineering — Software Engineer",
        packs: "session-manager-dev",
        executorOnly: "true",
      },
    },
    {
      commit: "seed-v10",
      bodySha256: "8a3753ff3a737f2b9b6611c007240e0e6fffc34667fec8efbd266dee535a11e6",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's architect's job. This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
        model: "sonnet",
        effort: "medium",
        title: "Engineering — Software Engineer",
        packs: "session-manager-dev",
        executorOnly: "true",
      },
    },
    {
      commit: "seed-v11",
      bodySha256: "4daca32cd426f1e61d2a96410934079f1e6a0f868d80d7aaeead1aab29e804c3",
      fm: {
        description: "Executes exactly one already-scoped PRD at a time, headless, start to finish — reads the PRD's Goal/Acceptance Criteria/Implementation notes and standards.md, implements it, verifies against its own AC, and reports. Has no visibility into the overall plan — that's the job of the Epic's lead session (sm). This is the default persona a scheduled PRD runs as: the scheduler resolves a PRD's `agentType` frontmatter field (default `dev-lead`) to this file and launches the headless executor AS this persona via `--append-system-prompt`.",
        tools: "Read, Grep, Glob, Bash, Edit, Write",
        model: "sonnet",
        effort: "medium",
        title: "Engineering — Software Engineer",
        packs: "session-manager-dev",
        executorOnly: "true",
      },
    },
  ],
  "project-home-builder": [
    // Not from src/seed git history: this body was written to ~/.claude/agents by this repo's own
    // agent on 2026-08-02, before the seed file existed, so no seed commit ever contained it.
    {
      commit: "pre-seed-2026-08-02",
      bodySha256: "ad9f77d1279b7e8b0856285c361f45d8b339369a63675307817d781e82588662",
      fm: {
        description: "Generates a project's static Project Home/Project Pages from that project's own saved component library and a computed project summary, if that pipeline exists there.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        tags: "project-home-builder",
        title: "Platform — Docs Engineer",
      },
    },
    {
      commit: "e9f2f540",
      bodySha256: "e1c80f465179f814f1e9ea95529434309e5238facdc8c6664cb8f44f8302e148",
      fm: {
        description: "Generates a project's 5 static Project Page HTML files (Home / Marketing Landing / Feature Description / Architecture Overview / Brief) by following the session-manager app's own MCP contract for the pipeline — portable to any machine with the app installed, no source-repo paths required.",
        title: "Project Pages — Builder",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
      },
    },
    {
      commit: "5cc32fa4",
      bodySha256: "7ad61d9b9dbe7f35727baf83f94c3c244deb25133eebb78c9295c9841237dd1c",
      fm: {
        description: "Reads a project and writes ONE self-contained overview page (home.html) for its Project Home tab, then saves it with a single project_home_write call.",
        title: "Project Home — Builder",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
      },
    },
    {
      commit: "e2cdd120",
      bodySha256: "8cef2256f31d1d166a305923388d1d0d2f4f099275df24d869decc35a6cb11bb",
      fm: {
        description: "Reads a project and writes ONE self-contained overview page (home.html) for its Project Home tab, then saves it with a single project_home_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v3",
      bodySha256: "8cef2256f31d1d166a305923388d1d0d2f4f099275df24d869decc35a6cb11bb",
      fm: {
        description: "Reads a project and writes ONE self-contained overview page (home.html) for its Project Home tab, then saves it with a single project_home_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v4",
      bodySha256: "525ba0b41d540bea5804b9c34765e05566555fb8447659a3b3c6579814c4a563",
      fm: {
        description: "Reads a project and writes ONE Knowledge Page (Overview by default, or How it works, FAQ, or a custom topic) for its Project Home tab, then saves it with a single project_page_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write, mcp__session-manager-scheduler__project_page_write",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "persona-no-reach-around",
      bodySha256: "3453b38989b713e6671efdb1417a003dc6fc40fa82e506faf24239c598947c26",
      fm: {
        description: "Reads a project and writes ONE Knowledge Page (Overview by default, or How it works, FAQ, or a custom topic) for its Project Home tab, then saves it with a single project_page_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write, mcp__session-manager-scheduler__project_page_write",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v6-no-commit-pass",
      bodySha256: "69890c9b83fb8f2f3a10ab2e0b6a932c3f86be9d7c1d40276113d08fc4d5ba28",
      fm: {
        description: "Reads a project and writes ONE Knowledge Page (Overview by default, or How it works, FAQ, or a custom topic) for its Project Home tab, then saves it with a single project_page_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write, mcp__session-manager-scheduler__project_page_write",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v7",
      bodySha256: "69890c9b83fb8f2f3a10ab2e0b6a932c3f86be9d7c1d40276113d08fc4d5ba28",
      fm: {
        description: "Reads a project and writes ONE Knowledge Page (Overview by default, or How it works, FAQ, or a custom topic) for its Project Home tab, then saves it with a single project_page_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write, mcp__session-manager-scheduler__project_page_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v8",
      bodySha256: "05dce94b324b8df98e74121fd1156d7b35dad78e92261275d81ba7bf5ee890c0",
      fm: {
        description: "Reads a project and writes ONE Knowledge Page (Overview by default, or How it works, FAQ, or a custom topic) for its Project Home tab, then saves it with a single project_page_write call.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_home_write, mcp__session-manager-scheduler__project_page_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Builder",
        model: "sonnet",
        effort: "medium",
      },
    },
  ],
  "validator": [
    {
      commit: "41c28597",
      bodySha256: "4791f25651b4fc3b7cfa3a26148e6dd1cceec05f057b882516fafcdcc04f71e7",
      fm: {
        description: "Validates a finished PLAN (the PRDs that share one planId) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "7ed8dd1d",
      bodySha256: "80d19294bc8a0e654f242a6177ae14ebdb116c899614c6b6bed503774624a0b8",
      fm: {
        description: "Validates a finished PLAN (the PRDs that share one planId) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "9f8286d7",
      bodySha256: "8e95bfe06f70e7f9ae7f22de829b6f40727714e7f66364d166756b269ad7d50f",
      fm: {
        description: "Validates a finished PLAN (the PRDs that share one planId) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "ab4be752",
      bodySha256: "512ec61490f6b652268bedc2aebd07fb4aafe8df53cfed38bb728348a29f29cc",
      fm: {
        description: "Validates a finished PLAN (the PRDs that share one planId) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "535b04f8",
      bodySha256: "5aeaf796a30ac98bdce440a6fcd088e1c776ae762f2778327439ab8d75a2de94",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "<fill in>",
      bodySha256: "ca159cd47ac4b618af842c6ccd59107fac4a34b0efcfa5dfe7d06875736156ed",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "9e400786",
      bodySha256: "ca159cd47ac4b618af842c6ccd59107fac4a34b0efcfa5dfe7d06875736156ed",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "94bb42df",
      bodySha256: "3e4759c7c8d801edb8ac44222f59373aaa1cd0711358b73705bb93edef2dff7d",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "ca493932",
      bodySha256: "5f81ad780f052adbcd6b64125b6447dcc9927c576bba81f5ff8fb9d58a06174a",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD via sentinel lines. Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "704173f3",
      bodySha256: "043eefdb702c1e99cd1378428828e48d894b585d2f1617810f33e75688f7b39e",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      "commit": "mm-registry",
      "bodySha256": "85760d6b48408f97271c21b7eb5bee51a866265a34a2f4ea8578fa99b2fcd533",
      "fm": {
        "description": "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        "executorOnly": "true",
        "model": "sonnet",
        "title": "Engineering — Plan Validator",
        "tools": "Read, Grep, Glob, Bash"
      }
    },
    {
      commit: "validator-verdict-criteria",
      bodySha256: "e61b8d66ca07b7edd96bb16b0721f2afa1b7626a432d2528dacc1bfd80ae3c71",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "validator-self-review-only",
      bodySha256: "8177df9ecd027d28ad91f353fd1786076515fcc187d6ce98178af3b5047835c4",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "validator-reads-followup-trailers",
      bodySha256: "55c48dee7ee34391b369abb2998c4be5008738f9df5e803623e38ade0de03977",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "validator-persona-live-checks",
      bodySha256: "c8d07138f40690af0ae8ce54bdb69c5377f99d016c345d19c1f9f54403ecffab",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "validator-persona-under-6000",
      bodySha256: "596a7d674b2e71ee698f51cc98096909de3ddee1f17f0600e54891d1ac794266",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        executorOnly: "true",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        tools: "Read, Grep, Glob, Bash",
      },
    },
    {
      commit: "seed-v15",
      bodySha256: "9b0c82b66ae9f681d7784e06cdbd52275902cbbf0c293c5560961e4cf3a56510",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        tools: "Read, Grep, Glob, Bash",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        executorOnly: "true",
      },
    },
    {
      commit: "seed-v15-own-http",
      bodySha256: "dde6a42dd89152c0e2b0e3067829c7bf92d3b0aee99c4c878bf1b6feba31a213",
      fm: {
        description: "Validates a finished PLAN (the PRDs its validate PRD lists) once, after its last PRD lands — re-runs each PRD's gate, checks every acceptance criterion against the real tree, reviews the plan's combined diff, and reports one VERIFIED/REFUTED verdict per PRD as checked JSON (the CLI enforces the schema). Runs headless as a scheduled PRD (agentType: validator); never edits product code and never queues work.",
        tools: "Read, Grep, Glob, Bash",
        model: "sonnet",
        title: "Engineering — Plan Validator",
        executorOnly: "true",
      },
    },
  ],
  "demo-video-builder": [
    {
      commit: "b4f4f84b",
      bodySha256: "4bc6279a4553889f3996c4eb95803a9b38191a959f512b47ee9168b85e49b889",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "93091f6f",
      bodySha256: "57e4272bbdc8960eb033fcf45d4138b05c53a6c14d601bbb464283a96095e172",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "b1fce824",
      bodySha256: "c89991e8aba90f63c1fa5094268aec0e19bd38e5f8af3df375b80112d7a4a781",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "4a7d4a80",
      bodySha256: "6d61ec0653d7866c035d59c6ee09421a8ed8ce657f842040b064d84a83d447e0",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "6d484642",
      bodySha256: "f663bd4f82ce140dd23d8a9760c1ad7237c99b741fc0f96dd66c41932df192ca",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "e477754c",
      bodySha256: "cfb0c7fa8c74dbc731ad352a06cd94717446fe0151bb86e93acc56df45f2c3b1",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "sonnet",
        effort: "medium",
      },
    },
    {
      commit: "seed-v4",
      bodySha256: "247f5244d376e9842f368955bdb9b6c7c4bfc45821ba44aa6ebf44aa30b5afb1",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v5",
      bodySha256: "503ab8eed370d546f0435ac56a1470a1af31c6c665a2660af8c94b4d9ed6361a",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v6",
      bodySha256: "503ab8eed370d546f0435ac56a1470a1af31c6c665a2660af8c94b4d9ed6361a",
      fm: {
        description: "30-second self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v7",
      bodySha256: "7d2040de1734c23148c3870b6ce3a3e5ce2aa319637dc7fc0cc2af63ec1b3036",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_demo_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v8",
      bodySha256: "cf1bff8a70042f93fa18d2102ca71b969825377b9460834f3d2ae15f915d206b",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "persona-no-reach-around",
      bodySha256: "259ae44d41f10990d55d1444d3bbf97012a9330d5bfb2ac5a7229113bb125e36",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "94bb42df",
      bodySha256: "a94b4555c975711a57ab35a90db8de10f47065cddf83b47c3be75822728de069",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "persona-stop-on-kit-failure",
      bodySha256: "a7c0865ff50d55941a559dbae2d4e066545641e5925d7e68784002c39638ce5b",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v12",
      bodySha256: "d1d613bde0b771872ecbd2e353e8f872fcca2949b51ba595a88c810f4a03bd66",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        effort: "max",
        model: "opus",
        title: "Project Home — Demo Video",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
      },
    },
    {
      commit: "seed-v13",
      bodySha256: "c2d469bb8386e19c1e2f0de79e7c891eed3a10bc81d0ac4ab93436beca286080",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v14",
      bodySha256: "b65ef654c1ab9671b3781dfe6d70f936b984f226d11a03dd894f1b66993b8b35",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v15",
      bodySha256: "b75f3f3bb195fef2b6c451fd6e20c54132764bff4d11253371b948fab4396a5f",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      "commit": "mm-registry",
      "bodySha256": "a8e9aaeef7efa62c9efaa3b0338b593516bd75e139058db5dd5cf0082c9e4c12",
      "fm": {
        "description": "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        "effort": "max",
        "model": "opus",
        "title": "Project Home — Demo Video",
        "tools": "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write"
      }
    },
    {
      commit: "seed-v17",
      bodySha256: "a8e9aaeef7efa62c9efaa3b0338b593516bd75e139058db5dd5cf0082c9e4c12",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v18",
      bodySha256: "282b99ac85c30ba6c6075597732cb212e9f1e70d8970643a2a270efe36d5a03d",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v19",
      bodySha256: "a6478eea07eaac1665847e08ae1f42bdb0d7b8bddfbcfc491d29ea842771602f",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v20",
      bodySha256: "1ec4facff8cf740f57313ffca32fc0abd1dce7438c2642097b530f5b2ed48d0b",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v21",
      bodySha256: "f8bd1686767fe0105211d59d48ce5676fa40d0948eb2a496080b57534965ed76",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v22",
      bodySha256: "5401a01bcc363cae894655faa613119193e432e28641f8bf4004be3b6b7a8c49",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v23",
      bodySha256: "a2a8606a00002f7836fcf680206d37153dd2c31dd7528389402485d0b4e02fb0",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v24",
      bodySha256: "0478a7018d9e6bc5b9b4820dd4942518ca997928da10c9ae8558ba40144cf99d",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v25",
      bodySha256: "c43fa11636e42f7e4c973557b9052523508cb68109cc34fe78b5a70432bf8318",
      fm: {
        description: "30-second or 1-minute self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v26",
      bodySha256: "c48328814ab112810536bae57bce2131e1efd848d4b63afbec4184402ac500b1",
      fm: {
        description: "Any-length (5-300 s) self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v27",
      bodySha256: "5545e0a27ca51bf7cb5f7bf83e3cf072c2915547d97b22cccfc880c55367e2e3",
      fm: {
        description: "Any-length (5-300 s) self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v28",
      bodySha256: "a2ca89e3de2840e7014fdd6c85e8ea0508e70d6078561b1417e5315571fc50aa",
      fm: {
        description: "Any-length (5-300 s) self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
    {
      commit: "seed-v29",
      bodySha256: "82ab2d7ed63bb8f5109e5b8ab95ebe5bae87b46df20db812ba903bdd6c9f0604",
      fm: {
        description: "Any-length (5-300 s) self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },    {
      commit: "seed-v30",
      bodySha256: "22411c933480ea6fedab352da9cf6156d3280d9ef675941ffd256ab5dfd10711",
      fm: {
        description: "Any-length (5-300 s) self-contained HTML/JS demo video for Project Home, saved via project_video_write.",
        tools: "Read, Grep, Glob, Bash, Write, Edit, mcp__session-manager-scheduler__project_demo_video_write, mcp__session-manager-scheduler__project_video_write, mcp__session-manager-scheduler__project_character_write, mcp__session-manager-scheduler__project_video_review_write, mcp__session-manager-scheduler__project_video_outcome_write",
        mcpServers: "session-manager-scheduler",
        title: "Project Home — Demo Video",
        model: "opus",
        effort: "max",
      },
    },
  ],
  "blender-artist": [
    {
      commit: "0c6e625f",
      bodySha256: "9cc52c7a1e35f81a158cccfd6b05974ed7a95e23cb98666c8f68dab54c9a6b5a",
      fm: {
        description: "Expert 3D character artist for games — modeling, rigging, skinning, shape keys and keyframe animation in Blender, driven headlessly through Blender's Python API and the Blender MCP, verified in-engine with the Godot CLI. Executes exactly one already-scoped art PRD at a time (the dev-lead equivalent for 3D assets). Use for any change whose source of truth is a .blend file.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, mcp__blender__execute_blender_code_for_cli, mcp__blender__get_blendfile_summary_datablocks_for_cli, mcp__blender__get_blendfile_summary_usage_guess_for_cli, mcp__blender__get_blendfile_summary_missing_files_for_cli, mcp__blender__get_python_api_docs, mcp__blender__search_api_docs, mcp__blender__search_manual_docs, mcp__blender__render_thumbnail_to_path, mcp__blender__render_viewport_to_path, mcp__blender__execute_blender_code, mcp__blender__get_objects_summary, mcp__blender__get_object_detail_summary, mcp__blender__get_screenshot_of_area_as_image",
        title: "Games — 3D Character Artist (Blender)",
        model: "opus",
        effort: "high",
        tags: "art",
        executorOnly: "true",
      },
    },
    {
      commit: "seed-v2",
      bodySha256: "9cc52c7a1e35f81a158cccfd6b05974ed7a95e23cb98666c8f68dab54c9a6b5a",
      fm: {
        description: "Expert 3D character artist for games — modeling, rigging, skinning, shape keys and keyframe animation in Blender, driven headlessly through Blender's Python API and the Blender MCP, verified in-engine with the Godot CLI. Executes exactly one already-scoped art PRD at a time (the dev-lead equivalent for 3D assets). Use for any change whose source of truth is a .blend file.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, mcp__blender__execute_blender_code_for_cli, mcp__blender__get_blendfile_summary_datablocks_for_cli, mcp__blender__get_blendfile_summary_usage_guess_for_cli, mcp__blender__get_blendfile_summary_missing_files_for_cli, mcp__blender__get_python_api_docs, mcp__blender__search_api_docs, mcp__blender__search_manual_docs, mcp__blender__render_thumbnail_to_path, mcp__blender__render_viewport_to_path, mcp__blender__execute_blender_code, mcp__blender__get_objects_summary, mcp__blender__get_object_detail_summary, mcp__blender__get_screenshot_of_area_as_image",
        mcpServers: "blender",
        model: "opus",
        effort: "high",
        tags: "art",
        title: "Games — 3D Character Artist (Blender)",
        executorOnly: "true",
      },
    },
    {
      commit: "seed-v3",
      bodySha256: "9cc52c7a1e35f81a158cccfd6b05974ed7a95e23cb98666c8f68dab54c9a6b5a",
      fm: {
        description: "LEGACY — superseded by forma-artist (Forma, Jolteon, BoneDry). Expert 3D character artist for games working in Blender through its Python API and the Blender MCP, verified in-engine with the Godot CLI. Executes exactly one already-scoped art PRD at a time. Use only for assets a project has not yet ported off a .blend source of truth; new 3D art uses forma-artist.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, mcp__blender__execute_blender_code_for_cli, mcp__blender__get_blendfile_summary_datablocks_for_cli, mcp__blender__get_blendfile_summary_usage_guess_for_cli, mcp__blender__get_blendfile_summary_missing_files_for_cli, mcp__blender__get_python_api_docs, mcp__blender__search_api_docs, mcp__blender__search_manual_docs, mcp__blender__render_thumbnail_to_path, mcp__blender__render_viewport_to_path, mcp__blender__execute_blender_code, mcp__blender__get_objects_summary, mcp__blender__get_object_detail_summary, mcp__blender__get_screenshot_of_area_as_image",
        mcpServers: "blender",
        model: "opus",
        effort: "high",
        tags: "art",
        title: "Games — 3D Character Artist (Blender, legacy)",
        executorOnly: "true",
      },
    },
  ],
  "forma-artist": [
    {
      commit: "seed-v1",
      bodySha256: "79611787d04de89ab7dfc6f3dbee990347fd8014f0c3f2e99034568379f07776",
      fm: {
        description: "Expert 3D artist for games on the wrong-nebula stack — Forma for geometry, Jolteon for rendering, BoneDry for rigging and animation — driven headlessly through their MCP servers and CLIs, verified with contact sheets and the engine CLI. Executes exactly one already-scoped art PRD at a time (the dev-lead equivalent for 3D assets). Succeeds blender-artist; use for any asset whose source of truth is a committed Forma, Jolteon or BoneDry script.",
        tools: "Read, Grep, Glob, Bash, Edit, Write, mcp__forma__eval, mcp__forma__inspect, mcp__forma__tx, mcp__forma__export, mcp__jolteon__eval, mcp__jolteon__inspect, mcp__jolteon__tx, mcp__jolteon__export, mcp__bonedry__eval, mcp__bonedry__inspect, mcp__bonedry__tx, mcp__bonedry__export",
        mcpServers: "forma, jolteon, bonedry",
        model: "opus",
        effort: "high",
        tags: "art",
        title: "Games — 3D Artist (Forma, Jolteon, BoneDry)",
        executorOnly: "true",
      },
    },
  ],
  "competitive-researcher": [
    {
      commit: "seed-v1",
      bodySha256: "4c6df5cb5a6486ea507fd6f985f324c9bd2557f1aed50ebd30dd666662267fda",
      fm: {
        description: "The Haiku collector for the Competitor matrix — run as a subagent by competitive-analyst, it researches ONE product's official announcements, dev blogs, changelogs and docs plus what users rave about or ask for, and writes cited JSON findings to the path it is given.",
        tools: "WebSearch, WebFetch, Read, Write",
        title: "Research — Competitor collector",
        model: "haiku",
        effort: "low",
      },
    },
    {
      commit: "seed-v2",
      bodySha256: "4c6df5cb5a6486ea507fd6f985f324c9bd2557f1aed50ebd30dd666662267fda",
      fm: {
        description: "The Haiku collector for the Competitor matrix — run as a subagent by competitive-analyst, it researches ONE product's official announcements, dev blogs, changelogs and docs plus what users rave about or ask for, and writes cited JSON findings to the path it is given.",
        tools: "WebSearch, WebFetch, Read, Write",
        title: "Research — Competitor collector",
        model: "haiku",
        effort: "low",
        environment: "open-web",
      },
    },
  ],
  "competitive-analyst": [
    {
      commit: "seed-v1",
      bodySha256: "8e72237e9b743bb8c26cc701d3ebd6c65212ebf777de37f9eb5f40aeaf224fae",
      fm: {
        description: "The Opus analyst and executor of the Competitor matrix macro — warm-starts from the saved matrix, settles 1..4 competitors, inventories this project's real features, fans out Haiku competitive-researcher subagents, then merges everything into a grouped feature matrix with sentiment and prioritized recommendations and saves it once with project_matrix_write.",
        tools: "Read, Grep, Glob, Bash, Write, WebSearch, WebFetch, Agent, mcp__session-manager-scheduler__project_matrix_read, mcp__session-manager-scheduler__project_matrix_write",
        title: "Research — Competitor analyst",
        model: "opus",
        effort: "high",
        tags: "project-home-builder",
      },
    },
    {
      commit: "seed-v2",
      bodySha256: "8e72237e9b743bb8c26cc701d3ebd6c65212ebf777de37f9eb5f40aeaf224fae",
      fm: {
        description: "The Opus analyst and executor of the Competitor matrix macro — warm-starts from the saved matrix, settles 1..4 competitors, inventories this project's real features, fans out Haiku competitive-researcher subagents, then merges everything into a grouped feature matrix with sentiment and prioritized recommendations and saves it once with project_matrix_write.",
        tools: "Read, Grep, Glob, Bash, Write, WebSearch, WebFetch, Agent, mcp__session-manager-scheduler__project_matrix_read, mcp__session-manager-scheduler__project_matrix_write",
        mcpServers: "session-manager-scheduler",
        title: "Research — Competitor analyst",
        model: "opus",
        effort: "high",
        tags: "project-home-builder",
      },
    },
    {
      commit: "seed-v3",
      bodySha256: "8e72237e9b743bb8c26cc701d3ebd6c65212ebf777de37f9eb5f40aeaf224fae",
      fm: {
        description: "The Opus analyst and executor of the Competitor matrix macro — warm-starts from the saved matrix, settles 1..4 competitors, inventories this project's real features, fans out Haiku competitive-researcher subagents, then merges everything into a grouped feature matrix with sentiment and prioritized recommendations and saves it once with project_matrix_write.",
        tools: "Read, Grep, Glob, Bash, Write, WebSearch, WebFetch, Agent, mcp__session-manager-scheduler__project_matrix_read, mcp__session-manager-scheduler__project_matrix_write",
        mcpServers: "session-manager-scheduler",
        title: "Research — Competitor analyst",
        model: "opus",
        effort: "high",
        tags: "project-home-builder",
        environment: "open-web",
      },
    },
  ],
  "plan-reviewer": [
    {
      commit: "seed-v1",
      bodySha256: "267ccfbbe5767ac2673bdf412c35444677145f9ec7f71d2accfd550d1051e412",
      fm: {
        description: "Reviews a queued plan's PRD text BEFORE dispatch — runs a fixed checklist over every PRD, optionally runs each gate read-only at the plan's base commit, and returns checked JSON per PRD (ok / amend / block with concrete suggested edits) plus plan-level findings. Never edits PRDs or code and never queues work.",
        tools: "Read, Grep, Glob, Bash",
        model: "sonnet",
        effort: "high",
        title: "Engineering — Plan Reviewer",
        executorOnly: "true",
      },
    },
  ],
  "md-network-curator": [
    {
      commit: "seed-v1",
      bodySha256: "04d9ad2c67c7ba55c68661b02883a2a9496a0582571c844022c3f3d3ae53ea41",
      fm: {
        description: "Out-of-band weekly curator of a project's markdown network and memory. Runs the maintaining-md-network Weekly consolidation pass headless and read-only, fans out one subagent per transcript batch, and answers with a record of proposed changes. Only proposes; never edits, deletes or queues.",
        tools: "Read, Grep, Glob, Agent",
        model: "fable",
        effort: "max",
        title: "Engineering — MD Network Curator",
        packs: "session-manager-dev",
        executorOnly: "true",
      },
    },
  ],
});

module.exports = { SHIPPED_PERSONA_SEEDS };
