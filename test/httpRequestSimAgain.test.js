// Request SIM on a held campaign as the screen does it: the list row over real HTTP, then the click
// with what that row carried. The scenarios behind it are in test/fixtures/pursueCimEndToEndFixture.js.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-http-request-sim-'));
process.env.ADMIN_SESSION_SECRET = 'http-request-sim-secret';
process.env.SECURE_DOCUMENTS_TOKEN_SECRET = 'http-request-sim-document-secret';
process.env.SQLITE_PATH = path.join(tempDir, 'request-sim.sqlite');
process.env.SECURE_DOCUMENTS_STORAGE_DIR = path.join(tempDir, 'secure-documents');
process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH = path.join(tempDir, 'source-health.json');
process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
delete process.env.DEAL_HUNTER_AUTO_PURSUE_ACTIVE_DAILY_CAP;
delete process.env.PUBLIC_SITE_URL;

const { createApp } = await import('../server/app.js');
const { getStorage } = await import('../server/storage/index.js');
const { HEALTHY_SOURCE_SNAPSHOT, rescored, runningCampaign } = await import('./fixtures/pursueCimEndToEndFixture.js');

fs.writeFileSync(process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH, JSON.stringify(HEALTHY_SOURCE_SNAPSHOT));
const database = new Database(process.env.SQLITE_PATH);
test.after(() => {
  database.close();
  getStorage().close?.();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('the row of a held campaign carries what Request SIM needs, and the route takes nothing less', async (t) => {
  const { world, opportunityId } = await runningCampaign(t, () => ({ storage: getStorage(),
    all: async (sql, ...params) => database.prepare(sql).all(...params),
    run: async (sql, ...params) => { database.prepare(sql).run(...params); } }), { firstEmailSent: true });
  await rescored(world, opportunityId);
  const server = createApp().listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => { server.once('listening', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const json = { 'Content-Type': 'application/json' };
  const session = await fetch(`${origin}/api/admin/session`, { method: 'POST', headers: json,
    body: JSON.stringify({ username: 'admin', password: 'change-me-now' }) });
  const headers = { ...json, Cookie: session.headers.get('set-cookie').split(';')[0] };
  const shownRow = async () => {
    const { rows } = await (await fetch(`${origin}/api/admin/deal-hunter/triage?view=all`, { headers })).json();
    return rows.find((row) => row.opportunityId === opportunityId);
  };
  const press = async (sent) => {
    const response = await fetch(`${origin}/api/admin/deal-hunter/triage/${opportunityId}/action`, { method: 'POST',
      headers, body: JSON.stringify({ action: 'pursue', idempotencyKey: randomUUID(),
        expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, ...sent }) });
    const { code, notice } = await response.json();
    return [response.status, code ?? notice?.code];
  };

  const row = await shownRow();
  assert.deepEqual(row.campaign.hold, ['review-out-of-date']);
  assert.deepEqual(await press({}), [409, 'score_changed']);
  assert.deepEqual((await shownRow()).campaign.hold, ['review-out-of-date']);
  assert.deepEqual(await press({ scoreFingerprint: row.scoreFingerprint }), [200, 'campaign_confirmed']);
  assert.equal((await shownRow()).campaign.hold, undefined);
});
