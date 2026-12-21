import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-auto-pursue-'));
test.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
process.env.ADMIN_SESSION_SECRET = 'auto-pursue-secret';
process.env.SECURE_DOCUMENTS_TOKEN_SECRET = 'auto-pursue-document-secret';
process.env.SQLITE_PATH = path.join(tempDir, 'default.sqlite');
process.env.SECURE_DOCUMENTS_STORAGE_DIR = path.join(tempDir, 'secure-documents');
process.env.ACQUISITION_COMMAND_CENTER_SOURCE_HEALTH_PATH = path.join(tempDir, 'source-health.json');
process.env.DEAL_HUNTER_AIRTABLE_ENABLED = 'false';
process.env.DEAL_HUNTER_SHEET_CSV_URL = '';
delete process.env.DEAL_HUNTER_SHEET_CSV_URLS;
delete process.env.DEAL_HUNTER_AUTO_PURSUE_ACTIVE_DAILY_CAP;

const { createSqliteStorage } = await import('../server/storage/sqlite.js');
const { recordAcquisitionOwnerCommand } = await import('../server/services/dealHunterTriage.js');
const { setCurrentOperatorOpportunityFact } = await import('../server/services/dealHunterOpportunityFacts.js');
const { ownerBusinessDate } = await import('../server/services/dealHunterFreshInboxPolicy.js');
const {
  AUTO_PURSUE_CONFIRMATIONS, autoPursueCriteriaStale, autoPursueIdempotencyKey, getAutoPursueStatus, getAutoPursueWarmup,
  ownerBusinessDateBounds, runAutoPursue: runAutoPursueRaw, setAutoPursueMode, summarizeAutoPursueWarmup,
} = await import('../server/services/autoPursue.js');
const { setEventLoopSliceMs } = await import('../server/utils/eventLoopSlices.js');

const owner = 'owner@uckele.test';
const RawDatabase = (await import('better-sqlite3')).default;
let storageCount = 0;
const seededIds = new WeakMap();

function freshStorage() {
  storageCount += 1;
  return createSqliteStorage({ storage: { sqlitePath: path.join(tempDir, `run-${storageCount}.sqlite`) } });
}

async function seedAuto(storage, opportunityId, {
  email = `pat.${opportunityId}@brokerfirm.test`, fitScore = 93, criteriaGroup = 'auto',
  criteriaProfileVersion = 'uckele-criteria-v2', brokerEmail = true,
} = {}) {
  const at = '2026-10-30T09:00:00.000Z';
  await storage.upsertDealHunterOpportunity({
    opportunity_id: opportunityId, created_at: at, updated_at: at, canonical_name: `Deal ${opportunityId}`,
    canonical_recipient: null, canonical_location: 'Phoenix, AZ', primary_submission_id: null,
    identity_version: 'auto-pursue-test', status: 'active', metadata: {},
  });
  await storage.writeDealHunterOpportunityScore({
    opportunity_id: opportunityId, scored_at: at, deal_key: `deal-${opportunityId}`,
    name: `HVAC ${opportunityId}`, state: 'AZ', listing_url: `https://broker.example/${opportunityId}`,
    fit_score: fitScore, score_status: 'high-fit', confidence: 'high', completeness_score: 90,
    contradiction_count: 0, missing_evidence_count: 0, should_remove: false, high_fit: true, gate_count: 0,
    score_fingerprint: `fp-${opportunityId}`, semantic_digest: `sd-${opportunityId}`,
    engine_version: 'test', rules_version: 'test', profile_version: 'test', completeness_policy_version: 'test',
    dimensions: [], gates: [], applied_caps: [], missing_evidence: [], confidence_reasons: [], summary: {},
    criteria_profile_version: criteriaProfileVersion, criteria_group: criteriaGroup,
    criteria_result: { mustHaves: [], failed: [], unknown: [] },
  });
  // Reconciliation replaces the whole eligible set, so pass every seeded opportunity.
  const seeded = seededIds.get(storage) || new Set();
  seeded.add(opportunityId);
  seededIds.set(storage, seeded);
  await storage.reconcileDealHunterCurrentScoreEligibility([...seeded]);
  const fields = [['listing_url', `https://broker.example/${opportunityId}`], ['broker_name', 'Pat Broker']];
  if (brokerEmail) fields.push(['broker_email', email]);
  for (const [field, value] of fields) {
    await storage.upsertDealHunterOpportunitySourceObservation({
      id: `${opportunityId}-${field}`, opportunity_id: opportunityId, source_id: 'sheet-0',
      source_name: 'Synthetic Sheet', source_record_id: `row-${opportunityId}`, field, value,
      observed_at: at, created_at: at, updated_at: at,
    });
  }
  return opportunityId;
}

async function seedWarmup(storage, { auto = 30, autoChanged = 0, other = 0, version = 'uckele-criteria-v2' } = {}) {
  let index = 0;
  const add = async (criteriaGroup, action, unchanged) => {
    index += 1;
    await storage.insertAutoPursueDecisionEvidence({
      decision_event_id: `warmup-event-${index}`, opportunity_id: `warmup-opp-${index}`, action,
      policy_version: 'owner-decision-v1', criteria_group: criteriaGroup,
      criteria_profile_version: version, recipient_unchanged: unchanged,
      created_at: new Date(Date.UTC(2026, 9, 1, 0, 0, index)).toISOString(),
    });
  };
  for (let i = 0; i < auto; i += 1) await add('auto', 'pursue', true);
  for (let i = 0; i < autoChanged; i += 1) await add('auto', 'pursue', false);
  for (let i = 0; i < other; i += 1) await add('review', 'pass', true);
}

async function setMode(storage, mode, extra = {}) {
  const result = await setAutoPursueMode({ mode, confirmation: AUTO_PURSUE_CONFIRMATIONS[mode],
    actor: owner, reason: 'test', storage, ...extra });
  assert.equal(result.status, 200, JSON.stringify(result));
  return result;
}

async function readyStorage(mode, extra) {
  const storage = freshStorage();
  await seedWarmup(storage);
  if (mode) await setMode(storage, mode, extra);
  return storage;
}

async function autoDecisions(storage) {
  const now = new Date();
  const wide = { since: new Date(now.getTime() - 10 * 86_400_000).toISOString(),
    until: new Date(now.getTime() + 10 * 86_400_000).toISOString() };
  return storage.countOwnerDecisionsByPolicy({ policyVersion: 'auto-pursue-v1', ...wide });
}

function allDecisionEvents(opportunityId) {
  return withRawDatabase((raw) => raw.prepare(`SELECT actor, action, policy_version FROM deal_hunter_owner_decision_events
    WHERE opportunity_id = ? ORDER BY created_at, id`).all(opportunityId));
}

function withRawDatabase(callback) {
  const raw = new RawDatabase(path.join(tempDir, `run-${storageCount}.sqlite`), { readonly: true });
  try {
    return callback(raw);
  } finally {
    raw.close();
  }
}

async function scoreRow(storage, opportunityId) {
  return storage.getDealHunterOpportunityScore(opportunityId);
}

/** The fingerprints a fresh refresh would report when no fact has changed since scoring. */
async function matchingFingerprints(storage) {
  const fingerprints = {};
  for (const id of seededIds.get(storage) || []) {
    const score = await storage.getDealHunterOpportunityScore(id);
    if (score) fingerprints[id] = score.score_fingerprint;
  }
  return fingerprints;
}

/**
 * Runs the runner as the daily job does: with the fingerprints of a refresh that found nothing
 * changed. A test passes `currentFingerprints` itself (including null) to exercise that check.
 */
async function runAutoPursue(options = {}) {
  const { storage = options.storage } = options;
  const currentFingerprints = 'currentFingerprints' in options
    ? options.currentFingerprints : await matchingFingerprints(storage);
  return runAutoPursueRaw({ ...options, currentFingerprints });
}

/** Runs `action` with Date (only) mocked to start at `instant`; timers stay real. */
async function atWallClock(instant, action) {
  mock.timers.enable({ apis: ['Date'], now: instant.getTime() });
  try {
    return await action();
  } finally {
    mock.timers.reset();
  }
}

const reasonFor = (result, opportunityId) => result.skipped.find((item) => item.opportunityId === opportunityId)?.reason;

