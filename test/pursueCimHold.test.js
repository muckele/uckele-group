// What holds a running campaign, as its card and the Pursued deals tracker show it. The holds an
// owner or a scoring run can cause are scenarios in test/fixtures/pursueCimEndToEndFixture.js and
// also run on gated Postgres; here are the ones that need a change made straight in the database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-pursue-hold-'));
process.env.ADMIN_SESSION_SECRET = 'pursue-hold-secret';
process.env.SECURE_DOCUMENTS_TOKEN_SECRET = 'pursue-hold-document-secret';
process.env.SQLITE_PATH = path.join(tempDir, 'default.sqlite');
process.env.SECURE_DOCUMENTS_STORAGE_DIR = path.join(tempDir, 'secure-documents');
process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH = path.join(tempDir, 'source-health.json');
process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
delete process.env.DEAL_HUNTER_AUTO_PURSUE_ACTIVE_DAILY_CAP;
process.on('exit', () => fs.rmSync(tempDir, { recursive: true, force: true }));

const { createSqliteStorage } = await import('../server/storage/sqlite.js');
const { HEALTHY_SOURCE_SNAPSHOT, cardKeepsItsWord, nothingGoesOut, pacific, rescored, runningCampaign, sendAt, shownHold } =
  await import('./fixtures/pursueCimEndToEndFixture.js');
const { holdReasons } = await import('../server/services/pursueCimHold.js');
const { listPursuedDeals } = await import('../server/services/pursuedDeals.js');
const { getPursueCimReleaseReport } = await import('../server/services/pursueCimRelease.js');

fs.writeFileSync(process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH, JSON.stringify(HEALTHY_SOURCE_SNAPSHOT));

function createSqliteBackend(t) {
  const sqlitePath = path.join(fs.mkdtempSync(path.join(tempDir, 'world-')), 'storage.sqlite');
  const storage = createSqliteStorage({ storage: { sqlitePath }, protection: { rateLimitRetentionMs: 0 } });
  t.after(() => storage.close());
  const database = new Database(sqlitePath);
  t.after(() => database.close());
  return { storage, all: async (sql, ...params) => database.prepare(sql).all(...params),
    run: async (sql, ...params) => { database.prepare(sql).run(...params); } };
}

async function insertRow(world, table, values) {
  const columns = (await world.all(`PRAGMA table_info(${table})`))
    .filter((column) => column.name in values || (column.notnull && column.dflt_value === null));
  await world.run(`INSERT INTO ${table} (${columns.map(({ name }) => name)}) VALUES (${columns.map(() => '?')})`,
    ...columns.map(({ name, type }) => values[name] ?? (/INT/.test(type) ? 0 : 'x')));
}

const at = (world) => world.clock.peek().toISOString();

const CHANGES = [
  ['its score is missing', 'other', (world, id) =>
    world.run('DELETE FROM deal_hunter_opportunity_scores WHERE opportunity_id = ?', id)],
  ['an identity question is open for the listing', 'identity-unclear', (world, id) =>
    insertRow(world, 'deal_hunter_identity_exceptions', { id: 'ex-1', status: 'open',
      candidate_opportunity_ids: JSON.stringify([id]), created_at: at(world), updated_at: at(world), metadata: '{}' })],
  ['the deal has a new time zone', 'timezone-changed', async (world, id) => {
    const [latest] = await world.all(`SELECT * FROM deal_hunter_opportunity_timezone_revisions
      WHERE opportunity_id = ? ORDER BY revision DESC LIMIT 1`, id);
    await insertRow(world, 'deal_hunter_opportunity_timezone_revisions', { ...latest,
      ...('id' in latest ? { id: 'tz-2' } : {}), revision: latest.revision + 1 });
  }],
  ['an older CIM request exists for the deal', 'older-request', (world, id) =>
    insertRow(world, 'deal_hunter_cim_requests', { id: 'r1', created_at: at(world), updated_at: at(world),
      deal_key: `deal-${id}`, recipient_email: 'someone@else.test', status: 'sent', opportunity_id: id })],
  ['the address is suppressed', 'address-suppressed', (world) =>
    insertRow(world, 'email_events', { id: 'bounce-1', event_type: 'bounced', created_at: at(world),
      recipient_email: 'jordan.lee@brokerfirm.test', metadata: '{}' })],
  ['the gate refuses for a reason nothing else here reads', 'other', (world) =>
    // Every email prepared from now on fails the gate's outbox check.
    world.run(`CREATE TRIGGER outbox_tampered AFTER INSERT ON crm_email_outbox BEGIN
      UPDATE crm_email_outbox SET last_error_category = 'tampered' WHERE id = NEW.id; END`), { seenAfterARun: true }],
];

