
class Component extends DCLogic {
  constructor(props) {
    super(props);
    this.state = { theme: 'light', on: true, mode: 'mini', phase: 'listening', heard: '', entries: [{ who: 'agent', text: 'Ambient is on.' }],
      activity: '', driver: '', step: '', speaking: '', pending: null, secs: 30, needs: false, draft: '' };
    this.timers = []; this.iv = null; this.pendingYes = null;
  }
  componentWillUnmount() { this.clear(); }
  clear() { this.timers.forEach(clearTimeout); this.timers = []; if (this.iv) { clearInterval(this.iv); this.iv = null; } }
  after(ms, fn) { this.timers.push(setTimeout(fn, ms)); }
  add(who, text, extra) { this.setState((s) => ({ entries: s.entries.concat([Object.assign({ who, text }, extra || {})]).slice(-6) })); }
  say(text, then, err) {
    this.add(err ? 'err' : 'agent', text);
    this.setState({ phase: err ? 'error' : 'speaking', speaking: text });
    this.after(Math.min(4200, 1000 + text.length * 45), () => {
      this.setState({ phase: this.state.needs ? 'needs' : 'listening', speaking: '' });
      if (then) then();
    });
  }
  hear(text, typed, then) {
    if (typed) { this.add('you', text, { typed: true }); then(); return; }
    const words = text.split(' '); let i = 0;
    this.setState({ phase: 'listening', heard: '' });
    this.iv = setInterval(() => {
      i++; this.setState({ heard: words.slice(0, i).join(' ') });
      if (i >= words.length) { clearInterval(this.iv); this.iv = null; this.after(350, () => { this.setState({ heard: '' }); this.add('you', text); then(); }); }
    }, 170);
  }
  think(ms, then) { this.setState({ phase: 'thinking' }); this.after(ms, then); }
  act(label, driver, step, ms, then) { this.setState({ phase: 'acting', activity: label, driver: driver, step: step || '' }); this.after(ms, then); }
  ask(summary, step, onYes) {
    this.pendingYes = onYes;
    this.setState({ phase: 'confirm', pending: { summary: summary, step: step || '' }, secs: 30 });
    this.iv = setInterval(() => {
      const s = this.state.secs - 1;
      if (s <= 0) { clearInterval(this.iv); this.iv = null; this.setState({ pending: null }); this.say('Cancelled.'); }
      else this.setState({ secs: s });
    }, 1000);
  }
  answer(yes) {
    if (!this.state.pending) { this.say('Nothing to confirm.'); return; }
    if (this.iv) { clearInterval(this.iv); this.iv = null; }
    this.setState({ pending: null });
    if (yes && this.pendingYes) this.pendingYes(); else this.say('Cancelled.');
  }
  run(cmd, typed) {
    if (!this.state.on) return;
    const t = cmd.toLowerCase().trim();
    if (t === 'stop' || t === 'cancel' || t === 'never mind') { this.add('you', cmd, typed ? { typed: true } : {}); return this.stop(); }
    if (t === 'confirm' || t === 'yes' || t === 'deny' || t === 'no') { this.add('you', cmd, typed ? { typed: true } : {}); return this.answer(t === 'confirm' || t === 'yes'); }
    const ph = this.state.phase;
    if (ph === 'thinking' || ph === 'acting' || ph === 'confirm' || this.iv) { this.add('err', 'I’m busy right now, try again in a moment.'); return; }
    if (ph === 'speaking' || ph === 'error') this.clear();
    this.hear(cmd, typed, () => {
      if (t.indexOf('dark') >= 0 || t.indexOf('light') >= 0) {
        const to = t.indexOf('dark') >= 0 ? 'dark' : 'light';
        this.think(1100, () => this.ask('Set theme to ' + to, '', () => this.act('Setting theme', 'Session Manager', '', 700, () => { this.setState({ theme: to }); this.say('Theme set to ' + to + '.'); })));
      } else if (t.indexOf('prompt') === 0) {
        this.think(900, () => this.act('Sending to burrow', 'Session Manager', '', 900, () => { this.setState({ needs: false }); this.say('Queued behind the running turn.'); }));
      } else if (t.indexOf('merge') >= 0) {
        this.think(1100, () => this.act('Opening the pull request', 'Desktop · Chrome', 'Step 2 of 4', 1500, () =>
          this.ask('Click “Merge pull request”', 'Step 3 of 4 · Chrome', () => this.act('Merging', 'Desktop · Chrome', 'Step 4 of 4', 1300, () => this.say('Merged.')))));
      } else if (t.indexOf('running') >= 0) {
        this.think(1200, () => this.say('Two sessions are running in burrow. One of them needs you.'));
      } else if (t.indexOf('open') >= 0) {
        this.think(900, () => this.act('Opening burrow', 'Session Manager', '', 700, () => this.say('Opened burrow.')));
      } else if (t.indexOf('off') >= 0) {
        this.think(800, () => this.ask('Turn Ambient off', '', () => this.say('Ambient is off.', () => this.setState({ on: false }))));
      } else {
        this.think(1000, () => this.say('I didn’t catch that.', null, true));
      }
    });
  }
  stop() {
    this.clear();
    const had = !!this.state.pending;
    this.setState({ pending: null, heard: '', speaking: '', activity: '', phase: this.state.needs ? 'needs' : 'listening' });
    this.add('sys', had ? 'Stopped · confirm denied' : 'Stopped');
  }
  renderVals() {
    const s = this.state, p = s.phase, on = s.on;
    const last = (who) => { for (let i = s.entries.length - 1; i >= 0; i--) if (s.entries[i].who === who) return s.entries[i].text; return ''; };
    const entries = s.entries.map((e, i) => ({ text: e.text, typed: !!e.typed, isYou: e.who === 'you', isAgent: e.who === 'agent', isErr: e.who === 'err', isSys: e.who === 'sys',
      now: p === 'speaking' && i === s.entries.length - 1 && e.who === 'agent' }));
    const capLabel = { listening: 'Listening', thinking: 'Thinking', acting: s.activity, speaking: 'Speaking', error: 'Didn’t work', needs: 'burrow needs you', confirm: '' }[p];
    const capSub = { listening: s.heard ? '“' + s.heard + '…”' : (last('agent') || 'Say “stop” any time'), thinking: '“' + last('you') + '”',
      acting: s.driver + (s.step ? ' · ' + s.step : ''), speaking: s.speaking, error: s.speaking, needs: 'Should the parser tests cover legacy too?', confirm: '' }[p];
    const panSub = { listening: 'Say “stop” any time', thinking: 'Working out what you asked', acting: s.driver + (s.step ? ' · ' + s.step : ''), speaking: 'while I talk',
      error: 'Say it again, or type it', needs: 'Answer with “prompt to burrow: …”', confirm: 'Confirm or deny' }[p];
    const c40 = 2 * Math.PI * 18.5, c36 = 2 * Math.PI * 16.5, f = s.secs / 30;
    const go = (cmd) => () => this.run(cmd, false);
    return {
      theme: s.theme, isOff: !on, isMini: on && s.mode === 'mini', isPanel: on && s.mode === 'panel',
      pListening: p === 'listening', pThinking: p === 'thinking', pActing: p === 'acting', pSpeaking: p === 'speaking', pConfirm: p === 'confirm', pNeeds: p === 'needs', pError: p === 'error',
      capsuleNormal: p !== 'confirm', capsuleConfirm: p === 'confirm',
      capBorder: (p === 'needs') ? '1.5px solid var(--clay)' : '1px solid var(--line)',
      capLabel: capLabel, capSub: capSub, panLabel: p === 'confirm' ? 'Waiting for you' : capLabel, panSub: panSub,
      micOn: p !== 'speaking', micOff: p === 'speaking',
      entries: entries, heard: s.heard, hasHeard: !!s.heard,
      activity: s.activity, driver: s.driver, step: s.step,
      pSummary: s.pending ? s.pending.summary : '', pStep: s.pending ? s.pending.step : '', hasPStep: !!(s.pending && s.pending.step),
      secs: s.secs, pct: Math.round(f * 100), dash40: (c40 * f).toFixed(1) + ' ' + c40.toFixed(1), dash36: (c36 * f).toFixed(1) + ' ' + c36.toFixed(1),
      s1: go('what’s running in burrow?'), s2: go('prompt to burrow: add tests for the parser'), s3: go('turn dark mode on'), s4: go('merge the parser PR'), s5: go('confirm'), s6: go('stop'),
      answerNeeds: go('prompt to burrow: yes, cover both formats'),
      needsEv: () => { if (!on) return; this.clear(); this.setState({ needs: true, pending: null }); this.say('burrow needs you.'); },
      stopB: () => this.stop(), confirmB: () => { this.add('you', 'Confirm'); this.answer(true); }, denyB: () => { this.add('you', 'Deny'); this.answer(false); },
      expand: () => this.setState({ mode: 'panel' }), collapse: () => this.setState({ mode: 'mini' }),
      themeLabel: s.theme === 'light' ? 'Dark' : 'Light', toggleTheme: () => this.setState({ theme: s.theme === 'light' ? 'dark' : 'light' }),
      powerLabel: on ? 'Switch off' : 'Switch on',
      togglePower: () => { this.clear(); if (on) { this.setState({ on: false, pending: null, needs: false, phase: 'listening' }); } else { this.setState({ on: true, mode: 'mini', entries: [] }); this.after(50, () => this.say('Ambient is on.')); } },
      draft: s.draft, onDraft: (e) => this.setState({ draft: e.target.value }),
      onKey: (e) => { if (e.key === 'Enter' && s.draft.trim()) { const d = s.draft; this.setState({ draft: '' }); this.run(d, true); } },
      sendDraft: () => { if (s.draft.trim()) { const d = s.draft; this.setState({ draft: '' }); this.run(d, true); } }
    };
  }
}
