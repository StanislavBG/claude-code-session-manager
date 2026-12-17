'use strict';
const { scrubText, isSecretKeyName } = require('../scrubSecrets.cjs');

test('key names match only on whole segments', () => {
  for (const k of ['MY_PWD', 'api_key', 'apiKey', 'AUTH_TOKEN', 'passwd', 'TOKEN', 'db.password']) expect(isSecretKeyName(k), k).toBe(true);
  for (const k of ['author', 'monkey', 'keyboard', 'passage']) expect(isSecretKeyName(k), k).toBe(false);
});

test('ordinary text comes back unchanged', () => {
  for (const s of ['author: Jane', 'monkey=banana', 'keyboard: qwerty', 'passage: one', 'docker run -p 8080:80', 'claude -p "fix bug"']) expect(scrubText(s)).toBe(s);
});

test('secret key lines and flags are still redacted', () => {
  const out = scrubText(['MY_PWD=S1', 'api_key: S2', 'apiKey=S3', 'AUTH_TOKEN=S4', 'passwd: S5', 'run --password S6', '--secret=S7'].join('\n'));
  for (const leak of ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']) expect(out, leak).not.toContain(leak);
});

test('concatenated credential names ending in PWD/PASSWD/PRIVATEKEY/SSHKEY/APIKEY are redacted', () => {
  for (const [s, leak] of [['PRIVATEKEY=abc1', 'abc1'], ['DBPWD=abc2', 'abc2'], ['SSHKEY=abc3', 'abc3'], ['dbPasswd: abc4', 'abc4'], ['MYAPIKEY=abc5', 'abc5']]) {
    expect(scrubText(s), s).not.toContain(leak);
  }
});
