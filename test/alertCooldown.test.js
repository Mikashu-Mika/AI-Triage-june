import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Alerts log only (no Telegram) and keep their state in a temp file
const stateFile = path.join(os.tmpdir(), `alert-state-test-${process.pid}.json`);
process.env.ALERT_STATE_FILE = stateFile;
delete process.env.TELEGRAM_ALERT_CHAT_ID;

test('an alert sent before a restart is not sent again inside its cooldown', async () => {
  fs.writeFileSync(stateFile, JSON.stringify({ cloudflare_fallback: Date.now() - 5 * 60e3, old_key: Date.now() - 72 * 3600e3 }));
  const warn = console.warn;
  const logged = [];
  console.warn = (...a) => logged.push(a.join(' '));
  try {
    const { alertTeam } = await import(`../src/alertService.js?t=${Date.now()}`);
    await alertTeam('cloudflare_fallback', 'quota', [], { cooldownMin: 60 });
    assert.equal(logged.filter(l => l.includes('[Alert] 🚨')).length, 0, 'suppressed: sent 5 minutes ago, cooldown 60');

    await alertTeam('triage_failed', 'failed', []);
    assert.equal(logged.filter(l => l.includes('[Alert] 🚨')).length, 1, 'a new key is sent');

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(saved.triage_failed > Date.now() - 60e3, 'the new send is saved');
    assert.ok(saved.cloudflare_fallback, 'the earlier send is kept');
    assert.equal(saved.old_key, undefined, 'entries older than 48 h are dropped');
  } finally {
    console.warn = warn;
    fs.rmSync(stateFile, { force: true });
  }
});