for (const firstEmailSent of [false, true]) {
  for (const [name, reason, change, { seenAfterARun = false } = {}] of CHANGES) {
    test(`a campaign shows on hold when ${name} ${firstEmailSent ? 'after' : 'before'} the first email`, async (t) => {
      const { world, opportunityId } = await runningCampaign(t, createSqliteBackend, { firstEmailSent });
      world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
      await change(world, opportunityId);
      if (!seenAfterARun) assert.deepEqual(await shownHold(world, opportunityId), [reason]);
      await nothingGoesOut(world);
      assert.deepEqual(await shownHold(world, opportunityId), [reason]);
      // Nor does the card offer to send again, with an old review on top.
      await rescored(world, opportunityId);
      assert.equal(await cardKeepsItsWord(world, opportunityId, { firstEmailSent }), false);
    });
  }
}

test('a refusal whose cause the card reads live stops showing as soon as the cause is gone', async (t) => {
  const { world, opportunityId } = await runningCampaign(t, createSqliteBackend, { firstEmailSent: true });
  // The deal changes after the follow-up was prepared, so the gate itself records the refusal.
  await world.run(`CREATE TRIGGER rescored_late AFTER INSERT ON crm_email_outbox BEGIN
    UPDATE deal_hunter_opportunity_scores SET semantic_digest = 'sd-late', score_fingerprint = 'fp-late'; END`);
  const run = await sendAt(world, pacific('2030-01-09', '08:05'));
  assert.equal(run.skipped.owner_intent_changed, 1, JSON.stringify(run));
  assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
  await world.run(`UPDATE deal_hunter_opportunity_scores SET reviewed_semantic_digest = semantic_digest,
    reviewed_fingerprint = score_fingerprint WHERE opportunity_id = ?`, opportunityId);
  assert.deepEqual(await shownHold(world, opportunityId), []);
});

for (const method of ['getCurrentDealHunterOpportunityScore', 'listDealHunterIdentityExceptions',
  'listDealHunterCimRequests', 'readCimFollowUpAuthority', 'getPursueSendControls', 'readLatestCimGateRefusal']) {
  test(`a campaign whose records can't be read (${method}) says so, never that it is fine`, async (t) => {
    const { world, opportunityId } = await runningCampaign(t, createSqliteBackend, { firstEmailSent: true });
    if (method === 'readLatestCimGateRefusal') {
      // Read only while a prepared email waits: the gate just refused it.
      await world.control('contact_rule', false);
      await world.control('contact_rule', true);
      await world.run(`CREATE TRIGGER rescored_late AFTER INSERT ON crm_email_outbox BEGIN
        UPDATE deal_hunter_opportunity_scores SET semantic_digest = 'sd-late', score_fingerprint = 'fp-late'; END`);
      await sendAt(world, pacific('2030-01-09', '08:05'));
    }
    const storage = new Proxy(world.storage, { get: (target, key) => (key === method
      ? async () => { throw new Error('storage down'); } : Reflect.get(target, key)) });
    const now = world.clock.peek();
    const report = await getPursueCimReleaseReport({ storage, opportunityId, now });
    assert.deepEqual(report.hold, ['unreadable']);
    const { rows } = await listPursuedDeals({ storage, config: world.config, role: 'admin', now });
    const { release } = rows.find((row) => row.opportunityId === opportunityId);
    // The tracker's copy for a missing status is "Status unavailable".
    assert.equal(release.status, null);
  });
}

test('an email that stays due says so, unless sending is paused', async (t) => {
  const { world, opportunityId } = await runningCampaign(t, createSqliteBackend, { firstEmailSent: true });
  const lateSince = async (day, time) => {
    world.clock.set(pacific(day, time));
    return (await getPursueCimReleaseReport({ storage: world.storage, opportunityId, now: world.clock.peek() })).lateSince;
  };
  // Follow-up 1 is due Wednesday 08:00; the sender never runs. A long weekend is not late yet.
  assert.equal(await lateSince('2030-01-09', '07:00'), '');
  assert.equal(await lateSince('2030-01-13', '07:00'), '');
  assert.equal(await lateSince('2030-01-13', '09:00'), pacific('2030-01-09', '08:00'));
  await rescored(world, opportunityId);
  assert.equal(await lateSince('2030-01-13', '10:00'), '', 'the hold already says why');
});

test('a gate reason nobody has written copy for still holds, and a passing one never does', () => {
  assert.deepEqual(holdReasons(['brand_new_gate_reason']), ['other']);
  assert.deepEqual(holdReasons(['pursue_not_current', 'brand_new_gate_reason']), ['other']);
  assert.deepEqual(holdReasons(['source-projection-deferred', 'source-health-unavailable', 'capability_inactive']), []);
  // A reason nothing here clears stands alone, whatever else is also wrong.
  assert.deepEqual(holdReasons(['review-out-of-date', 'priority-not-high', 'opportunity_not_actionable']),
    ['marked-for-removal']);
  assert.deepEqual(holdReasons(['priority-not-high', 'contact_rule_off', 'review-out-of-date']),
    ['contact-rule-off', 'review-out-of-date', 'priority-not-high']);
});