test('idempotency key is a deterministic version-8 UUID accepted by the owner command validator', () => {
  const key = autoPursueIdempotencyKey('2026-11-02', 'opp-1');
  assert.equal(key, autoPursueIdempotencyKey('2026-11-02', 'opp-1'));
  assert.notEqual(key, autoPursueIdempotencyKey('2026-11-03', 'opp-1'));
  assert.notEqual(key, autoPursueIdempotencyKey('2026-11-02', 'opp-2'));
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('owner business date bounds follow Pacific midnight across daylight saving changes', () => {
  assert.deepEqual(ownerBusinessDateBounds('2026-11-02'),
    { since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z' });
  assert.deepEqual(ownerBusinessDateBounds('2026-11-01'),
    { since: '2026-11-01T07:00:00.000Z', until: '2026-11-02T08:00:00.000Z' });
  assert.deepEqual(ownerBusinessDateBounds('2026-03-08'),
    { since: '2026-03-08T08:00:00.000Z', until: '2026-03-09T07:00:00.000Z' });
});

test('ships off: with no activation record the runner records nothing', async () => {
  const storage = freshStorage();
  await seedAuto(storage, 'opp-default-off');
  const status = await getAutoPursueStatus({ storage });
  assert.equal(status.mode, 'off');
  assert.equal(status.dailyCap, 0);
  const result = await runAutoPursue({ storage });
  assert.equal(result.mode, 'off');
  assert.equal(result.commands, 0);
  assert.deepEqual(result.wouldPursue, ['opp-default-off']);
  assert.equal(await autoDecisions(storage), 0);
});

test('off and shadow record no commands but refresh blockers', async () => {
  for (const mode of ['off', 'shadow']) {
    const storage = await readyStorage(mode);
    await seedAuto(storage, `opp-${mode}-clean`);
    await seedAuto(storage, `opp-${mode}-generic`, { email: 'info@brokerfirm.test' });
    const result = await runAutoPursue({ storage });
    assert.equal(result.ok, true);
    assert.equal(result.mode, mode);
    assert.equal(result.commands, 0);
    assert.deepEqual(result.wouldPursue, [`opp-${mode}-clean`]);
    assert.equal(reasonFor(result, `opp-${mode}-generic`), 'generic_mailbox');
    assert.equal((await scoreRow(storage, `opp-${mode}-generic`)).auto_pursue_blocker, 'generic_mailbox');
    assert.equal((await scoreRow(storage, `opp-${mode}-clean`)).auto_pursue_blocker ?? null, null);
    assert.equal(await autoDecisions(storage), 0);
  }
});

test('a cleared cause clears the blocker even though the row had left the auto-pursue area', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-clears');
  await storage.setDealHunterAutoPursueBlockers([{ opportunityId: 'opp-clears', blocker: 'suppressed',
    checkedAt: new Date().toISOString() }]);
  const inbox = await storage.listDealHunterFreshInbox({ area: 'your-review', limit: 100 });
  assert.ok(inbox.areas[0].rows.some((row) => row.opportunity_id === 'opp-clears'));
  await runAutoPursue({ storage });
  assert.equal((await scoreRow(storage, 'opp-clears')).auto_pursue_blocker ?? null, null);
});

test('the candidate read skips listings it cannot act on and lets other work run between pages', async () => {
  const storage = freshStorage();
  for (let index = 0; index < 130; index += 1) await seedAuto(storage, `review-${index}`, { criteriaGroup: 'review' });
  for (let index = 0; index < 101; index += 1) await seedAuto(storage, `old-${index}`, { criteriaProfileVersion: 'uckele-criteria-v1' });
  await seedAuto(storage, 'auto-1');
  await seedAuto(storage, 'left-auto');
  await storage.setDealHunterAutoPursueBlockers([{ opportunityId: 'left-auto', blocker: 'suppressed', checkedAt: '2026-10-30T09:00:00.000Z' }]);
  await seedAuto(storage, 'left-auto', { criteriaGroup: 'review' });

  let turns = 0;
  let running = true;
  const tick = () => { turns += 1; if (running) setImmediate(tick); };
  const turnAtPage = [];
  let rowsRead = 0;
  const counting = new Proxy(storage, { get(target, key) {
    const value = target[key];
    if (key !== 'listDealHunterFreshInbox') return typeof value === 'function' ? value.bind(target) : value;
    return async (input) => {
      turnAtPage.push(turns);
      const result = await target.listDealHunterFreshInbox(input);
      rowsRead += result.areas[0].rows.length;
      return result;
    };
  } });
  const restoreSlice = setEventLoopSliceMs(0);
  try {
    setImmediate(tick);
    const result = await runAutoPursueRaw({ storage: counting });
    assert.equal(result.mode, 'off');
    assert.deepEqual(result.wouldPursue, ['auto-1']);
    assert.equal(result.skipped.filter((item) => item.reason === 'criteria_out_of_date').length, 101);
  } finally { running = false; restoreSlice(); }
  assert.equal((await scoreRow(storage, 'left-auto')).auto_pursue_blocker, null);
  assert.equal(rowsRead, 103, 'the 130 ordinary review listings are not read');
  assert.equal(new Set(turnAtPage).size, turnAtPage.length, `pages shared an event-loop turn: ${turnAtPage}`);
  storage.close();
});

test('blockers are written only when they change', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-stable-generic', { email: 'sales@brokerfirm.test' });
  await runAutoPursue({ storage });
  const first = await scoreRow(storage, 'opp-stable-generic');
  assert.equal(first.auto_pursue_blocker, 'generic_mailbox');
  const writes = [];
  const original = storage.setDealHunterAutoPursueBlockers;
  storage.setDealHunterAutoPursueBlockers = async (entries) => { writes.push(entries); return original(entries); };
  await runAutoPursue({ storage, now: new Date(Date.now() + 1000) });
  assert.equal(writes.length, 0);
  assert.equal((await scoreRow(storage, 'opp-stable-generic')).auto_pursue_checked_at, first.auto_pursue_checked_at);
});

test('canary records at most one pursue per business date across reruns', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-canary-a');
  await seedAuto(storage, 'opp-canary-b');
  const now = new Date();
  const first = await runAutoPursue({ storage, now });
  assert.equal(first.commands, 1);
  const second = await runAutoPursue({ storage, now });
  assert.equal(second.duplicateInvocation, false);
  assert.equal(second.commands, 0);
  assert.equal(await autoDecisions(storage), 1);
  assert.ok(second.skipped.some((item) => item.reason === 'daily_cap_reached'));
  const status = await getAutoPursueStatus({ storage, now });
  assert.equal(status.mode, 'canary');
  assert.equal(status.dailyCap, 1);
  assert.equal(status.todayCommands, 1);
  assert.equal(status.latestRun.commands, 0);
});

test('status falls back to the opportunity id when a name lookup fails, but a failed decision list fails closed', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-name-fallback');
  const now = new Date();
  assert.equal((await runAutoPursue({ storage, now })).commands, 1);
  const original = storage.getDealHunterOpportunity;
  storage.getDealHunterOpportunity = async () => { throw new Error('opportunity read failed'); };
  const status = await getAutoPursueStatus({ storage, now });
  assert.deepEqual(status.todayPursued, [{ opportunityId: 'opp-name-fallback', name: 'opp-name-fallback' }]);
  assert.equal(status.todayCommands, 1);
  storage.getDealHunterOpportunity = original;
  assert.deepEqual((await getAutoPursueStatus({ storage, now })).todayPursued,
    [{ opportunityId: 'opp-name-fallback', name: 'Deal opp-name-fallback' }]);
  storage.listOwnerDecisionsByPolicy = async () => { throw new Error('decision list failed'); };
  await assert.rejects(getAutoPursueStatus({ storage, now }), /decision list failed/);
});

test('automatic Pursue uses the automation actor, the policy version, and the single recipient', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-actor');
  const result = await runAutoPursue({ storage });
  assert.equal(result.commands, 1);
  const projection = await storage.readPursueCimProjection({ opportunityId: 'opp-actor' });
  assert.equal(projection.decision.actor, 'automation-auto-pursue');
  assert.equal(projection.decision.policy_version, 'auto-pursue-v1');
  assert.equal(projection.decision.action, 'pursue');
  assert.equal(projection.decision.idempotency_key,
    autoPursueIdempotencyKey(ownerBusinessDate(new Date()), 'opp-actor'));
  assert.match(projection.decision.selected_contact_reference_digest, /^[0-9a-f]{64}$/);
  assert.equal((await storage.listAutoPursueDecisionEvidence({ policyVersion: 'auto-pursue-v1' })).length, 1);
});

test('active respects the configured cap and the next business date resets it', async () => {
  const storage = await readyStorage('active', { dailyCap: 3 });
  for (const id of ['opp-active-1', 'opp-active-2', 'opp-active-3', 'opp-active-4', 'opp-active-5']) {
    await seedAuto(storage, id);
  }
  const today = new Date();
  const first = await runAutoPursue({ storage, now: today });
  assert.equal(first.commands, 3);
  assert.equal(first.skipped.filter((item) => item.reason === 'daily_cap_reached').length, 2);
  assert.equal(await autoDecisions(storage), 3);
  // Decisions are stamped with the wall clock, so move the wall clock to tomorrow too.
  const tomorrow = new Date(today.getTime() + 86_400_000);
  const second = await atWallClock(tomorrow, () => runAutoPursue({ storage, now: tomorrow }));
  assert.equal(second.commands, 2);
  assert.equal(await autoDecisions(storage), 5);
});

test('active daily cap is clamped to 1-10 and canary is forced to 1', async () => {
  const storage = await readyStorage();
  assert.equal((await setMode(storage, 'active', { dailyCap: 50 })).activation.dailyCap, 10);
  // An explicit value below 1 resolves toward not acting (1); only an omitted cap uses the default 3.
  assert.equal((await setMode(storage, 'active', { dailyCap: 0 })).activation.dailyCap, 1);
  assert.equal((await setMode(storage, 'active', { dailyCap: -4 })).activation.dailyCap, 1);
  assert.equal((await setMode(storage, 'active')).activation.dailyCap, 3);
  assert.equal((await setMode(storage, 'active', { dailyCap: null })).activation.dailyCap, 3);
  assert.equal((await setAutoPursueMode({ mode: 'active', dailyCap: 'many', confirmation: 'ACTIVATE AUTO PURSUE ACTIVE',
    actor: owner, storage })).status, 400);
  assert.equal((await setMode(storage, 'active', { dailyCap: 7 })).activation.dailyCap, 7);
  assert.equal((await setMode(storage, 'canary', { dailyCap: 9 })).activation.dailyCap, 1);
  assert.equal((await setMode(storage, 'shadow', { dailyCap: 9 })).activation.dailyCap, 0);
  const current = await storage.getCurrentAutoPursueActivation();
  assert.equal(current.mode, 'shadow');
});

