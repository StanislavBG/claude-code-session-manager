# Agents page: Agents, Missions, Tools

Decided with the owner on 2026-12-24. `mock.html#agents|claude|missions|tools` is the source; `renders/` holds
one PNG of each. Numbers and lists in the mock are samples: the app shows real data or nothing.

## Rules

1. **An agent is what a run can reach; a mission is the job.** Never call a mission an agent on this page.
2. **`claude` is allowed everything.** Its page is for monitoring. It has no limits, no edit, no delete.
3. **Never copy a config editor here.** A row shows a short status; `Open ›` goes to the page that owns it.
4. **Never write to `~/.claude` from the `claude` page.**
5. **Never invent a number.** No measured session means no total and no bar. The part that cannot be split
   (Anthropic's instructions, tools, server descriptions, the first message) is one remainder.
6. The word "Tags" is not shown on this page. The three views are Agents, Missions, Tools.

## Frames

| Frame | Built as |
| --- | --- |
| `agents` | the roster (`AgentRoster.tsx`) with a pinned `claude` card first |
| `claude` | `ClaudeAgentPage.tsx`: header, project picker, `ContextStructure` |
| `missions` | `MissionsView.tsx`: You start, Run as jobs, This project's |
| `tools` | `ToolsView.tsx`: MCP servers, Built-in tools, Packs, each with who can use it |

## Layers on the `claude` page

| Layer | Rows | Open goes to |
| --- | --- | --- |
| 1 Anthropic | Claude Code (the remainder) | nothing |
| 2 Your system | CLAUDE.md, Settings, MCP, Skills, Plugins | the Home Claude config tab |
| 3 Project | CLAUDE.md, CLAUDE.local.md when present, Memory index, MCP, Skills, Hooks | the project's Claude config tab |
| 4 This session | Mission and goal | nothing |

A file-based agent (`sm`, Outreach, Publisher) shows the same structure on its sheet, with one more row in
layer 2: its own instructions file.
