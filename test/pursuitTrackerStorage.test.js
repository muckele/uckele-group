// Pursued deals tracker Task 1: the owner event table and its stage-event writes on real SQLite.
// The scenarios live in test/fixtures/pursuitTrackerScenarios.js and also run on gated Postgres
// (test/pursuitTrackerStoragePostgres.test.js).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-pursuit-tracker-'));
process.env.ADMIN_SESSION_SECRET = 'pursuit-tracker-secret';
process.env.SECURE_DOCUMENTS_TOKEN_SECRET = 'pursuit-tracker-document-secret';
process.env.SQLITE_PATH = path.join(tempDir, 'default.sqlite');
process.env.SECURE_DOCUMENTS_STORAGE_DIR = path.join(tempDir, 'secure-documents');
process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH = path.join(tempDir, 'source-health.json');
process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
delete process.env.DEAL_HUNTER_AUTO_PURSUE_ACTIVE_DAILY_CAP;
process.on('exit', () => fs.rmSync(tempDir, { recursive: true, force: true }));

const { createSqliteStorage } = await import('../server/storage/sqlite.js');
const { HEALTHY_SOURCE_SNAPSHOT } = await import('./fixtures/pursueCimEndToEndFixture.js');
const { PURSUIT_TRACKER_SCENARIOS } = await import('./fixtures/pursuitTrackerScenarios.js');

fs.writeFileSync(process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH, JSON.stringify(HEALTHY_SOURCE_SNAPSHOT));

/** A fresh SQLite store, with `?`-placeholder reads and writes on its own connection. */
function createSqliteBackend(t) {
  const directory = fs.mkdtempSync(path.join(tempDir, 'world-'));
  const sqlitePath = path.join(directory, 'storage.sqlite');
  const storage = createSqliteStorage({ storage: { sqlitePath }, protection: { rateLimitRetentionMs: 0 } });
  t.after(() => storage.close());
  const database = new Database(sqlitePath);
  t.after(() => database.close());
  return {
    storage,
    all: async (sql, ...params) => database.prepare(sql).all(...params),
    run: async (sql, ...params) => { database.prepare(sql).run(...params); },
  };
}

test('the bundle spells the CIM document types of the materials policy', async () => {
  const { cimDocumentTypes } = await import('../server/services/acquisitionMaterials.js');
  const { PURSUIT_CIM_DOCUMENT_TYPES } = await import('../server/storage/pursuitTrackerStorageContract.js');
  assert.deepEqual([...PURSUIT_CIM_DOCUMENT_TYPES].sort(), [...cimDocumentTypes].sort());
});

test('bundles asked for by id read only those deals', async (t) => {
  // Every deal read is one statement's rows: a send run asks for one deal at a time, once per email.
  const read = [];
  const { prepare } = Database.prototype;
  t.mock.method(Database.prototype, 'prepare', function prepareAndCount(sql) {
    const statement = prepare.call(this, sql);
    if (!/FROM deal_hunter_opportunities o\b/.test(sql)) return statement;
    return { all: (...params) => { const rows = statement.all(...params); read.push(rows.length); return rows; } };
  });
  const { storage, run } = createSqliteBackend(t);
  const at = '2030-01-07T16:00:00.000Z';
  for (const id of ['opp-c', 'opp-a', 'opp-b']) {
    await storage.upsertDealHunterOpportunity({ opportunity_id: id, created_at: at, updated_at: at,
      canonical_name: id, canonical_recipient: null, canonical_location: null, primary_submission_id: null,
      identity_version: 'tracker-test', status: 'active', metadata: {} });
    await run(`INSERT INTO deal_hunter_owner_decision_events (id, idempotency_key, request_digest, opportunity_id,
      action, actor, expected_discovery_revision, expected_material_revision, observed_discovery_revision,
      observed_material_revision, selected_contact_reference_digest, policy_version, created_at)
      VALUES (?, ?, ?, ?, 'pursue', 'owner', 0, 0, 0, 0, NULL, 'owner-decision-v1', ?)`,
    `decision-${id}`, `key-${id}`, 'b'.repeat(64), id, at);
  }
  const ids = async (command) => (await storage.listPursuitBundles(command)).map((bundle) => bundle.opportunityId);
  assert.deepEqual(await ids({ opportunityIds: ['opp-b'] }), ['opp-b']);
  assert.deepEqual(await ids({ opportunityIds: ['opp-c', 'opp-a', 'opp-c', 'opp-none'] }), ['opp-a', 'opp-c']);
  assert.deepEqual(await ids({ opportunityIds: [] }), []);
  assert.deepEqual(await ids({}), ['opp-a', 'opp-b', 'opp-c']);
  assert.deepEqual(read, [1, 2, 0, 3]);
});

for (const [name, scenario] of PURSUIT_TRACKER_SCENARIOS) {
  test(name, (t) => scenario(t, createSqliteBackend));
}