test('mode changes supersede the current activation atomically', async () => {
  const storage = await readyStorage('shadow');
  await setMode(storage, 'off');
  const current = await storage.getCurrentAutoPursueActivation();
  assert.equal(current.mode, 'off');
  assert.equal(current.status, 'current');
  assert.equal(current.confirmation, 'SET AUTO PURSUE OFF');
});

test('crash after the first command does not duplicate it', async () => {
  const storage = await readyStorage('active', { dailyCap: 1 });
  await seedAuto(storage, 'opp-crash');
  const now = new Date();
  assert.equal((await runAutoPursue({ storage, now })).commands, 1);
  // Simulate a crash that lost the run row after the command committed.
  const Database = (await import('better-sqlite3')).default;
  const raw = new Database(path.join(tempDir, `run-${storageCount}.sqlite`));
  raw.prepare('DELETE FROM deal_hunter_auto_pursue_runs').run();
  raw.close();
  await setMode(storage, 'active', { dailyCap: 2 });
  const rerun = await runAutoPursue({ storage, now });
  assert.equal(rerun.commands, 0);
  // The committed Pursue decided the deal, so it left the criteria areas and the rerun never sees it.
  assert.equal(reasonFor(rerun, 'opp-crash'), undefined);
  assert.equal(await autoDecisions(storage), 1);
  // A replay of the same deterministic command also creates nothing new.
  const replay = await recordAcquisitionOwnerCommand({ opportunityId: 'opp-crash', action: 'pursue',
    idempotencyKey: autoPursueIdempotencyKey(ownerBusinessDate(now), 'opp-crash'),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0,
    recipientContactRef: (await (await import('../server/services/dealHunterBrokerMaterials.js'))
      .loadBrokerMaterialsAuthority({ opportunityId: 'opp-crash', storage })).recipientOptions[0].recipientContactRef,
    actor: 'automation-auto-pursue', decisionPolicyVersion: 'auto-pursue-v1',
    autoPursueGuard: { ...ownerBusinessDateBounds(ownerBusinessDate(now)), dailyCap: 2 }, storage });
  assert.ok([200, 409].includes(replay.status), JSON.stringify(replay));
  assert.equal(await autoDecisions(storage), 1);
});

test('a run left claimed by a crash is reported as a duplicate invocation and records nothing', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-claimed');
  const now = new Date();
  const businessDate = ownerBusinessDate(now);
  await storage.claimAutoPursueRun({ id: randomUUID(), run_key: `auto-pursue:${businessDate}:canary:0`,
    business_date: businessDate, mode: 'canary', created_at: now.toISOString() });
  const result = await runAutoPursue({ storage, now });
  assert.equal(result.duplicateInvocation, true);
  assert.equal(result.reason, 'run_in_progress');
  assert.equal(result.commands, 0);
  assert.equal(await autoDecisions(storage), 0);
});

test('each blocker skips the row', async () => {
  const storage = await readyStorage('active', { dailyCap: 10 });
  await seedAuto(storage, 'opp-b-identity');
  await storage.upsertDealHunterIdentityException({ id: 'exception-1', created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), status: 'open', candidate_opportunity_ids: ['opp-b-identity'],
    reason: 'ambiguous', evidence_version: 'test' });
  await seedAuto(storage, 'opp-b-zero', { brokerEmail: false });
  await seedAuto(storage, 'opp-b-two');
  await setCurrentOperatorOpportunityFact({ opportunityId: 'opp-b-two', field: 'broker_email',
    value: 'other.broker@brokerfirm.test', actor: owner, verified: true, idempotencyKey: randomUUID(),
    expectedRevision: { campaignAuthorityRevision: Number((await storage.getCurrentDealHunterOpportunity('opp-b-two'))
      .campaign_authority_revision), primarySubmissionId: null, submissionFactSnapshot: null },
    storage });
  await seedAuto(storage, 'opp-b-generic', { email: 'deals@brokerfirm.test' });
  await seedAuto(storage, 'opp-b-prior', { email: 'shared.broker@brokerfirm.test' });
  await storage.upsertDealHunterCimRequest({ id: 'prior-request', deal_key: 'deal-elsewhere',
    recipient_email: 'shared.broker@brokerfirm.test', status: 'sent', created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(), metadata: {} });
  await seedAuto(storage, 'opp-b-suppressed', { email: 'gone.broker@brokerfirm.test' });
  await storage.upsertEmailSuppression({ id: randomUUID(), normalized_email: 'gone.broker@brokerfirm.test',
    reason: 'unsubscribe', source: 'test', created_at: new Date().toISOString(), created_by: 'test', metadata: {} });
  await seedAuto(storage, 'opp-b-watch');
  assert.equal((await recordAcquisitionOwnerCommand({ opportunityId: 'opp-b-watch', action: 'watch',
    idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner,
    storage })).status, 200);
  await seedAuto(storage, 'opp-b-stale', { criteriaProfileVersion: 'uckele-criteria-v0' });
  await seedAuto(storage, 'opp-b-clean');

  const result = await runAutoPursue({ storage });
  const expected = {
    'opp-b-identity': 'identity_unresolved',
    'opp-b-zero': 'recipient_not_single',
    'opp-b-two': 'recipient_not_single',
    'opp-b-generic': 'generic_mailbox',
    'opp-b-prior': 'prior_outreach',
    'opp-b-suppressed': 'suppressed',
  };
  for (const [id, reason] of Object.entries(expected)) {
    assert.equal(reasonFor(result, id), reason, id);
    assert.equal((await scoreRow(storage, id)).auto_pursue_blocker, reason, id);
    const projection = await storage.readPursueCimProjection({ opportunityId: id });
    assert.notEqual(projection.decision?.actor, 'automation-auto-pursue', id);
  }
  // A Watched deal is decided and sits in no criteria area, so the runner never evaluates it.
  assert.equal(reasonFor(result, 'opp-b-watch'), undefined);
  assert.equal((await scoreRow(storage, 'opp-b-watch')).auto_pursue_blocker ?? null, null);
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-b-watch' })).decision.action, 'watch');
  // A row scored under an older criteria profile is blocked, never Pursued.
  assert.equal(reasonFor(result, 'opp-b-stale'), 'criteria_out_of_date');
  assert.equal((await scoreRow(storage, 'opp-b-stale')).auto_pursue_blocker, 'criteria_out_of_date');
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-b-stale' })).decision, null);
  assert.equal(result.commands, 1);
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-b-clean' })).decision.actor,
    'automation-auto-pursue');
});

test('a criteria group is stale when facts changed after scoring or current facts break a must-have', () => {
  const scoredAt = '2026-10-30T09:00:00.000Z';
  const base = { scored_at: scoredAt, material_revision: 0, last_material_change_at: null,
    name: 'HVAC Services', state: 'AZ', fit_score: 93, gates: [] };
  assert.equal(autoPursueCriteriaStale(base), false, 'no change since scoring');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 2,
    last_material_change_at: '2026-10-29T09:00:00.000Z' }), false, 'change before scoring');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 2,
    last_material_change_at: scoredAt }), false, 'change at the scoring instant');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 3,
    last_material_change_at: '2026-10-31T09:00:00.000Z' }), true, 'change after scoring');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 3,
    last_material_change_at: '2026-10-31T09:00:00+00:00', scored_at: '2026-10-30T09:00:00+00:00' }), true,
  'Postgres timestamp text');
  // Fail closed when one timestamp indicates change and the other is missing or unparseable.
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 1,
    last_material_change_at: '2026-10-29T09:00:00.000Z', scored_at: null }), true, 'missing scored_at');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 1,
    last_material_change_at: '2026-10-29T09:00:00.000Z', scored_at: 'yesterday' }), true, 'bad scored_at');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 1,
    last_material_change_at: 'not-a-time' }), true, 'bad change time');
  assert.equal(autoPursueCriteriaStale({ ...base, material_revision: 1 }), true, 'revision without time');
  assert.equal(autoPursueCriteriaStale({ ...base, scored_at: null }), false, 'no change, no scored_at');
  // Current facts that now fail a must-have make the stored auto group stale.
  assert.equal(autoPursueCriteriaStale({ ...base, annual_profit: '400000' }), false, 'profit still in range');
  assert.equal(autoPursueCriteriaStale({ ...base, annual_profit: '1300000' }), true, 'profit out of range');
  assert.equal(autoPursueCriteriaStale({ ...base, asking_price: '2000001' }), true, 'price above the maximum');
  assert.equal(autoPursueCriteriaStale({ ...base, annual_revenue: '900000' }), true, 'revenue out of range');
  assert.equal(autoPursueCriteriaStale({ ...base, annual_profit: '400000', asking_price: '2400000' }), true,
    'multiple out of range');
  assert.equal(autoPursueCriteriaStale({ ...base, name: 'Corner Bakery', industry: 'Bakery' }), true,
    'industry no longer a target');
  assert.equal(autoPursueCriteriaStale({ ...base, state: '', location: 'Austin, TX' }), true,
    'a state the owner decides on is never automatic');
  assert.equal(autoPursueCriteriaStale({ ...base, state: 'AZ', location: 'Austin, TX' }), true,
    'a current location outranks the older state');
  assert.equal(autoPursueCriteriaStale({ ...base, state: '', location: 'Nevada, MO' }), true, 'Nevada, Missouri');
  assert.equal(autoPursueCriteriaStale({ ...base, state: 'NY', location: 'Hudson Falls, Washington, NY, USA' }), false,
    'Washington County, New York');
  assert.equal(autoPursueCriteriaStale({ ...base, state: '', location: 'Toronto, ON' }), true,
    'location no longer a target');
  assert.equal(autoPursueCriteriaStale({ ...base, state: 'CA', location: 'Toronto, ON' }), true,
    'a foreign location outranks the older state');
  assert.equal(autoPursueCriteriaStale({ ...base, state: 'CA', location: 'Tijuana, Baja California, Mexico' }), true,
    'Baja California is not California');
  assert.equal(autoPursueCriteriaStale({ ...base, annual_profit: '  ' }), false, 'blank profit is unknown');
  // Without a current source observation the score's own name and state never block.
  assert.equal(autoPursueCriteriaStale({ ...base, name: 'Criteria auto' }), false, 'no industry observation');
  assert.equal(autoPursueCriteriaStale({ ...base, state: 'TX' }), false, 'no location observation');
  assert.equal(autoPursueCriteriaStale({ ...base, name: 'Corner Bakery', industry: 'Commercial HVAC' }), false,
    'industry observation still a target');
  assert.equal(autoPursueCriteriaStale({ ...base, location: 'Greater Phoenix' }), false,
    'location observation with a target state');
  assert.equal(autoPursueCriteriaStale({ ...base, gates: [{ ruleId: 'franchise' }] }), true, 'a gate now applies');
});

