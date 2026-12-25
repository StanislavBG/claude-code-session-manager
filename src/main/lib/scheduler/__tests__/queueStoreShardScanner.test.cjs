// Chunk-boundary check for createShardScanner: generated documents fed in 1-9 byte chunks.
const { createShardScanner, dedupeJobRows } = require('../queueStore.cjs');

function scan(buf, sizes) {
  const sc = createShardScanner();
  const reuse = Buffer.alloc(16);
  let at = 0;
  let k = 0;
  while (at < buf.length) {
    const n = Math.min(sizes[k++ % sizes.length], buf.length - at);
    buf.copy(reuse, 0, at, at + n);
    sc.push(reuse.subarray(0, n));
    at += n;
  }
  return sc.end();
}

function collapse(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    if (typeof r?.slug === 'string') return true;
    const t = JSON.stringify(r) ?? 'undefined';
    if (seen.has(t)) return false;
    seen.add(t);
    return true;
  });
}

function reference(buf) {
  const data = JSON.parse(buf.toString('utf8'));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('not object');
  return collapse(dedupeJobRows(Array.isArray(data.jobs) ? data.jobs : []).rows);
}

function check(buf, sizes) {
  let want;
  let wantErr = false;
  try { want = reference(buf); } catch { wantErr = true; }
  if (wantErr) {
    expect(() => scan(buf, sizes)).toThrow();
  } else {
    expect(collapse(scan(buf, sizes).rows)).toEqual(want);
  }
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const doc = (s) => Buffer.from(s, 'utf8');

describe('createShardScanner chunk boundaries', () => {
  it('named: multi-byte character cut between chunks', () => {
    const b = doc('{"jobs":[{"slug":"é€😀","cwd":"/ü"}]}');
    for (let n = 1; n <= 9; n++) check(b, [n]);
    expect(scan(b, [1]).rows[0].slug).toBe('é€😀');
  });
  it('named: escaped quote at the end of a chunk', () => {
    const b = doc('{"jobs":[{"slug":"a\\"b","x":"\\\\"},{"slug":"c"}]}');
    for (let n = 1; n <= 9; n++) check(b, [n]);
    expect(scan(b, [11, 1]).rows.map((r) => r.slug)).toEqual(['a"b', 'c']);
  });
  it('named: repeated jobs key, last wins', () => {
    const b = doc('{"jobs":[{"slug":"a"}],"jobs":[{"slug":"b"}]}');
    for (let n = 1; n <= 9; n++) check(b, [n]);
    expect(scan(b, [2]).rows.map((r) => r.slug)).toEqual(['b']);
  });
  it('named: empty jobs array', () => {
    const b = doc('{ "jobs" : [ ] }');
    for (let n = 1; n <= 9; n++) check(b, [n]);
    expect(scan(b, [1]).rows).toEqual([]);
  });
  it('named: nested array under another top-level key', () => {
    const b = doc('{"other":{"jobs":[1,2]},"list":[[1],[2]],"jobs":[{"slug":"a"}]}');
    for (let n = 1; n <= 9; n++) check(b, [n]);
    expect(scan(b, [3]).rows.map((r) => r.slug)).toEqual(['a']);
  });
  it('named: refuses whitespace JSON.parse refuses after a row', () => {
    for (const ws of ['\f', '\v', '\u00a0']) {
      const b = doc(`{"jobs":[{"slug":"a"}${ws}]}`);
      expect(() => JSON.parse(b.toString())).toThrow();
      expect(() => scan(b, [1])).toThrow();
      expect(() => scan(b, [100])).toThrow();
    }
  });

  it('named: a long run of spaces inside a value is read in linear time', () => {
    const value = `a${' '.repeat(100_000)}b`;
    const b = doc(`{"jobs":[{"slug":"a","x":"${value}"} \t\r\n]}`);
    const t0 = Date.now();
    const { rows } = scan(b, [16]);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(rows).toEqual([{ slug: 'a', x: value }]);
  });

  it('generated documents, valid and damaged, in 1-9 byte chunks', () => {
    const r = rng(20261224);
    const pick = (a) => a[Math.floor(r() * a.length)];
    const ws = () => pick(['', ' ', '\n', '\t', '\r\n', '  ']);
    const texts = ['plain', 'é', '€uro', '😀', 'q\\"x', 'a\\\\', '\\u00e9', 'a,b]c', '{[}', 'jobs'];
    const val = (d) => {
      const k = r();
      if (d > 2 || k < 0.3) return pick([1, -2.5, true, null, 'x']);
      if (k < 0.5) return pick(texts.map((t) => JSON.parse(`"${t}"`)));
      if (k < 0.75) return Array.from({ length: Math.floor(r() * 3) }, () => val(d + 1));
      return { a: val(d + 1), 'k"ey': val(d + 1) };
    };
    let count = 0;
    const t0 = Date.now();
    for (let i = 0; i < 400; i++) {
      const rows = Array.from({ length: Math.floor(r() * 6) }, () => {
        const row = r() < 0.8 ? { slug: pick(['a', 'b', 'é', 'c']), cwd: pick(['/x', '/ü', undefined]), n: val(0) } : val(0);
        return row;
      });
      if (r() < 0.3 && rows.length) rows.push(rows[0]);
      const parts = rows.map((x) => ws() + JSON.stringify(x) + ws());
      const extra = [];
      if (r() < 0.5) extra.push(`"meta"${ws()}:${ws()}${JSON.stringify(val(0))}`);
      if (r() < 0.3) extra.push(`"${pick(texts)}":${JSON.stringify(val(0))}`);
      if (r() < 0.2) extra.push(`"j\\u006fbs":[${JSON.stringify({ slug: 'z' })}]`);
      const items = [`"jobs"${ws()}:${ws()}[${parts.join(',')}]`];
      const at = Math.floor(r() * (extra.length + 1));
      items.splice(at, 0, ...extra);
      let buf = doc(ws() + `{${items.join(',')}}` + ws());
      const mode = r();
      if (mode > 0.5 && buf.length) {
        const p = Math.floor(r() * buf.length);
        const arr = [...buf];
        if (mode < 0.7) arr.splice(p, 1);
        else if (mode < 0.85) arr.splice(p, 0, arr[p]);
        else { const q = Math.floor(r() * arr.length); [arr[p], arr[q]] = [arr[q], arr[p]]; }
        buf = Buffer.from(arr);
      }
      check(buf, [1 + Math.floor(r() * 9), 1 + Math.floor(r() * 9)]);
      check(buf, [1]);
      count++;
    }
    expect(count).toBeGreaterThanOrEqual(300);
    expect(Date.now() - t0).toBeLessThan(10000);
  });
});
