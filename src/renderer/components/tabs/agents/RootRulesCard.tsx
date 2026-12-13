import { useEffect, useState, type ReactNode } from 'react'
import type { Armory, ToolRiskMark } from '../../../../preload/api'
import { RiskBadge } from './RiskBadge'

/**
 * The Root card: machine-wide rules every agent inherits — risk marks, tools banned in unattended
 * runs, settings.json allow/deny. Read-only (Settings law: edited only in Settings). Each row is
 * collapsed to a one-line count; a failed or missing source shows 'unavailable'.
 */

const RISK_LABEL: Record<ToolRiskMark, string> = {
  read: 'READ', write: 'WRITE', confirm: 'CONFIRM', irreversible: 'IRREVERSIBLE', money: 'MONEY', public: 'PUBLIC',
}

interface Perms { allow: string[]; deny: string[] }
type Load<T> = { state: 'loading' } | { state: 'error' } | { state: 'ok'; value: T }

const navigateSettings = () => window.dispatchEvent(new CustomEvent('sm:navigate', { detail: 'settings' }))

function Row({ testid, title, summary, link, children }: {
  testid: string; title: string; summary: string; link?: { label: string }; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  return (
    <div data-testid={testid} className="flex flex-col gap-1.5 pt-3 border-t border-line first:border-t-0 first:pt-0">
      <div className="flex items-center gap-2 text-[12px]">
        <button
          type="button"
          data-testid={`${testid}-toggle`}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex-1 min-w-0 flex items-center gap-2 text-left"
        >
          <span aria-hidden="true" className="text-fg-faint">{open ? '▾' : '▸'}</span>
          <span className="text-fg">{title}</span>
          <span data-testid={`${testid}-summary`} className="truncate text-fg-dim">{summary}</span>
        </button>
        {link && (
          <button type="button" data-testid={`${testid}-link`} onClick={navigateSettings} className="text-[12px] font-medium text-accent hover:underline">
            {link.label}
          </button>
        )}
      </div>
      {open && <div data-testid={`${testid}-list`}>{children}</div>}
    </div>
  )
}

const Empty = ({ text }: { text: string }) => <div className="text-[12px] text-fg-faint italic">{text}</div>

export function RootRulesCard() {
  const [armory, setArmory] = useState<Load<Armory>>({ state: 'loading' })
  const [marks, setMarks] = useState<Load<Record<string, ToolRiskMark>>>({ state: 'loading' })
  const [perms, setPerms] = useState<Load<Perms>>({ state: 'loading' })

  useEffect(() => {
    let live = true
    const api = window.api
    const fail = <T,>(set: (v: Load<T>) => void) => () => { if (live) set({ state: 'error' }) }

    const armoryFn = api?.agents?.armory
    if (!armoryFn) setArmory({ state: 'error' })
    else armoryFn({}).then((a) => { if (live) setArmory(a ? { state: 'ok', value: a } : { state: 'error' }) }).catch(fail(setArmory))

    const riskFn = api?.toolRisk?.read
    if (!riskFn) setMarks({ state: 'error' })
    else riskFn({ scope: 'user' }).then((r) => {
      if (live) setMarks(r?.ok ? { state: 'ok', value: r.marks ?? {} } : { state: 'error' })
    }).catch(fail(setMarks))

    const cfgFn = api?.claudeConfig?.read
    if (!cfgFn) setPerms({ state: 'error' })
    else cfgFn({ fileId: 'settings', scope: 'user' }).then((res) => {
      if (!live) return
      // The real IPC only throws or resolves { path, data }; this guards untyped or
      // stubbed replies (e.g. web-remote) so a failure never reads as "0 allow · 0 deny".
      const r = res as { ok?: boolean; data?: unknown } | null | undefined
      if (!r || r.ok === false || typeof r.data !== 'object' || r.data === null || Array.isArray(r.data)) {
        setPerms({ state: 'error' })
        return
      }
      const p = ((r.data as { permissions?: unknown }).permissions ?? {}) as { allow?: unknown; deny?: unknown }
      const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])
      setPerms({ state: 'ok', value: { allow: list(p.allow), deny: list(p.deny) } })
    }).catch(fail(setPerms))

    return () => { live = false }
  }, [])

  const banned = armory.state === 'ok'
    ? [
        ...armory.value.builtins, ...armory.value.bundledSkills,
        ...armory.value.mcpServers.flatMap((m) => [m, ...m.tools]),
      ].filter((i) => i.badges.includes('banned'))
    : []
  const markEntries = marks.state === 'ok' ? Object.entries(marks.value).filter(([, m]) => m !== 'read') : []

  const summarize = (l: Load<unknown>, ok: string) => (l.state === 'error' ? 'unavailable' : l.state === 'loading' ? '…' : ok)

  return (
    <section data-testid="agent-root-rules" className="px-[18px] py-4 rounded-[14px] bg-bg-hi border border-line flex flex-col gap-3">
      <div>
        <div className="text-[11px] font-semibold uppercase tracking-[0.1em] text-fg-faint">Root</div>
        <div className="text-[12px] text-fg-faint">every agent inherits — edit in Settings</div>
      </div>

      <Row testid="root-risk-marks" title="Risk marks" summary={summarize(marks, `${markEntries.length} risk marks`)} link={{ label: 'Edit in Settings ›' }}>
        {marks.state === 'error' ? <Empty text="unavailable" /> : markEntries.length === 0 ? <Empty text="No risk marks set." /> : (
          <ul className="flex flex-col gap-1">
            {markEntries.map(([rule, mark]) => (
              <li key={rule} data-risk-mark={mark} className="flex items-center gap-2 text-[12px]">
                <RiskBadge mark={mark}>{RISK_LABEL[mark]}</RiskBadge>
                <span className="font-mono text-fg-dim truncate">{rule}</span>
              </li>
            ))}
          </ul>
        )}
      </Row>

      <Row testid="root-banned" title="Banned" summary={summarize(armory, `${banned.length} banned in unattended runs`)}>
        {armory.state === 'error' ? <Empty text="unavailable" /> : banned.length === 0 ? <Empty text="Nothing banned." /> : (
          <div className="flex flex-wrap gap-1.5">
            {banned.map((b) => (
              <span key={b.id} data-banned={b.id} className="px-2 py-0.5 rounded-full text-[11px] font-mono bg-red-500/15 text-red-700">{b.label || b.id}</span>
            ))}
          </div>
        )}
      </Row>

      <Row
        testid="root-settings"
        title="settings.json"
        summary={summarize(perms, perms.state === 'ok' ? `${perms.value.allow.length} allow · ${perms.value.deny.length} deny` : '')}
        link={{ label: 'Open Settings ›' }}
      >
        {perms.state !== 'ok' ? <Empty text={perms.state === 'error' ? 'unavailable' : '…'} /> : (
          <div className="flex flex-col gap-1 text-[12px]">
            {(['allow', 'deny'] as const).map((k) => (
              <div key={k} data-perm-kind={k} className="flex flex-wrap gap-1.5 items-center">
                <span className="text-fg-faint w-10">{k}</span>
                {perms.value[k].length === 0 ? <span className="text-fg-faint italic">none</span>
                  : perms.value[k].map((r) => <span key={r} className="font-mono text-fg-dim">{r}</span>)}
              </div>
            ))}
          </div>
        )}
      </Row>
    </section>
  )
}