test('a limit the owner must settle, or one source outside a limit, makes a stored auto group stale', () => {
  const base = { name: 'HVAC Services', state: 'AZ', fit_score: 93, gates: [], annual_profit: '500000', asking_price: '1600000' };
  const passing = { mustHaves: [{ id: 'price', outcome: 'pass' }], failed: [], unknown: [] };
  const question = { ...passing, mustHaves: [{ id: 'price', outcome: 'pass', ownerDecides: true, note: 'Asking price lists two amounts' }] };
  assert.equal(autoPursueCriteriaStale({ ...base, criteria_result: passing }), false);
  assert.equal(autoPursueCriteriaStale({ ...base, criteria_result: question }), true);
  assert.equal(autoPursueCriteriaStale({ ...base, criteria_result: JSON.stringify(question) }), true, 'SQLite text');
  const observed = (...values) => ({ ...base, limit_observations: values.map(([field, value]) => ({ field, value })) });
  assert.equal(autoPursueCriteriaStale(observed(['asking_price', '1600000'], ['asking_price', '1700000'])), false);
  assert.equal(autoPursueCriteriaStale(observed(['asking_price', '1600000'], ['asking_price', '2000001'])), true);
  assert.equal(autoPursueCriteriaStale(observed(['annual_revenue', '2100000'], ['annual_revenue', '900000'])), true);
  assert.equal(autoPursueCriteriaStale(observed(['annual_profit', '500000'], ['annual_profit', '390000'])), true, '1.6M over 390K is 4.1x');
  assert.equal(autoPursueCriteriaStale({ ...observed(), limit_observations: JSON.stringify([{ field: 'profit_multiple', value: '4.5' }]) }), true);
});

test('the runner sees every source\'s current numbers, not only the latest', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-two-prices');
  for (const [sourceId, value, at] of [['sheet-0', '1600000', '2026-10-30T09:00:00.000Z'], ['sheet-1', '2500000', '2026-10-29T09:00:00.000Z']]) {
    await storage.upsertDealHunterOpportunitySourceObservation({ id: `two-prices-${sourceId}`, opportunity_id: 'opp-two-prices',
      source_id: sourceId, source_name: sourceId, source_record_id: `row-${sourceId}`, field: 'asking_price', value,
      observed_at: at, created_at: at, updated_at: at });
  }
  const result = await runAutoPursue({ storage });
  assert.equal(reasonFor(result, 'opp-two-prices'), 'criteria_stale');
  assert.equal(result.commands, 0);
  storage.close();
});

test('the runner blocks a stale criteria group as criteria_stale and still pursues a fresh one', async () => {
  const storage = await readyStorage('active', { dailyCap: 10 });
  await seedAuto(storage, 'opp-stale-facts');
  await seedAuto(storage, 'opp-stale-profit');
  await seedAuto(storage, 'opp-fresh-facts');
  const raw = new RawDatabase(path.join(tempDir, `run-${storageCount}.sqlite`));
  try {
    // seedAuto scores at 2026-10-30T09:00Z.
    const material = raw.prepare(`UPDATE deal_hunter_opportunities SET material_revision = 1,
      last_material_change_at = ? WHERE opportunity_id = ?`);
    material.run('2026-10-31T09:00:00.000Z', 'opp-stale-facts');
    material.run('2026-10-29T09:00:00.000Z', 'opp-fresh-facts');
  } finally {
    raw.close();
  }
  await storage.upsertDealHunterOpportunitySourceObservation({
    id: 'opp-stale-profit-annual_profit', opportunity_id: 'opp-stale-profit', source_id: 'sheet-0',
    source_name: 'Synthetic Sheet', source_record_id: 'row-opp-stale-profit', field: 'annual_profit',
    value: '1300000', observed_at: '2026-10-31T09:00:00.000Z', created_at: '2026-10-31T09:00:00.000Z',
    updated_at: '2026-10-31T09:00:00.000Z',
  });
  const result = await runAutoPursue({ storage });
  for (const id of ['opp-stale-facts', 'opp-stale-profit']) {
    assert.equal(reasonFor(result, id), 'criteria_stale', id);
    assert.equal((await scoreRow(storage, id)).auto_pursue_blocker, 'criteria_stale', id);
    assert.equal((await storage.readPursueCimProjection({ opportunityId: id })).decision, null, id);
  }
  assert.equal(result.commands, 1);
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-fresh-facts' })).decision.actor,
    'automation-auto-pursue');
});

test('a deal blocked earlier in the business date is not retried that day', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-later', { email: 'later.broker@brokerfirm.test' });
  await storage.upsertEmailSuppression({ id: randomUUID(), normalized_email: 'later.broker@brokerfirm.test',
    reason: 'bounce', source: 'test', created_at: new Date().toISOString(), created_by: 'test', metadata: {} });
  const now = new Date();
  assert.equal(reasonFor(await runAutoPursue({ storage, now }), 'opp-later'), 'suppressed');
  await storage.liftEmailSuppression('later.broker@brokerfirm.test', { liftedAt: now.toISOString(),
    liftedBy: owner, liftReason: 'test' });
  await setMode(storage, 'canary');
  const later = await runAutoPursue({ storage, now });
  assert.equal(reasonFor(later, 'opp-later'), 'blocked_earlier_today');
  assert.equal(later.commands, 0);
  assert.equal((await scoreRow(storage, 'opp-later')).auto_pursue_blocker ?? null, null);
  const next = new Date(now.getTime() + 86_400_000);
  const tomorrow = await atWallClock(next, () => runAutoPursue({ storage, now: next }));
  assert.equal(tomorrow.commands, 1);
});

test('owner Pursue during the run is reported as owner_decision_exists', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race');
  // The owner clicks Request SIM after the runner evaluated the deal but before it records.
  const original = storage.readPursueCimProjection;
  let ownerResult;
  let reads = 0;
  storage.readPursueCimProjection = async (command) => {
    const projection = await original.call(storage, command);
    reads += 1;
    if (reads === 1) {
      ownerResult = await recordAcquisitionOwnerCommand({ opportunityId: 'opp-race', action: 'pursue',
        idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0, expectedMaterialRevision: 0,
        actor: owner, storage });
    }
    return projection;
  };
  let result;
  try {
    result = await runAutoPursue({ storage });
  } finally {
    storage.readPursueCimProjection = original;
  }
  assert.equal(ownerResult.ok, true);
  assert.equal(result.ok, true);
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-race'), 'owner_decision_exists');
  assert.equal(await autoDecisions(storage), 0);
  const projection = await storage.readPursueCimProjection({ opportunityId: 'opp-race' });
  assert.equal(projection.decision.actor, owner);
});

test('owner Pursue after the runner leaves exactly one decision and neither path errors', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race-late');
  assert.equal((await runAutoPursue({ storage })).commands, 1);
  const ownerResult = await recordAcquisitionOwnerCommand({ opportunityId: 'opp-race-late', action: 'pursue',
    idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner, storage });
  assert.equal(ownerResult.ok, true);
  const projection = await storage.readPursueCimProjection({ opportunityId: 'opp-race-late' });
  assert.equal(projection.decision.actor, 'automation-auto-pursue');
});

test('an owner Pass that wins the race is reported as owner_decision_exists, not an error', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race-pass');
  const original = storage.readPursueCimProjection;
  let reads = 0;
  storage.readPursueCimProjection = async (command) => {
    const projection = await original.call(storage, command);
    reads += 1;
    if (reads === 1) {
      assert.equal((await recordAcquisitionOwnerCommand({ opportunityId: 'opp-race-pass', action: 'pass',
        reason: 'not-a-fit', idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0,
        expectedMaterialRevision: 0, actor: owner, storage })).status, 200);
    }
    return projection;
  };
  let result;
  try {
    result = await runAutoPursue({ storage });
  } finally {
    storage.readPursueCimProjection = original;
  }
  assert.equal(result.ok, true);
  assert.equal(reasonFor(result, 'opp-race-pass'), 'owner_decision_exists');
  assert.equal(await autoDecisions(storage), 0);
});

async function runWithOwnerActionAtRead(storage, readNumber, ownerAction) {
  const original = storage.readPursueCimProjection;
  let reads = 0;
  let ownerResult;
  storage.readPursueCimProjection = async (command) => {
    const projection = await original.call(storage, command);
    reads += 1;
    if (reads === readNumber) ownerResult = await ownerAction();
    return projection;
  };
  try {
    return { result: await runAutoPursue({ storage }), ownerResult: () => ownerResult };
  } finally {
    storage.readPursueCimProjection = original;
  }
}

