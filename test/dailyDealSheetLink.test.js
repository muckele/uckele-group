import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uckele-daily-deal-sheet-'));
const sheetUrl = 'https://docs.google.com/spreadsheets/d/example-sheet/edit?usp=sharing';
process.env.STORAGE_PROVIDER = 'sqlite';
process.env.SQLITE_PATH = path.join(tempDir, 'daily-deal-sheet.sqlite');
process.env.ADMIN_SESSION_SECRET = 'daily-deal-sheet-secret';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
process.env.DEAL_HUNTER_DAILY_DEAL_SHEET_URL = sheetUrl;

const { createApp } = await import('../server/app.js');
const { getConfig, googleSheetUrlFromEnv } = await import('../server/config.js');
const { getStorage } = await import('../server/storage/index.js');
const { signPayload } = await import('../server/utils/security.js');
let origin = '';
let server;

test.before(async () => {
  server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function cookieFor(role) {
  const now = new Date();
  const session = {
    id: randomUUID(), role, username: role, principal_id: `${role}:test`,
    created_at: now.toISOString(), expires_at: new Date(now.getTime() + 3_600_000).toISOString(),
    last_seen_at: now.toISOString(), revoked_at: null, created_ip_hash: null, user_agent: 'test', metadata: {},
  };
  await getStorage().insertAdminSession(session);
  return `ug_admin_session=${signPayload({
    sid: session.id, role, username: role, exp: Date.parse(session.expires_at),
  }, process.env.ADMIN_SESSION_SECRET)}`;
}

async function openSheet(cookie) {
  const response = await fetch(`${origin}/api/admin/deal-hunter/daily-deal-sheet`, {
    redirect: 'manual', headers: cookie ? { Cookie: cookie } : {},
  });
  return { response, body: await response.text() };
}

test('a signed-in administrator is sent to the sheet, with nothing cached or referred', async () => {
  const { response } = await openSheet(await cookieFor('admin'));
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), sheetUrl);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('visitors and read-only viewers get no trace of the sheet link', async () => {
  for (const cookie of ['', await cookieFor('viewer')]) {
    const { response, body } = await openSheet(cookie);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('location'), null);
    assert.doesNotMatch(body, /docs\.google\.com|example-sheet/);
  }
});

test('an administrator is told which setting is missing', async (t) => {
  const { dealHunter } = getConfig();
  t.after(() => { dealHunter.dailyDealSheetUrl = sheetUrl; });
  dealHunter.dailyDealSheetUrl = '';
  const { response, body } = await openSheet(await cookieFor('admin'));
  assert.equal(response.status, 503);
  assert.match(body, /DEAL_HUNTER_DAILY_DEAL_SHEET_URL/);
});

test('only an https Google Sheets link is accepted as the setting', () => {
  for (const value of [undefined, '', 'not a link', 'http://docs.google.com/spreadsheets/d/x', 'https://example.com/spreadsheets/d/x',
    'https://docs.google.com.example.com/spreadsheets/d/x', 'https://user@docs.google.com/spreadsheets/d/x',
    'https://docs.google.com/document/d/x']) {
    assert.equal(googleSheetUrlFromEnv(value), '', String(value));
  }
  assert.equal(googleSheetUrlFromEnv(` ${sheetUrl} `), sheetUrl);
  // The address bar of a second Google account, and of a company account.
  for (const value of ['https://docs.google.com/spreadsheets/u/1/d/x/edit', 'https://docs.google.com/a/example.com/spreadsheets/d/x/edit']) {
    assert.equal(googleSheetUrlFromEnv(value), value);
  }
});

test('a read-only viewer never receives the configured feed address', async (t) => {
  const { dealHunter } = getConfig();
  const originalUrls = dealHunter.sheetCsvUrls;
  const originalFetch = globalThis.fetch;
  t.after(() => { dealHunter.sheetCsvUrls = originalUrls; globalThis.fetch = originalFetch; });
  dealHunter.sheetCsvUrls = ['https://docs.google.com/spreadsheets/d/private-feed-sentinel/gviz/tq?tqx=out:csv&gid=0'];
  // The app itself is reached for real; the sheet is never contacted.
  globalThis.fetch = (url, options) => (String(url).startsWith(origin)
    ? originalFetch(url, options)
    : Promise.reject(new Error('offline')));

  const cookie = await cookieFor('viewer');
  for (const route of ['acquisition-command-center', 'operations', 'deal-hunter/review', 'deal-hunter/triage',
    'deal-hunter/cim-requests', 'deal-hunter/auto-pursue', 'deal-hunter/pursuing', 'deal-hunter/email-sending']) {
    const response = await fetch(`${origin}/api/admin/${route}`, { headers: { Cookie: cookie } });
    const body = await response.text();
    assert.ok(response.status === 200 || response.status === 503, `${route} ${response.status}`);
    if (route === 'deal-hunter/review') assert.match(body, /"id":"sheet-0"/);
    assert.doesNotMatch(body, /private-feed-sentinel/, route);
  }
});