function seedVerifiedTimezone(storage, opportunityId) {
  return storage.appendOpportunityTimezoneRevision({ opportunityId,
    expectedPriorRevision: 0, idempotencyKey: `${opportunityId}-timezone`, state: 'verified',
    ianaTimezone: 'America/Phoenix', evidenceType: 'operator-verified', evidenceId: `${opportunityId}-evidence`,
    evidenceDigest: 'a'.repeat(64), resolverVersion: 'explicit-v1', datasetDigest: 'b'.repeat(64),
    actor: owner, now: new Date().toISOString() });
}

test('owner Pursue landing between the final re-check and the command leaves exactly one decision', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race-window');
  // A verified timezone lets the owner's enrollment settle as waiting-on-eligibility.
  await seedVerifiedTimezone(storage, 'opp-race-window');
  // Read 1 is the blocker evaluation; read 2 is the re-check just before recording.
  const { result, ownerResult } = await runWithOwnerActionAtRead(storage, 2, () => recordAcquisitionOwnerCommand({
    opportunityId: 'opp-race-window', action: 'pursue', idempotencyKey: randomUUID(),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner, storage }));
  assert.equal(ownerResult().ok, true);
  assert.equal(result.ok, true);
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-race-window'), 'owner_decision_exists');
  assert.equal(await autoDecisions(storage), 0);
  assert.deepEqual(allDecisionEvents('opp-race-window'),
    [{ actor: owner, action: 'pursue', policy_version: 'owner-decision-v1' }]);
  const live = withRawDatabase((raw) => raw.prepare(`SELECT COUNT(*) AS count FROM deal_hunter_pursuit_enrollments
    WHERE opportunity_id = ? AND state <> 'superseded'`).get('opp-race-window').count);
  assert.equal(live, 1);
});

test('owner Watch landing between the final re-check and the command is never overridden', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race-window-watch');
  const { result, ownerResult } = await runWithOwnerActionAtRead(storage, 2, () => recordAcquisitionOwnerCommand({
    opportunityId: 'opp-race-window-watch', action: 'watch', idempotencyKey: randomUUID(),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner, storage }));
  assert.equal(ownerResult().status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-race-window-watch'), 'owner_decision_exists');
  assert.equal(await autoDecisions(storage), 0);
  assert.deepEqual(allDecisionEvents('opp-race-window-watch'),
    [{ actor: owner, action: 'watch', policy_version: 'owner-decision-v1' }]);
});

test('a run that crosses Pacific midnight stops before recording on the new business date', async () => {
  const storage = await readyStorage('active', { dailyCap: 5 });
  for (const id of ['opp-midnight-1', 'opp-midnight-2', 'opp-midnight-3']) await seedAuto(storage, id);
  const now = new Date();
  let ticks = 0;
  // The first pre-command check is still today; every later check is after midnight.
  const clock = () => { ticks += 1; return ticks === 1 ? now : new Date(now.getTime() + 86_400_000); };
  const result = await runAutoPursue({ storage, now, clock });
  assert.equal(result.ok, true);
  assert.equal(result.commands, 1);
  assert.equal(result.reason, 'business_date_changed');
  assert.equal(result.skipped.filter((item) => item.reason === 'business_date_changed').length, 2);
  assert.equal(await autoDecisions(storage), 1);
  const [run] = await storage.listAutoPursueRuns({ businessDate: ownerBusinessDate(now) });
  assert.equal(run.status, 'completed');
  assert.equal(run.commands, 1);
  assert.ok(run.completed_at);
});

test('the locked automatic Pursue writer refuses an existing decision, a full cap, and another business date', async () => {
  const storage = await readyStorage();
  const { loadBrokerMaterialsAuthority } = await import('../server/services/dealHunterBrokerMaterials.js');
  const now = new Date();
  const businessDate = ownerBusinessDate(now);
  const guard = { ...ownerBusinessDateBounds(businessDate), dailyCap: 1 };
  const command = async (opportunityId, extra = {}) => recordAcquisitionOwnerCommand({ opportunityId,
    action: 'pursue', idempotencyKey: autoPursueIdempotencyKey(businessDate, opportunityId),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0,
    recipientContactRef: (await loadBrokerMaterialsAuthority({ opportunityId, storage })).recipientOptions[0]
      .recipientContactRef,
    actor: 'automation-auto-pursue', decisionPolicyVersion: 'auto-pursue-v1', autoPursueGuard: guard, storage,
    ...extra });
  for (const id of ['opp-lock-watch', 'opp-lock-1', 'opp-lock-2', 'opp-lock-date']) await seedAuto(storage, id);
  // A guard is mandatory for the automatic policy.
  assert.equal((await command('opp-lock-1', { autoPursueGuard: undefined })).status, 400);
  assert.equal((await recordAcquisitionOwnerCommand({ opportunityId: 'opp-lock-watch', action: 'watch',
    idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner,
    storage })).status, 200);
  const overWatch = await command('opp-lock-watch');
  assert.equal(overWatch.status, 409);
  assert.equal(overWatch.code, 'auto_pursue_owner_decision_exists');
  assert.equal((await command('opp-lock-1')).status, 200);
  const overCap = await command('opp-lock-2');
  assert.equal(overCap.status, 409);
  assert.equal(overCap.code, 'auto_pursue_daily_cap_reached');
  const yesterday = { ...ownerBusinessDateBounds(ownerBusinessDate(new Date(now.getTime() - 86_400_000))),
    dailyCap: 10 };
  const otherDate = await command('opp-lock-date', { autoPursueGuard: yesterday });
  assert.equal(otherDate.status, 409);
  assert.equal(otherDate.code, 'auto_pursue_business_date_changed');
  assert.equal(await autoDecisions(storage), 1);
  assert.deepEqual(allDecisionEvents('opp-lock-watch'),
    [{ actor: owner, action: 'watch', policy_version: 'owner-decision-v1' }]);
});

test('owner Pass landing between the final re-check and the command maps the 409 to owner_decision_exists', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-race-window-pass');
  const { result, ownerResult } = await runWithOwnerActionAtRead(storage, 2, () => recordAcquisitionOwnerCommand({
    opportunityId: 'opp-race-window-pass', action: 'pass', reason: 'not-a-fit', idempotencyKey: randomUUID(),
    expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, actor: owner, storage }));
  assert.equal(ownerResult().status, 200);
  assert.equal(result.ok, true);
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-race-window-pass'), 'owner_decision_exists');
  assert.equal(await autoDecisions(storage), 0);
});

test('canary is refused until warm-up is ready', async () => {
  const storage = freshStorage();
  const rest = { actor: owner, reason: 'test', storage };
  const canary = await setAutoPursueMode({ mode: 'canary', confirmation: 'ACTIVATE AUTO PURSUE CANARY', ...rest });
  assert.equal(canary.status, 409);
  assert.equal(canary.ok, false);
  const active = await setAutoPursueMode({ mode: 'active', confirmation: 'ACTIVATE AUTO PURSUE ACTIVE', ...rest });
  assert.equal(active.status, 409);
  assert.equal((await setAutoPursueMode({ mode: 'shadow', confirmation: 'ACTIVATE AUTO PURSUE SHADOW', ...rest })).status, 200);
  assert.equal((await storage.getCurrentAutoPursueActivation()).mode, 'shadow');
});

test('the runner records nothing in canary when warm-up has since fallen below the gate', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-warmup-fell');
  await seedWarmup(storage, { auto: 0, autoChanged: 0 });
  for (let index = 0; index < 5; index += 1) {
    await storage.insertAutoPursueDecisionEvidence({ decision_event_id: `fell-${index}`,
      opportunity_id: `fell-opp-${index}`, action: 'pursue', policy_version: 'owner-decision-v1',
      criteria_group: 'auto', criteria_profile_version: 'uckele-criteria-v2', recipient_unchanged: false,
      created_at: new Date(Date.UTC(2026, 9, 2, 0, 0, index)).toISOString() });
  }
  const result = await runAutoPursue({ storage });
  assert.equal(result.commands, 0);
  assert.equal(result.reason, 'warmup_not_ready');
  assert.equal(reasonFor(result, 'opp-warmup-fell'), 'warmup_not_ready');
});

test('warm-up thresholds', async () => {
  const rows = [];
  const add = (opportunityId, criteriaGroup, action, unchanged, createdAt = '2026-10-01T00:00:00.000Z') => {
    rows.push({ decision_event_id: `e-${rows.length}`, opportunity_id: opportunityId, action,
      criteria_profile_version: 'uckele-criteria-v2',
      criteria_group: criteriaGroup, recipient_unchanged: unchanged ? 1 : 0, created_at: createdAt });
  };
  for (let i = 0; i < 14; i += 1) add(`r-${i}`, 'review', 'pass', true);
  for (let i = 0; i < 10; i += 1) add(`a-${i}`, 'auto', 'pursue', true);
  assert.deepEqual(summarizeAutoPursueWarmup(rows),
    { totalDecisions: 24, autoDecisions: 10, autoUnchangedRate: 1, ready: false });
  // 25 with 9 auto -> not ready
  const nineAuto = rows.filter((row) => row.opportunity_id !== 'a-9');
  nineAuto.push({ ...rows[0], decision_event_id: 'x', opportunity_id: 'r-extra-1' });
  nineAuto.push({ ...rows[0], decision_event_id: 'y', opportunity_id: 'r-extra-2' });
  assert.equal(summarizeAutoPursueWarmup(nineAuto).totalDecisions, 25);
  assert.equal(summarizeAutoPursueWarmup(nineAuto).autoDecisions, 9);
  assert.equal(summarizeAutoPursueWarmup(nineAuto).ready, false);
  // 25 with 10 auto and 1 recipient change (90%) -> not ready
  const changed = [...rows, { ...rows[0], decision_event_id: 'z', opportunity_id: 'r-extra-3' }];
  changed.find((row) => row.opportunity_id === 'a-0').recipient_unchanged = 0;
  assert.deepEqual(summarizeAutoPursueWarmup(changed),
    { totalDecisions: 25, autoDecisions: 10, autoUnchangedRate: 0.9, ready: false });
  // 20/20 unchanged with 25 total -> ready
  const ready = [];
  for (let i = 0; i < 5; i += 1) ready.push({ ...rows[0], decision_event_id: `p-${i}`, opportunity_id: `p-${i}` });
  for (let i = 0; i < 20; i += 1) {
    ready.push({ decision_event_id: `q-${i}`, opportunity_id: `q-${i}`, action: 'pursue', criteria_group: 'auto',
      criteria_profile_version: 'uckele-criteria-v2', recipient_unchanged: 1, created_at: '2026-10-01T00:00:00.000Z' });
  }
  assert.deepEqual(summarizeAutoPursueWarmup(ready),
    { totalDecisions: 25, autoDecisions: 20, autoUnchangedRate: 1, ready: true });
  // An auto Pass counts against the rate.
  const withPass = [...ready, { decision_event_id: 'pass-auto', opportunity_id: 'pass-auto', action: 'pass',
    criteria_profile_version: 'uckele-criteria-v2', criteria_group: 'auto', recipient_unchanged: 1,
    created_at: '2026-10-01T00:00:00.000Z' }];
  assert.equal(summarizeAutoPursueWarmup(withPass).autoUnchangedRate, 20 / 21);
  assert.equal(summarizeAutoPursueWarmup(withPass).ready, true);
});

test('warm-up counts each opportunity once by its latest evidence row', async () => {
  const rows = [
    { decision_event_id: 'b', opportunity_id: 'o1', action: 'pursue', criteria_group: 'auto',
      recipient_unchanged: 0, created_at: '2026-10-01T00:00:00.000Z' },
    { decision_event_id: 'a', opportunity_id: 'o1', action: 'pursue', criteria_group: 'auto',
      recipient_unchanged: 1, created_at: '2026-10-02T00:00:00.000Z' },
    { decision_event_id: 'c', opportunity_id: 'o2', action: 'pursue', criteria_group: 'auto',
      recipient_unchanged: 1, created_at: '2026-10-03T00:00:00.000Z' },
    { decision_event_id: 'd', opportunity_id: 'o2', action: 'pursue', criteria_group: 'auto',
      recipient_unchanged: 0, created_at: '2026-10-03T00:00:00.000Z' },
  ].map((row) => ({ ...row, criteria_profile_version: 'uckele-criteria-v2' }));
  assert.deepEqual(summarizeAutoPursueWarmup(rows),
    { totalDecisions: 2, autoDecisions: 2, autoUnchangedRate: 0.5, ready: false });
  const storage = freshStorage();
  await seedWarmup(storage, { auto: 20, other: 5 });
  const warmup = await getAutoPursueWarmup({ storage });
  assert.equal(warmup.ready, true);
  assert.equal(warmup.totalDecisions, 25);
  const fake = { listAutoPursueDecisionEvidence: async ({ policyVersion }) => {
    assert.equal(policyVersion, 'owner-decision-v1');
    return rows;
  } };
  assert.equal((await getAutoPursueWarmup({ storage: fake })).totalDecisions, 2);
});

test('decisions made under earlier criteria do not count toward warm-up', async () => {
  for (const version of ['uckele-criteria-v1', null]) {
    const storage = freshStorage();
    await seedWarmup(storage, { auto: 30, other: 10, version });
    assert.deepEqual(await getAutoPursueWarmup({ storage }),
      { totalDecisions: 0, autoDecisions: 0, autoUnchangedRate: 0, ready: false }, String(version));
    const refused = await setAutoPursueMode({ mode: 'canary', confirmation: AUTO_PURSUE_CONFIRMATIONS.canary,
      actor: owner, reason: 'test', storage });
    assert.equal(refused.code, 'warmup_not_ready');
    storage.close();
  }
  // An older decision on the same deal is not a reason to leave out the current one, or the reverse.
  const row = (id, version, createdAt) => ({ decision_event_id: id, opportunity_id: 'o1', action: 'pursue', criteria_group: 'auto',
    criteria_profile_version: version, recipient_unchanged: 1, created_at: createdAt });
  assert.equal(summarizeAutoPursueWarmup([row('a', 'uckele-criteria-v2', '2026-12-18T00:00:00.000Z'),
    row('b', 'uckele-criteria-v1', '2026-12-19T00:00:00.000Z')]).totalDecisions, 1);
});

test('Supabase adapter: warm-up rows carry the criteria version the summary filters on', async () => {
  const { createSupabaseStorage } = await import('../server/storage/supabase.js');
  const row = (index, version) => ({ decision_event_id: `e-${index}`, opportunity_id: `o-${index}`, action: 'pursue',
    policy_version: 'owner-decision-v1', criteria_group: 'auto', criteria_profile_version: version,
    recipient_unchanged: true, created_at: '2026-12-18T00:00:00+00:00' });
  const rows = [...Array.from({ length: 30 }, (_, index) => row(index, 'uckele-criteria-v1')), row(30, 'uckele-criteria-v2')];
  const query = new Proxy({}, { get: (_target, key) => (key === 'then'
    ? (resolve) => resolve({ data: rows, error: null }) : () => query) });
  const storage = createSupabaseStorage({ storage: { supabaseUrl: '', supabaseServiceRoleKey: '' } }, { client: { from: () => query } });
  assert.deepEqual(await getAutoPursueWarmup({ storage }),
    { totalDecisions: 1, autoDecisions: 1, autoUnchangedRate: 1, ready: false });
});

test('wrong confirmation is rejected', async () => {
  const storage = await readyStorage();
  for (const [mode, confirmation] of [['off', 'set auto pursue off'], ['shadow', 'ACTIVATE AUTO PURSUE CANARY'],
    ['canary', ''], ['active', undefined], ['active', 'ACTIVATE AUTO PURSUE ACTIVE ']]) {
    const result = await setAutoPursueMode({ mode, confirmation, actor: owner, storage });
    assert.equal(result.status, 400, `${mode} ${confirmation}`);
  }
  assert.equal((await setAutoPursueMode({ mode: 'on', confirmation: 'ACTIVATE AUTO PURSUE ACTIVE', actor: owner,
    storage })).status, 400);
  assert.equal((await setAutoPursueMode({ mode: 'shadow', confirmation: 'ACTIVATE AUTO PURSUE SHADOW', actor: '',
    storage })).status, 400);
  assert.equal(await storage.getCurrentAutoPursueActivation(), null);
});

test('activation, run history, or warm-up storage failure records zero commands', async () => {
  const storage = await readyStorage('active', { dailyCap: 3 });
  await seedAuto(storage, 'opp-storage-down');
  const original = storage.getCurrentAutoPursueActivation;
  storage.getCurrentAutoPursueActivation = async () => { throw new Error('down'); };
  try {
    const result = await runAutoPursue({ storage });
    assert.equal(result.ok, false);
    assert.equal(result.commands, 0);
    assert.equal(result.reason, 'runner_storage_unavailable');
  } finally {
    storage.getCurrentAutoPursueActivation = original;
  }
  const evidence = storage.listAutoPursueDecisionEvidence;
  storage.listAutoPursueDecisionEvidence = async () => { throw new Error('down'); };
  try {
    const result = await runAutoPursue({ storage, now: new Date(Date.now() + 1000) });
    assert.equal(result.commands, 0);
    assert.equal(result.reason, 'warmup_unavailable');
  } finally {
    storage.listAutoPursueDecisionEvidence = evidence;
  }
  const count = storage.countOwnerDecisionsByPolicy;
  storage.countOwnerDecisionsByPolicy = async () => { throw new Error('down'); };
  try {
    const result = await runAutoPursue({ storage, now: new Date(Date.now() + 2000) });
    assert.equal(result.commands, 0);
    assert.equal(result.reason, 'decision_count_unavailable');
  } finally {
    storage.countOwnerDecisionsByPolicy = count;
  }
  assert.equal(await autoDecisions(storage), 0);
});

test('turning the capability off mid-run stops before the next command', async () => {
  const storage = await readyStorage('active', { dailyCap: 5 });
  await seedAuto(storage, 'opp-stop-1');
  await seedAuto(storage, 'opp-stop-2');
  const original = storage.countOwnerDecisionsByPolicy;
  let counts = 0;
  storage.countOwnerDecisionsByPolicy = async (input) => {
    counts += 1;
    if (counts === 2) await setMode(storage, 'off');
    return original.call(storage, input);
  };
  let result;
  try {
    result = await runAutoPursue({ storage });
  } finally {
    storage.countOwnerDecisionsByPolicy = original;
  }
  assert.equal(result.commands, 1);
  assert.equal(result.reason, 'mode_changed');
  assert.equal(await autoDecisions(storage), 1);
});

test('runner never calls the delivery provider', async () => {
  const storage = await readyStorage('active', { dailyCap: 5 });
  await seedAuto(storage, 'opp-provider-1');
  await seedAuto(storage, 'opp-provider-2');
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { calls.push(`fetch ${url}`); throw new Error('provider must not be called'); };
  const providerMethods = ['enterCimProviderSeam', 'authorizeCimProviderPending', 'issueCimLiveProviderAuthorization',
    'prepareCimTransmission', 'finalizeCimTransmission', 'reconcileCimTransmission', 'claimDealHunterCimRequest',
    'claimDealHunterCimRecipient'];
  const originals = Object.fromEntries(providerMethods.map((name) => [name, storage[name]]));
  for (const name of providerMethods) {
    storage[name] = async () => { calls.push(name); throw new Error(`${name} must not be called`); };
  }
  let result;
  try {
    result = await runAutoPursue({ storage });
  } finally {
    globalThis.fetch = originalFetch;
    Object.assign(storage, originals);
  }
  assert.equal(result.commands, 2);
  assert.deepEqual(calls, []);
  const source = fs.readFileSync(new URL('../server/services/autoPursue.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from '\.\/(delivery|cimProvider|pursueCimProvider|email)[^']*'/);
  assert.doesNotMatch(source, /\bfetch\(/);
});

test('Supabase adapter: authoritative count, exclusive claim, activation RPC, and blocker RPC shapes', async () => {
  const { createSupabaseStorage } = await import('../server/storage/supabase.js');
  const calls = [];
  const responses = [];
  const builder = (table) => {
    const chain = { table, steps: [] };
    const proxy = new Proxy(chain, {
      get(target, property) {
        if (property === 'then') {
          const response = responses.shift() || { data: null, error: null };
          calls.push({ table, steps: target.steps });
          return (resolve) => resolve(response);
        }
        return (...args) => { target.steps.push([property, ...args]); return proxy; };
      },
    });
    return proxy;
  };
  const rpcCalls = [];
  const storage = createSupabaseStorage({ storage: { supabaseUrl: '', supabaseServiceRoleKey: '' } }, {
    client: {
      from: builder,
      async rpc(name, parameters) {
        rpcCalls.push({ name, parameters });
        if (name === 'pursue_cim_record_auto_pursue_decision_v1') {
          return { data: { applied: false, replay: false, conflict: true,
            reason: 'auto_pursue_owner_decision_exists', decision: null, enrollment: null }, error: null };
        }
        return name === 'set_deal_hunter_auto_pursue_blockers_v1' ? { data: 2, error: null }
          : { data: { id: parameters.p_activation.id, status: 'current', mode: parameters.p_activation.mode }, error: null };
      },
    },
  });
  responses.push({ count: 4, error: null });
  assert.equal(await storage.countOwnerDecisionsByPolicy({ policyVersion: 'auto-pursue-v1',
    since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z' }), 4);
  assert.deepEqual(calls.at(-1), { table: 'deal_hunter_owner_decision_events', steps: [
    ['select', 'id', { count: 'exact', head: true }], ['eq', 'policy_version', 'auto-pursue-v1'],
    ['gte', 'created_at', '2026-11-02T08:00:00.000Z'], ['lt', 'created_at', '2026-11-03T08:00:00.000Z']] });
  responses.push({ data: [{ opportunity_id: 'opp-a', created_at: '2026-11-02T20:00:00.000Z' }], error: null });
  assert.deepEqual(await storage.listOwnerDecisionsByPolicy({ policyVersion: 'auto-pursue-v1',
    since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z', limit: 10 }),
  [{ opportunity_id: 'opp-a', created_at: '2026-11-02T20:00:00.000Z' }]);
  assert.deepEqual(calls.at(-1), { table: 'deal_hunter_owner_decision_events', steps: [
    ['select', 'opportunity_id,created_at'], ['eq', 'policy_version', 'auto-pursue-v1'],
    ['gte', 'created_at', '2026-11-02T08:00:00.000Z'], ['lt', 'created_at', '2026-11-03T08:00:00.000Z'],
    ['order', 'created_at', { ascending: false }], ['order', 'id', { ascending: false }], ['limit', 10]] });
  responses.push({ count: null, error: null });
  await assert.rejects(storage.countOwnerDecisionsByPolicy({ policyVersion: 'auto-pursue-v1',
    since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z' }));

  responses.push({ data: null, error: { code: '23505', message: 'duplicate key value' } });
  responses.push({ data: { id: 'existing', run_key: 'k', completed_at: null }, error: null });
  const claim = await storage.claimAutoPursueRun({ id: 'new', run_key: 'k', business_date: '2026-11-02',
    mode: 'canary', created_at: '2026-11-02T18:00:00.000Z' });
  assert.deepEqual(claim, { claimed: false, run: { id: 'existing', run_key: 'k', completed_at: null } });
  responses.push({ data: null, error: { code: '42501', message: 'permission denied' } });
  await assert.rejects(storage.claimAutoPursueRun({ id: 'new2', run_key: 'k2' }), { code: '42501' });

  const activation = await storage.createAutoPursueActivation({ id: 'act', mode: 'off', daily_cap: 0,
    actor: owner, reason: '', confirmation: 'SET AUTO PURSUE OFF', created_at: '2026-11-02T18:00:00.000Z' });
  assert.equal(activation.status, 'current');
  assert.equal(rpcCalls.at(-1).name, 'create_deal_hunter_auto_pursue_activation_v1');
  assert.equal(await storage.setDealHunterAutoPursueBlockers([{ opportunityId: 'o1', blocker: 'suppressed',
    checkedAt: '2026-11-02T18:00:00.000Z' }, { opportunityId: 'o2', blocker: '', checkedAt: '2026-11-02T18:00:00.000Z' }]), 2);
  assert.deepEqual(rpcCalls.at(-1), { name: 'set_deal_hunter_auto_pursue_blockers_v1', parameters: { p_entries: [
    { opportunity_id: 'o1', blocker: 'suppressed', checked_at: '2026-11-02T18:00:00.000Z' },
    { opportunity_id: 'o2', blocker: null, checked_at: '2026-11-02T18:00:00.000Z' }] } });
  const refused = await storage.recordAutoPursueDecision({ opportunityId: 'o1', action: 'pursue' },
    { since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z', dailyCap: 3, extra: 'dropped' });
  assert.equal(refused.reason, 'auto_pursue_owner_decision_exists');
  assert.deepEqual(rpcCalls.at(-1), { name: 'pursue_cim_record_auto_pursue_decision_v1', parameters: {
    p_command: { opportunityId: 'o1', action: 'pursue' },
    p_guard: { since: '2026-11-02T08:00:00.000Z', until: '2026-11-03T08:00:00.000Z', dailyCap: 3 } } });
});

test('Supabase adapter: the prior-conversation check is a case-insensitive exact match', async () => {
  const { createSupabaseStorage } = await import('../server/storage/supabase.js');
  const calls = [];
  const responses = [];
  const builder = (table) => {
    const chain = { table, steps: [] };
    const proxy = new Proxy(chain, {
      get(target, property) {
        if (property === 'then') {
          const response = responses.shift() || { data: null, error: null };
          calls.push({ table, steps: target.steps });
          return (resolve) => resolve(response);
        }
        return (...args) => { target.steps.push([property, ...args]); return proxy; };
      },
    });
    return proxy;
  };
  const storage = createSupabaseStorage({ storage: { supabaseUrl: '', supabaseServiceRoleKey: '' } },
    { client: { from: builder, async rpc() { return { data: null, error: null }; } } });
  responses.push({ data: [{ id: 'conversation-1' }], error: null });
  assert.equal(await storage.hasPursueCimConversationForRecipient('  Pat.Broker@BrokerFirm.test '), true);
  assert.deepEqual(calls.at(-1), { table: 'deal_hunter_broker_conversations', steps: [
    ['select', 'id'], ['ilike', 'recipient_address', 'pat.broker@brokerfirm.test'], ['limit', 1]] });
  // LIKE metacharacters in the address are escaped so they match only themselves.
  responses.push({ data: [], error: null });
  assert.equal(await storage.hasPursueCimConversationForRecipient('o%k_x\\y@Broker.test'), false);
  assert.deepEqual(calls.at(-1).steps[1], ['ilike', 'recipient_address', 'o\\%k\\_x\\\\y@broker.test']);
  responses.push({ data: null, error: { code: '42501', message: 'permission denied' } });
  await assert.rejects(storage.hasPursueCimConversationForRecipient('pat@brokerfirm.test'), { code: '42501' });
  await assert.rejects(storage.hasPursueCimConversationForRecipient('  '));
});

async function areaIds(storage, area) {
  const result = await storage.listDealHunterFreshInbox({ area, limit: 100, asOf: new Date().toISOString() });
  const section = (result?.areas || []).find((item) => item.id === area);
  return (section?.rows || []).map((row) => String(row.opportunity_id)).sort();
}

test('shadow and canary runs without a fingerprint map skip as fingerprints_unavailable and evaluate no rows', async () => {
  for (const mode of ['shadow', 'canary', 'active']) {
    const storage = await readyStorage(mode, mode === 'active' ? { dailyCap: 3 } : undefined);
    const ids = [`opp-fp-none-${mode}-a`, `opp-fp-none-${mode}-b`];
    for (const id of ids) await seedAuto(storage, id);
    const writes = [];
    const original = storage.setDealHunterAutoPursueBlockers;
    storage.setDealHunterAutoPursueBlockers = async (entries) => { writes.push(entries); return original(entries); };
    const areasBefore = await areaIds(storage, 'auto-pursue');
    assert.deepEqual(areasBefore, ids);
    let offsetMs = 0;
    for (const currentFingerprints of [null, undefined, 'not-a-map']) {
      offsetMs += 1000;
      const result = await runAutoPursueRaw({ storage, currentFingerprints, now: new Date(Date.now() + offsetMs) });
      assert.equal(result.ok, true, mode);
      assert.equal(result.status, 200, mode);
      assert.equal(result.reason, 'fingerprints_unavailable', mode);
      assert.equal(result.commands, 0, mode);
      assert.deepEqual(result.skipped, [], mode);
      assert.deepEqual(result.wouldPursue, [], mode);
    }
    assert.equal(writes.length, 0, `${mode}: no blocker writes`);
    for (const id of ids) assert.equal((await scoreRow(storage, id)).auto_pursue_blocker ?? null, null, id);
    assert.deepEqual(await areaIds(storage, 'auto-pursue'), ids, `${mode}: inbox areas unchanged`);
    assert.deepEqual(await areaIds(storage, 'your-review'), [], `${mode}: nothing moved to review`);
    assert.equal(await autoDecisions(storage), 0);
    const runs = await storage.listAutoPursueRuns({ limit: 10 });
    assert.equal(runs.length, 3, mode);
    for (const run of runs) {
      assert.equal(run.status, 'completed', mode);
      assert.ok(run.completed_at, mode);
      assert.equal(run.reason, 'fingerprints_unavailable', mode);
      assert.deepEqual(run.items, [], mode);
    }
  }
});

test('a cron run without fingerprints does not stop a same-day sheet-sync run from Pursuing in canary', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-fp-cron-first');
  const cron = await runAutoPursueRaw({ storage, triggeredBy: 'cron', currentFingerprints: null });
  assert.equal(cron.reason, 'fingerprints_unavailable');
  const sync = await runAutoPursueRaw({ storage, triggeredBy: 'sheet-sync',
    currentFingerprints: { 'opp-fp-cron-first': 'fp-opp-fp-cron-first' }, now: new Date(Date.now() + 1000) });
  assert.equal(sync.commands, 1);
  assert.equal(reasonFor(sync, 'opp-fp-cron-first'), undefined, 'no blocked_earlier_today');
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-fp-cron-first' })).decision.actor,
    'automation-auto-pursue');
});

test('canary run with matching fingerprint Pursues the row', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-fp-match');
  const result = await runAutoPursueRaw({ storage, currentFingerprints: { 'opp-fp-match': 'fp-opp-fp-match' } });
  assert.equal(result.commands, 1);
  assert.equal(reasonFor(result, 'opp-fp-match'), undefined);
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-fp-match' })).decision.actor,
    'automation-auto-pursue');
});

test('canary run with mismatched fingerprint blocks with criteria_stale and records no decision', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-fp-mismatch');
  await seedAuto(storage, 'opp-fp-missing');
  const result = await runAutoPursueRaw({ storage, currentFingerprints: {
    'opp-fp-mismatch': 'fp-changed-since-scoring', 'unrelated-opportunity': 'fp-x' } });
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-fp-mismatch'), 'criteria_stale');
  assert.equal(reasonFor(result, 'opp-fp-missing'), 'criteria_stale', 'a missing entry fails closed');
  assert.equal((await scoreRow(storage, 'opp-fp-mismatch')).auto_pursue_blocker, 'criteria_stale');
  assert.equal((await storage.readPursueCimProjection({ opportunityId: 'opp-fp-mismatch' })).decision, null);
  assert.equal(await autoDecisions(storage), 0);
});

test('a prototype property name is never a matching fingerprint', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'constructor');
  const result = await runAutoPursueRaw({ storage, currentFingerprints: {} });
  assert.equal(reasonFor(result, 'constructor'), 'criteria_stale');
  assert.equal(await autoDecisions(storage), 0);
});

test('shadow run with mismatched fingerprint records criteria_stale blocker', async () => {
  const storage = await readyStorage('shadow');
  await seedAuto(storage, 'opp-fp-shadow-bad');
  await seedAuto(storage, 'opp-fp-shadow-good');
  const result = await runAutoPursueRaw({ storage, currentFingerprints: {
    'opp-fp-shadow-bad': 'fp-different', 'opp-fp-shadow-good': 'fp-opp-fp-shadow-good' } });
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-fp-shadow-bad'), 'criteria_stale');
  assert.equal((await scoreRow(storage, 'opp-fp-shadow-bad')).auto_pursue_blocker, 'criteria_stale');
  assert.deepEqual(result.wouldPursue, ['opp-fp-shadow-good']);
  assert.equal((await scoreRow(storage, 'opp-fp-shadow-good')).auto_pursue_blocker ?? null, null);
});

test('off mode ignores currentFingerprints', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-fp-off');
  const result = await runAutoPursueRaw({ storage });
  assert.deepEqual(result.wouldPursue, ['opp-fp-off']);
  assert.equal((await scoreRow(storage, 'opp-fp-off')).auto_pursue_blocker ?? null, null);
});

test('row stored under an older criteria profile version shows criteria_out_of_date and clears after rescore at current version', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-old-version', { criteriaProfileVersion: 'uckele-criteria-v0' });
  const first = await runAutoPursue({ storage });
  assert.equal(reasonFor(first, 'opp-old-version'), 'criteria_out_of_date');
  assert.equal((await scoreRow(storage, 'opp-old-version')).auto_pursue_blocker, 'criteria_out_of_date');
  assert.deepEqual(first.wouldPursue, []);

  // The refresh rescores the row at the current version; the next run clears the blocker.
  await seedAuto(storage, 'opp-old-version');
  const second = await runAutoPursue({ storage, now: new Date(Date.now() + 1000) });
  assert.equal((await scoreRow(storage, 'opp-old-version')).auto_pursue_blocker ?? null, null);
  // Blocked earlier in the business date, so not retried until the next one.
  assert.equal(reasonFor(second, 'opp-old-version'), 'blocked_earlier_today');
  const nextDay = new Date(Date.now() + 36 * 3_600_000);
  const third = await atWallClock(nextDay, () => runAutoPursue({ storage, now: nextDay }));
  assert.deepEqual(third.wouldPursue, ['opp-old-version']);
});

test('an out-of-date blocker also clears when the rescore regroups the row away from auto', async () => {
  const storage = await readyStorage('off');
  await seedAuto(storage, 'opp-old-regroup', { criteriaProfileVersion: 'uckele-criteria-v0' });
  await runAutoPursue({ storage });
  assert.equal((await scoreRow(storage, 'opp-old-regroup')).auto_pursue_blocker, 'criteria_out_of_date');
  await seedAuto(storage, 'opp-old-regroup', { criteriaGroup: 'review' });
  const result = await runAutoPursue({ storage, now: new Date(Date.now() + 1000) });
  assert.deepEqual(result.wouldPursue, []);
  assert.equal((await scoreRow(storage, 'opp-old-regroup')).auto_pursue_blocker ?? null, null);
});

test('an out-of-date row is never Pursued in canary even with a matching fingerprint', async () => {
  const storage = await readyStorage('canary');
  await seedAuto(storage, 'opp-old-canary', { criteriaProfileVersion: 'uckele-criteria-v0' });
  const result = await runAutoPursue({ storage });
  assert.equal(result.commands, 0);
  assert.equal(reasonFor(result, 'opp-old-canary'), 'criteria_out_of_date');
});

test('blocker is not rewritten when unchanged', async () => {
  const storage = await readyStorage('shadow');
  await seedAuto(storage, 'opp-rewrite-stale');
  await seedAuto(storage, 'opp-rewrite-old', { criteriaProfileVersion: 'uckele-criteria-v0' });
  const writes = [];
  const original = storage.setDealHunterAutoPursueBlockers;
  storage.setDealHunterAutoPursueBlockers = async (entries) => { writes.push(entries); return original(entries); };
  const options = { storage, currentFingerprints: {} };
  await runAutoPursueRaw({ ...options, now: new Date(Date.now()) });
  await runAutoPursueRaw({ ...options, now: new Date(Date.now() + 1000) });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].map((entry) => [entry.opportunityId, entry.blocker]).sort(), [
    ['opp-rewrite-old', 'criteria_out_of_date'], ['opp-rewrite-stale', 'criteria_stale'],
  ]);
});

test('Supabase adapter: the runner\'s inbox rows carry every source\'s limit numbers', async () => {
  const { createSupabaseStorage } = await import('../server/storage/supabase.js');
  const queries = [];
  const client = {
    rpc: async () => ({ data: { asOf: '2026-12-19T15:30:00.000Z', areas: [{ id: 'auto-pursue', total: 2, revision: 'r1',
      rows: [{ opportunity_id: 'opp-a', name: 'A' }, { opportunity_id: 'opp-b', name: 'B' }] }] }, error: null }),
    from(table) {
      const steps = [];
      const query = new Proxy({}, { get: (_target, key) => (key === 'then'
        ? (resolve) => { queries.push({ table, steps }); resolve({ error: null, data: [
          { opportunity_id: 'opp-a', field: 'asking_price', value: '1600000' },
          { opportunity_id: 'opp-a', field: 'asking_price', value: '2500000' }] }); }
        : (...args) => { steps.push([key, ...args]); return query; }) });
      return query;
    },
  };
  const storage = createSupabaseStorage({ storage: { supabaseUrl: '', supabaseServiceRoleKey: '' } }, { client });
  const read = async (extra) => (await storage.listDealHunterFreshInbox({ area: 'auto-pursue', limit: 100, ...extra })).areas[0].rows;
  assert.equal((await read({}))[0].limit_observations, undefined);
  assert.equal(queries.length, 0, 'the inbox page itself needs no extra query');
  const rows = await read({ autoPursueOnly: true });
  assert.deepEqual(rows.map((row) => row.limit_observations), [
    [{ field: 'asking_price', value: '1600000' }, { field: 'asking_price', value: '2500000' }], []]);
  assert.equal(queries[0].table, 'deal_hunter_opportunity_source_observations');
  assert.deepEqual(queries[0].steps.filter(([step]) => step === 'in').map(([, column]) => column), ['opportunity_id', 'field']);
});
