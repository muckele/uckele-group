// Task 11: the whole owner loop for Gmail Pursue CIM campaigns (spec 2026-11-03 §10–§11), run
// end to end on real storage with only the Gmail mailbox faked. The scenarios are written once
// and run on SQLite (test/pursueCimGmailEndToEnd.test.js) and on gated Postgres through the
// Supabase adapter (test/pursueCimGmailEndToEndPostgres.test.js).
//
// - Every campaign is created by an owner-facing entry point: automatic Pursue in `active`
//   mode, or the owner's Request SIM command (the triage action route's service).
// - Every control is changed through the Operations card's service (changeEmailSendingControl),
//   which also records and withdraws the Gmail capability chain.
// - The scheduled sender and the reply poller are driven tick by tick under a controlled clock.
//   Every sender tick is preceded by a reply poller scheduler tick (its 5-minute slot), as in
//   production, so follow-ups see a recently completed reply check (Ruling U).
//
// The controlled clock is the process clock too: `Date` reads it, so the owner command and the
// enrollment it runs see the same instants as the sender, and each read of the sender's clock
// moves it one second, so every gate attempt has its own instant. The scenarios run in 2030,
// ahead of the wall clock: SQLite's follow-up capacity trigger compares expiries with its own
// clock, and on Postgres the database clock is set to the controlled clock for every statement.
//
// Test files set the process environment (source health snapshot, temporary SQLite path) before
// importing this module.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { getSourceHealth, updateAcquisitionCommandCenterRecord } from '../../server/services/acquisitionCommandCenter.js';
import { AUTO_PURSUE_CONFIRMATIONS, runAutoPursue, setAutoPursueMode } from '../../server/services/autoPursue.js';
import { setCimOutreachPaused } from '../../server/services/cimOpportunityIdentity.js';
import { getTriageOpportunityDetail, listTriageQueue, passTriageOpportunity, recordAcquisitionOwnerCommand,
  setTriageOperatorDecision } from '../../server/services/dealHunterTriage.js';
import { ensureDealHunterSubmissionForCim } from '../../server/services/dealHunter.js';
import { scoreChangedSinceReview } from '../../server/services/dealHunterReviewState.js';
import { deleteDashboardSubmission, updateSubmissionWorkflow } from '../../server/services/submissions.js';
import { createManualCommunication, ingestResendReceivedEmail } from '../../server/services/communications.js';
import { createFakeCimProvider } from '../../server/services/fakeCimProvider.js';
import { buildGmailConnectUrl, completeGmailConnect, disconnectGmail } from '../../server/services/gmailConnection.js';
import { listPursuedDeals, recordPursuitOwnerEvent } from '../../server/services/pursuedDeals.js';
import { receivePursuitSimUpload } from '../../server/services/pursuedDealsSimUpload.js';
import { getPursueCimReleaseReport, stopPursueCimCampaign } from '../../server/services/pursueCimRelease.js';
import { runPursueCimReplyPoll } from '../../server/services/pursueCimReplyPoller.js';
import { startPursueCimReplyPollerScheduler } from '../../server/services/pursueCimReplyPollerScheduler.js';
import { readPursueCimProviderReadiness } from '../../server/services/pursueCimReadiness.js';
import { reevaluateWaitingPursuitEnrollments, runPursueCimSender } from '../../server/services/pursueCimSender.js';
import { renderPursueCimEmail } from '../../server/services/pursueCimTemplates.js';
import { changeEmailSendingControl } from '../../server/services/pursueEmailSending.js';
import { readUsablePursueSignature, refreshPursueEmailSignature } from '../../server/services/pursueEmailSignature.js';
import { CONTROLLED_CIM_MAILBOX_PROFILE } from '../../server/config.js';
import { pursueNextActionPresentation } from '../../src/components/admin/brokerMaterialsPresentation.js';
import { SENDER, SENDER_SETTINGS, gmailConfig } from './pursueCimGmailGateFixture.js';

const RealDate = globalThis.Date;
const OWNER = 'owner@uckele.test';
export const BROKER_EMAIL = 'jordan.lee@brokerfirm.test';
const CIPHERTEXT = 'v1.aXYtYnl0ZXM=.dGFnLWJ5dGVz.Y2lwaGVydGV4dA==';
const SCOPES = ['https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly'];
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** The source-health snapshot the test files write: the Sheet, healthy at its last check. */
export const HEALTHY_SOURCE_SNAPSHOT = Object.freeze({
  generatedAt: '2030-01-01T00:00:00.000Z', issues: [], totals: { reviewedDeals: 3 },
  sources: { 'sheet-0': { rowCount: 3, name: 'SMB Deal Hunter Google Sheet', mode: 'csv',
    required: true, sourceRole: 'required-primary', checkedAt: '2030-01-01T00:00:00.000Z' } },
});

/**
 * The controlled clock, installed as the process `Date` for the test. `clock()` returns the
 * current instant and moves one second on (the sender's live clock); `new Date()` and
 * `Date.now()` read the current instant.
 */
function installClock(t, startIso) {
  let current = RealDate.parse(startIso);
  class ControlledDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(current);
      else super(...args);
    }

    static now() { return current; }

    static [Symbol.hasInstance](value) { return value instanceof RealDate; }
  }
  globalThis.Date = ControlledDate;
  t.after(() => { globalThis.Date = RealDate; });
  const clock = () => {
    const at = new RealDate(current);
    current += 1000;
    return at;
  };
  clock.peek = () => new RealDate(current);
  clock.set = (iso) => {
    const next = RealDate.parse(iso);
    assert.ok(next >= current, `the clock only moves forward (${iso})`);
    current = next;
  };
  return clock;
}

/** Pacific wall time `HH:MM` on `date` (YYYY-MM-DD) in January, as an ISO instant (PST, UTC-8). */
export function pacific(date, time) {
  const [hour, minute] = time.split(':').map(Number);
  const [year, month, day] = date.split('-').map(Number);
  return new RealDate(RealDate.UTC(year, month - 1, day, hour + 8, minute)).toISOString();
}

/** YYYY-MM-DD for `date` plus `days` calendar days. */
function addDays(date, days) {
  return new RealDate(RealDate.parse(`${date}T12:00:00.000Z`) + days * DAY).toISOString().slice(0, 10);
}

/** Either adapter's timestamp as a `Z` ISO instant. */
const iso = (value) => (value === null || value === undefined ? value : new RealDate(value).toISOString());

/**
 * A world on one backend. `createBackend(t)` returns `{ storage, all(sql, ...params),
 * run(sql, ...params) }` with `?` placeholders; it is created after the clock is installed.
 */
export async function createWorld(t, createBackend, { start, config: initialConfig = gmailConfig() }) {
  const clock = installClock(t, start);
  const backend = await createBackend(t);
  const { storage } = backend;
  let config = initialConfig;
  const mailProvider = createFakeCimProvider({ now: () => clock.peek(), senderAddress: SENDER });
  const one = async (sql, ...params) => (await backend.all(sql, ...params))[0];
  const world = {
    storage, clock, mailProvider,
    seeded: [],
    get config() { return config; },
    setConfig(next) { config = next; },
    async control(controlKey, enabled) {
      const controls = await storage.getPursueSendControls();
      const name = { live_sending: 'liveSending', contact_rule: 'contactRule',
        wording_approval: 'wordingApproval' }[controlKey];
      const result = await changeEmailSendingControl({ storage, config, actor: OWNER, now: clock.peek(),
        command: { controlKey, enabled, expectedRevision: controls[name].revision, reason: 'end-to-end' } });
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.control;
    },
    readiness: () => readPursueCimProviderReadiness({ storage, providerProfile: 'production-gmail-v1',
      now: clock.peek(), mailProvider, config }),
    async send() {
      await startPursueCimReplyPollerScheduler({ storage, config, now: () => clock.peek(),
        setTimer: () => null, clearTimer: () => {}, logger: { log() {}, error() {} },
        run: (input) => runPursueCimReplyPoll({ ...input, mailProvider }) }).tick();
      return runPursueCimSender({ storage, mailProvider, clock, config });
    },
    poll: () => runPursueCimReplyPoll({ storage, mailProvider, now: clock, config }),
    run: backend.run,
    all: backend.all,
    one,
    count: async (table, where = '1 = 1', ...params) => Number((await one(
      `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...params)).n),
    campaignFor: (opportunityId) => one('SELECT * FROM deal_hunter_cim_campaigns WHERE opportunity_id = ?',
      opportunityId),
    enrollmentFor: (opportunityId) => one('SELECT * FROM deal_hunter_pursuit_enrollments WHERE opportunity_id = ?',
      opportunityId),
    conversation: (id) => one('SELECT * FROM deal_hunter_broker_conversations WHERE id = ?', id),
    decisionFor: (opportunityId) => one(`SELECT actor, policy_version FROM deal_hunter_owner_decision_events
      WHERE opportunity_id = ?`, opportunityId),
    touches: (campaignId) => backend.all(`SELECT * FROM deal_hunter_cim_campaign_touches
      WHERE campaign_id = ? ORDER BY ordinal, id`, campaignId),
    async scheduled(campaign) {
      return (await world.touches(campaign.id)).filter((touch) => touch.state === 'scheduled')
        .map((touch) => [touch.kind, iso(touch.due_at)]);
    },
    suppressions: async () => (await backend.all(`SELECT normalized_email, source, lifted_at
      FROM email_suppressions ORDER BY normalized_email`)).map((row) => ({ ...row })),
  };
  return world;
}

/** The owner's one-time setup (spec §10 steps 3, 4 and 6), through the Operations card's service. */
export async function ownerTurnsSendingOn(world) {
  const { storage, clock } = world;
  await setCimOutreachPaused({ paused: false, actor: OWNER, reason: 'end-to-end', storage });
  // Connect Gmail: the OAuth callback stores this row. The mailbox itself is the fake provider.
  await storage.saveGmailConnection({ emailAddress: SENDER, refreshTokenCiphertext: CIPHERTEXT,
    grantedScopes: SCOPES, historyCheckpoint: '0', connectedBy: OWNER, now: clock.peek().toISOString() });
  // Connecting reads the owner's Gmail signature, as the OAuth callback does.
  const signature = await refreshPursueEmailSignature({ storage, config: world.config, now: clock.peek(),
    mailProvider: world.mailProvider, source: 'gmail-connect' });
  assert.equal(signature.ok, true, JSON.stringify(signature));
  await world.control('wording_approval', true);
  await world.control('contact_rule', true);
  const live = await world.control('live_sending', true);
  assert.equal(live.capabilitiesInSync, true);
  const readiness = await world.readiness();
  assert.deepEqual([readiness.ready, readiness.reasons], [true, []]);
}

/**
 * Automatic Pursue in `active` mode. Its warm-up gate needs 25 earlier owner decisions on
 * auto-group deals; that is history, so the past deals, decisions and evidence are seeded.
 */
async function ownerActivatesAutoPursue(world) {
  const { storage } = world;
  for (let index = 0; index < 25; index += 1) {
    const opportunityId = `warmup-opp-${index}`;
    const at = new Date(Date.now() - (60 - index) * DAY).toISOString();
    await storage.upsertDealHunterOpportunity({ opportunity_id: opportunityId, created_at: at, updated_at: at,
      canonical_name: `Earlier deal ${index}`, canonical_recipient: null, canonical_location: 'Fresno, CA',
      primary_submission_id: null, identity_version: 'pursue-e2e', status: 'archived', metadata: {} });
    await world.run(`INSERT INTO deal_hunter_owner_decision_events (id, idempotency_key, request_digest,
      opportunity_id, action, actor, expected_discovery_revision, expected_material_revision,
      observed_discovery_revision, observed_material_revision, policy_version, created_at)
      VALUES (?, ?, ?, ?, 'pursue', ?, 0, 0, 0, 0, 'owner-decision-v1', ?)`,
    `warmup-event-${index}`, `warmup-key-${index}`, 'd'.repeat(64), opportunityId, OWNER, at);
    await storage.insertAutoPursueDecisionEvidence({
      decision_event_id: `warmup-event-${index}`, opportunity_id: opportunityId, action: 'pursue',
      policy_version: 'owner-decision-v1', criteria_group: 'auto',
      criteria_profile_version: 'uckele-criteria-v2', recipient_unchanged: true, created_at: at,
    });
  }
  const result = await setAutoPursueMode({ mode: 'active', dailyCap: 3,
    confirmation: AUTO_PURSUE_CONFIRMATIONS.active, actor: OWNER, reason: 'end-to-end', storage });
  assert.equal(result.status, 200, JSON.stringify(result));
}

/**
 * A deal as the daily Sheet sync leaves it: the canonical opportunity, its current score and
 * criteria group, its Sheet facts (one named listing broker), accepted with the Sheet's
 * accepted generation. Ingestion is upstream of this feature, so the acceptance is seeded.
 */
/** One scoring run's result for a deal; `version` is what changed since the first one. */
function scoreDeal(world, { opportunityId, name, fitScore, criteriaGroup, version = opportunityId, conclusions = version }) {
  return world.storage.writeDealHunterOpportunityScore({
    opportunity_id: opportunityId, scored_at: new Date(Date.now() - 2 * HOUR).toISOString(), deal_key: `deal-${opportunityId}`,
    name, state: 'CA', listing_url: `https://broker.example/${opportunityId}`,
    fit_score: fitScore, score_status: fitScore >= 90 ? 'high-fit' : 'watchlist', confidence: 'high',
    completeness_score: 90, contradiction_count: 0, missing_evidence_count: 0, should_remove: false,
    high_fit: fitScore >= 90, gate_count: 0, score_fingerprint: `fp-${version}`,
    semantic_digest: `sd-${conclusions}`, engine_version: 'test', rules_version: 'test',
    profile_version: 'test', completeness_policy_version: 'test', dimensions: [], gates: [],
    applied_caps: [], missing_evidence: [], confidence_reasons: [], summary: {},
    criteria_profile_version: 'uckele-criteria-v2', criteria_group: criteriaGroup,
    criteria_result: { mustHaves: [], failed: [], unknown: [] },
  });
}

export async function seedDeal(world, { opportunityId, name, fitScore, criteriaGroup, brokerEmail = BROKER_EMAIL }) {
  const { storage } = world;
  const at = new Date(Date.now() - 2 * HOUR).toISOString();
  await storage.upsertDealHunterOpportunity({
    opportunity_id: opportunityId, created_at: at, updated_at: at, canonical_name: name,
    canonical_recipient: null, canonical_location: 'Sacramento, CA', primary_submission_id: null,
    identity_version: 'pursue-e2e', status: 'active', metadata: {},
  });
  await scoreDeal(world, { opportunityId, name, fitScore, criteriaGroup });
  world.seeded.push(opportunityId);
  await storage.reconcileDealHunterCurrentScoreEligibility(world.seeded);
  for (const [field, value] of [['name', name], ['listing_url', `https://broker.example/${opportunityId}`],
    ['broker_name', 'Jordan Lee'], ...(brokerEmail ? [['broker_email', brokerEmail]] : [])]) {
    await storage.upsertDealHunterOpportunitySourceObservation({
      id: `${opportunityId}-${field}`, opportunity_id: opportunityId, source_id: 'sheet-0',
      source_name: 'SMB Deal Hunter Google Sheet', source_record_id: `row-${opportunityId}`, field, value,
      observed_at: at, created_at: at, updated_at: at,
    });
  }
  await world.run(`UPDATE deal_hunter_opportunity_source_observations SET accepted_at = ?,
    accepted_run_id = 'sheet-run-1' WHERE opportunity_id = ?`, at, opportunityId);
  await world.run(`INSERT INTO deal_hunter_source_freshness_state (source_id, next_generation,
    accepted_generation, accepted_run_id, accepted_digest, accepted_at, projection_state)
    VALUES ('sheet-0', 2, 1, 'sheet-run-1', ?, ?, 'accepted') ON CONFLICT (source_id) DO NOTHING`,
  'c'.repeat(64), at);
  return opportunityId;
}

/**
 * The owner presses Request SIM (`pursue`), Watch or Pass on a deal just opened (POST
 * /api/admin/deal-hunter/triage/:id/action); `sent` replaces what an older page would send.
 */
async function ownerPresses(world, opportunityId, action, sent = {}) {
  const opportunity = await world.storage.getCurrentDealHunterOpportunity(opportunityId);
  const { score_fingerprint: scoreFingerprint } = await world.storage.getDealHunterOpportunityScore(opportunityId);
  return recordAcquisitionOwnerCommand({ opportunityId, action, scoreFingerprint,
    idempotencyKey: randomUUID(), expectedDiscoveryRevision: Number(opportunity.discovery_revision),
    expectedMaterialRevision: Number(opportunity.material_revision), actor: OWNER,
    storage: world.storage, getCachedSourceHealth: getSourceHealth, ...sent });
}

export async function ownerRequestsSim(world, opportunityId) {
  const result = await ownerPresses(world, opportunityId, 'pursue');
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

/** The daily automatic Pursue run, after a Sheet refresh that found every score current. */
async function autoPursueRuns(world) {
  const fingerprints = Object.fromEntries(await Promise.all(world.seeded.map(async (id) =>
    [id, (await world.storage.getDealHunterOpportunityScore(id)).score_fingerprint])));
  return runAutoPursue({ storage: world.storage, now: world.clock.peek(), clock: () => world.clock.peek(),
    triggeredBy: 'sheet-sync', currentFingerprints: fingerprints });
}

export async function sendAt(world, at) {
  world.clock.set(at);
  return world.send();
}

export async function pollAt(world, at) {
  world.clock.set(at);
  return world.poll();
}

/** The broker answers in the campaign's Gmail thread, to our latest email. */
export async function brokerReplies(world, campaign, { body, from = `Jordan Lee <${BROKER_EMAIL}>` }) {
  const { gmail_thread_id: threadId } = await world.conversation(campaign.conversation_id);
  const ours = world.mailProvider.sent.filter((message) => message.threadId === threadId);
  return world.mailProvider.injectReply(threadId, {
    internalDate: world.clock.peek().toISOString(),
    headers: { from, inReplyTo: ours.at(-1).rfcMessageId,
      references: ours.map((message) => message.rfcMessageId).join(' '),
      contentType: 'text/plain; charset=UTF-8' },
    bodyPrefix: body });
}

/** The broker writes the owner a new email, outside every campaign's thread. */
export function brokerWritesNewEmail(world, { body, from = `Jordan Lee <${BROKER_EMAIL}>` }) {
  return world.mailProvider.injectNewThread({ internalDate: world.clock.peek().toISOString(),
    headers: { from, contentType: 'text/plain; charset=UTF-8' }, bodyPrefix: body });
}

/** The exact copy the owner approved, for one email of a campaign: it ends with the Gmail signature. */
async function expectedEmail(world, { kind, followUpNumber, isFinal = false, name }) {
  const signature = await readUsablePursueSignature({ storage: world.storage, config: world.config });
  assert.ok(signature, 'a Gmail signature is loaded');
  return renderPursueCimEmail({ kind, followUpNumber, isFinal, deal: { name, brokerName: 'Jordan Lee' },
    signature, initialSubject: `CIM / NDA request for ${name}` });
}

/** Sets up sending, automatic Pursue picks a 90+ deal, and its initial goes out Monday 08:05. */
export async function autoPursuedAndSent(world, { opportunityId = 'opp-auto', name = 'Acme Plumbing' } = {}) {
  await ownerTurnsSendingOn(world);
  await ownerActivatesAutoPursue(world);
  await seedDeal(world, { opportunityId, name, fitScore: 93, criteriaGroup: 'auto' });
  const run = await autoPursueRuns(world);
  assert.equal(run.commands, 1, JSON.stringify(run));
  const initial = await sendAt(world, pacific('2030-01-07', '08:05'));
  assert.equal(initial.sentInitial, 1, JSON.stringify(initial));
  return world.campaignFor(opportunityId);
}

export const START = pacific('2030-01-07', '06:30');

/** 90+ deal → auto-Pursue active → initial in window → 2 follow-ups → broker reply → responded. */
async function autoPursueReplyStops(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  // Gmail gives every sent message its own Message-ID; the loop must follow the real one.
  world.mailProvider.rewriteMessageIds();
  await ownerTurnsSendingOn(world);
  await ownerActivatesAutoPursue(world);
  const id = await seedDeal(world, { opportunityId: 'opp-auto', name: 'Acme Plumbing', fitScore: 93,
    criteriaGroup: 'auto' });

  // Automatic Pursue (active) records the decision and the standing contact rule enrolls the
  // listing broker: a campaign whose initial touch is due at the 08:00 window.
  const run = await autoPursueRuns(world);
  assert.deepEqual([run.ok, run.mode, run.commands], [true, 'active', 1], JSON.stringify(run));
  assert.deepEqual({ ...await world.decisionFor(id) },
    { actor: 'automation-auto-pursue', policy_version: 'auto-pursue-v1' });
  assert.equal((await world.enrollmentFor(id)).state, 'campaign-created');
  let campaign = await world.campaignFor(id);
  assert.deepEqual([campaign.state, campaign.permission_version], ['initial-pending', 'listing-broker-inquiry-v1']);
  assert.deepEqual(await world.scheduled(campaign), [['initial', pacific('2030-01-07', '08:00')]]);

  // Before its 08:00 window nothing is sent.
  const early = await sendAt(world, pacific('2030-01-07', '07:30'));
  assert.equal(early.sentInitial, 0, JSON.stringify(early));

  // In the window the initial goes out from the owner's mailbox to the listing broker.
  const first = await sendAt(world, pacific('2030-01-07', '08:05'));
  assert.equal(first.sentInitial, 1, JSON.stringify(first));
  const [initial] = world.mailProvider.sent;
  const initialCopy = await expectedEmail(world, { kind: 'initial', name: 'Acme Plumbing' });
  assert.deepEqual([initial.from, initial.to, initial.subject, initial.text],
    [{ name: SENDER_SETTINGS.name, address: SENDER }, BROKER_EMAIL, initialCopy.subject, initialCopy.text]);
  campaign = await world.campaignFor(id);
  assert.equal(campaign.state, 'active-follow-up');
  assert.equal((await world.conversation(campaign.conversation_id)).gmail_thread_id, initial.threadId);
  // The communication keeps the Message-ID Gmail actually gave the initial, never overwritten.
  assert.notEqual(initial.rfcMessageId, initial.requestedRfcMessageId);
  const communicationMessageId = async (transmissionId) => (await world.one(`SELECT c.message_id
    FROM deal_hunter_cim_transmissions tr JOIN crm_communications c ON c.id = tr.communication_id
    WHERE tr.id = ?`, transmissionId)).message_id;
  assert.equal(await communicationMessageId(initial.transmissionId), initial.rfcMessageId);
  const at = world.clock.peek().toISOString();
  assert.deepEqual(await world.storage.setCimCommunicationMessageId({ transmissionId: initial.transmissionId,
    messageId: initial.rfcMessageId, now: at }), { applied: false, replay: true, conflict: false });
  assert.deepEqual(await world.storage.setCimCommunicationMessageId({ transmissionId: initial.transmissionId,
    messageId: '<other@mail.gmail.com>', now: at }), { applied: false, replay: false, conflict: true });
  assert.equal(await communicationMessageId(initial.transmissionId), initial.rfcMessageId);
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-1', pacific('2030-01-09', '08:00')]]);

  // A run the next day sends nothing; follow-up 1 goes out two business days later at 08:00.
  const tuesday = await sendAt(world, pacific('2030-01-08', '10:00'));
  assert.deepEqual([tuesday.sentInitial, tuesday.sentFollowUps], [0, 0], JSON.stringify(tuesday));
  const wednesday = await sendAt(world, pacific('2030-01-09', '08:00'));
  assert.equal(wednesday.sentFollowUps, 1, JSON.stringify(wednesday));
  // The poller sees our own sends in the thread and ignores them.
  const quiet = await pollAt(world, pacific('2030-01-09', '12:00'));
  assert.deepEqual([quiet.responded, quiet.stopped, quiet.ownerReplied], [0, 0, 0], JSON.stringify(quiet));
  const friday = await sendAt(world, pacific('2030-01-11', '08:00'));
  assert.equal(friday.sentFollowUps, 1, JSON.stringify(friday));
  const [, followUp1, followUp2] = world.mailProvider.sent;
  for (const [message, number] of [[followUp1, 1], [followUp2, 2]]) {
    const copy = await expectedEmail(world, { kind: 'follow-up', followUpNumber: number, name: 'Acme Plumbing' });
    assert.deepEqual([message.to, message.subject, message.text, message.threadId, message.inReplyTo],
      [BROKER_EMAIL, copy.subject, copy.text, initial.threadId, initial.rfcMessageId]);
  }
  assert.equal((await world.campaignFor(id)).state, 'active-follow-up');
  // Follow-up 3 waits over the weekend for Tuesday.
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-3', pacific('2030-01-15', '08:00')]]);

  // The broker replies: the poller stops the campaign and cancels the next follow-up.
  world.clock.set(pacific('2030-01-11', '14:00'));
  await brokerReplies(world, campaign, { body: 'Thanks for reaching out. NDA attached, please sign.' });
  const poll = await pollAt(world, pacific('2030-01-11', '14:05'));
  assert.equal(poll.responded, 1, JSON.stringify(poll));
  campaign = await world.campaignFor(id);
  assert.deepEqual([campaign.state, campaign.reason_code], ['responded', 'reply_received']);
  assert.equal((await world.conversation(campaign.conversation_id)).state, 'responded');
  assert.deepEqual(await world.scheduled(campaign), []);
  assert.deepEqual(await world.suppressions(), []);

  // No more sends, on the day the next follow-up was due or later.
  for (const at of [pacific('2030-01-15', '08:00'), pacific('2030-01-17', '08:00'), pacific('2030-02-05', '09:00')]) {
    const later = await sendAt(world, at);
    assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
  }
  assert.equal(world.mailProvider.sent.length, 3);
  assert.equal(world.mailProvider.attempts.length, 3);
}

/** 75-89 deal → owner Request SIM → the loop to day-28 expiry, ten follow-ups, Final last. */
async function requestSimToExpiry(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  await ownerTurnsSendingOn(world);
  await ownerActivatesAutoPursue(world);
  const id = await seedDeal(world, { opportunityId: 'opp-review', name: 'Bayside HVAC', fitScore: 82,
    criteriaGroup: 'review' });

  // Automatic Pursue never acts below 90; the deal waits for the owner.
  const run = await autoPursueRuns(world);
  assert.equal(run.commands, 0, JSON.stringify(run));
  assert.equal(await world.campaignFor(id), undefined);

  world.clock.set(pacific('2030-01-07', '11:40'));
  const command = await ownerRequestsSim(world, id);
  assert.equal(command.enrollment.state, 'campaign-created', JSON.stringify(command.enrollment));
  assert.deepEqual({ ...await world.decisionFor(id) }, { actor: OWNER, policy_version: 'owner-decision-v1' });
  let campaign = await world.campaignFor(id);
  assert.deepEqual([campaign.state, campaign.permission_version], ['initial-pending', 'listing-broker-inquiry-v1']);

  // The scheduler's ticks for four weeks: three on each weekday, one on each weekend day.
  const sendsByDate = new Map();
  const expiredAt = [];
  for (let day = 0; day <= 30; day += 1) {
    const date = addDays('2030-01-07', day);
    const weekend = [0, 6].includes(new RealDate(`${date}T12:00:00.000Z`).getUTCDay());
    for (const time of weekend ? ['10:00'] : ['08:00', '12:00', '16:30']) {
      if (RealDate.parse(pacific(date, time)) < world.clock.peek().getTime()) continue;
      const before = world.mailProvider.sent.length;
      const summary = await sendAt(world, pacific(date, time));
      assert.equal(summary.failed + summary.ambiguous, 0, JSON.stringify(summary));
      assert.equal(summary.stoppedFor, undefined, JSON.stringify(summary));
      if (summary.expired) expiredAt.push(`${date} ${time}`);
      const sent = world.mailProvider.sent.length - before;
      if (sent) sendsByDate.set(date, [...(sendsByDate.get(date) || []), `${time}x${sent}`]);
      if (weekend) assert.equal(sent, 0, `nothing goes out on ${date}`);
    }
  }

  // Cadence v3 from an initial accepted Monday 2030-01-07 12:00 PST: each follow-up two
  // business days after the prior acceptance at 08:00 local, skipping weekends, while it is
  // due before the day-28 expiry (Monday 2030-02-04 12:00).
  const followUpDates = ['2030-01-09', '2030-01-11', '2030-01-15', '2030-01-17', '2030-01-21',
    '2030-01-23', '2030-01-25', '2030-01-29', '2030-01-31', '2030-02-04'];
  assert.deepEqual([...sendsByDate.entries()],
    [['2030-01-07', ['12:00x1']], ...followUpDates.map((date) => [date, ['08:00x1']])]);
  const [initial, ...followUps] = world.mailProvider.sent;
  assert.equal(followUps.length, 10);
  campaign = await world.campaignFor(id);
  assert.equal(iso(campaign.initial_accepted_at).slice(0, 16), pacific('2030-01-07', '12:00').slice(0, 16));
  assert.equal(iso(campaign.local_expiry_at),
    new RealDate(RealDate.parse(campaign.initial_accepted_at) + 28 * DAY).toISOString());
  const variants = [];
  for (const [index, message] of followUps.entries()) {
    const isFinal = index === followUps.length - 1;
    const copy = await expectedEmail(world, { kind: 'follow-up', followUpNumber: index + 1, isFinal, name: 'Bayside HVAC' });
    assert.deepEqual([message.subject, message.text, message.threadId, message.inReplyTo],
      [copy.subject, copy.text, initial.threadId, initial.rfcMessageId], `follow-up ${index + 1}`);
    variants.push(copy.variant);
  }
  assert.deepEqual(variants, ['A', 'B', 'C', 'D', 'A', 'B', 'C', 'D', 'A', 'Final']);
  assert.match(followUps.at(-1).text, /Last note from me on Bayside HVAC\./);

  // The day-28 sweep expired the campaign on the first run after its expiry; nothing is left.
  assert.deepEqual(expiredAt, ['2030-02-04 16:30']);
  assert.deepEqual([campaign.state, campaign.reason_code], ['expired', 'campaign_expired']);
  assert.deepEqual(await world.scheduled(campaign), []);
  assert.equal(world.mailProvider.attempts.length, 11);
}

/** A stop reply suppresses the broker; their next listing is refused recipient_suppressed. */
async function stopSuppressesBroker(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  const campaign = await autoPursuedAndSent(world);

  // The broker answers above the quoted email: "stop".
  world.clock.set(pacific('2030-01-07', '11:00'));
  await brokerReplies(world, campaign, { body: 'Stop. Please remove me from your list.\n\n'
    + 'On Mon, Jan 7, 2030 at 8:05 AM <owner@uckele.example.test> wrote:\n> I am reaching out regarding Acme Plumbing.' });
  const poll = await pollAt(world, pacific('2030-01-07', '11:05'));
  assert.deepEqual([poll.stopped, poll.responded], [1, 0], JSON.stringify(poll));
  const stopped = await world.campaignFor('opp-auto');
  assert.deepEqual([stopped.state, stopped.reason_code], ['responded', 'reply_received']);
  assert.deepEqual(await world.scheduled(stopped), []);
  assert.deepEqual(await world.suppressions(),
    [{ normalized_email: BROKER_EMAIL, source: 'gmail-reply', lifted_at: null }]);

  // The same broker lists another business; the owner clicks Request SIM on it.
  world.clock.set(pacific('2030-01-08', '09:00'));
  const second = await seedDeal(world, { opportunityId: 'opp-second', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review', brokerEmail: 'Jordan.Lee@brokerfirm.test' });
  const command = await ownerRequestsSim(world, second);
  assert.equal(command.enrollment.state, 'action-required', JSON.stringify(command.enrollment));
  const enrollment = await world.enrollmentFor(second);
  assert.deepEqual([enrollment.state, enrollment.reason_code], ['action-required', 'recipient_suppressed']);
  assert.equal(await world.campaignFor(second), undefined);

  // Nothing is ever sent to the broker again, by either listing.
  for (const at of [pacific('2030-01-08', '09:15'), pacific('2030-01-09', '08:00'), pacific('2030-01-10', '08:00')]) {
    const run = await sendAt(world, at);
    assert.deepEqual([run.sentInitial, run.sentFollowUps], [0, 0], JSON.stringify(run));
  }
  assert.equal(world.mailProvider.sent.length, 1);
  assert.equal(world.mailProvider.attempts.length, 1);
}

/**
 * The owner's rules for one broker with two listings: one email a day between them, and any
 * answer, whatever it says and wherever it arrives, ends both for good. A later Request SIM to
 * that broker starts nothing, and automatic Pursue leaves their next listing alone.
 */
function brokerAnswerEndsEverything({ body, inThread }) {
  return async (t, createBackend) => {
    const world = await createWorld(t, createBackend, { start: START });
    await ownerTurnsSendingOn(world);
    await ownerActivatesAutoPursue(world);
    const ids = [
      await seedDeal(world, { opportunityId: 'opp-one', name: 'Bayside HVAC', fitScore: 82, criteriaGroup: 'review' }),
      await seedDeal(world, { opportunityId: 'opp-two', name: 'Harbor Electric', fitScore: 85, criteriaGroup: 'review',
        brokerEmail: 'Jordan.Lee@brokerfirm.test' })];
    for (const id of ids) {
      assert.equal((await ownerRequestsSim(world, id)).enrollment.state, 'campaign-created');
    }

    // One email a day: one listing goes out on Monday, the other on Tuesday.
    const monday = await sendAt(world, pacific('2030-01-07', '08:05'));
    assert.deepEqual([monday.sentInitial, monday.skipped.recipient_daily_limit], [1, 1], JSON.stringify(monday));
    const tuesday = await sendAt(world, pacific('2030-01-08', '08:05'));
    assert.equal(tuesday.sentInitial, 1, JSON.stringify(tuesday));
    const campaigns = [await world.campaignFor(ids[0]), await world.campaignFor(ids[1])];
    assert.deepEqual(campaigns.map(({ state }) => state), ['active-follow-up', 'active-follow-up']);

    // The broker answers about the first listing, or in an email of its own.
    world.clock.set(pacific('2030-01-08', '11:00'));
    if (inThread) await brokerReplies(world, campaigns[0], { body });
    else brokerWritesNewEmail(world, { body });
    const poll = await pollAt(world, pacific('2030-01-08', '11:05'));
    assert.deepEqual([poll.responded, poll.stoppedElsewhere], [1, inThread ? 1 : 2], JSON.stringify(poll));
    const elsewhere = ['stopped', 'broker_replied_elsewhere'];
    const ended = async (id) => {
      const campaign = await world.campaignFor(id);
      assert.deepEqual(await world.scheduled(campaign), []);
      return [campaign.state, campaign.reason_code];
    };
    assert.deepEqual([await ended(ids[0]), await ended(ids[1])],
      [inThread ? ['responded', 'reply_received'] : elsewhere, elsewhere]);
    // Not an opt-out: the address is not suppressed for the rest of the app.
    assert.deepEqual(await world.suppressions(), []);

    // A later Request SIM to the same broker starts nothing and says why.
    world.clock.set(pacific('2030-01-09', '07:00'));
    const third = await seedDeal(world, { opportunityId: 'opp-three', name: 'Valley Fire Protection', fitScore: 84,
      criteriaGroup: 'review' });
    const command = await ownerRequestsSim(world, third);
    assert.equal(command.enrollment.state, 'action-required', JSON.stringify(command));
    assert.deepEqual(command.notice, { code: 'broker_already_replied',
      message: "This broker has already emailed you, so the app won't email them. Write to them yourself." });
    assert.equal((await world.enrollmentFor(third)).reason_code, 'broker_already_replied');
    assert.equal(await world.campaignFor(third), undefined);
    // Nor does automatic Pursue, on a 90+ listing.
    const fourth = await seedDeal(world, { opportunityId: 'opp-four', name: 'Acme Plumbing', fitScore: 95,
      criteriaGroup: 'auto' });
    const run = await autoPursueRuns(world);
    assert.equal(run.commands, 0, JSON.stringify(run));
    assert.equal(await world.campaignFor(fourth), undefined);

    for (const at of [pacific('2030-01-09', '08:05'), pacific('2030-01-10', '08:05'), pacific('2030-01-11', '08:05'),
      pacific('2030-01-21', '08:05')]) {
      const later = await sendAt(world, at);
      assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
    }
    assert.equal(world.mailProvider.attempts.length, 2);
  };
}

/** The owner logs a communication on a listing's CRM record (POST /api/admin/crm/:id/communications). */
async function ownerLogs(world, opportunityId, input) {
  const { crm_submission_id: submissionId } = await world.campaignFor(opportunityId);
  const logged = await createManualCommunication({ submissionId, storage: world.storage, actor: OWNER,
    input: { direction: 'inbound', channel: 'email', subject: 'Re: your listing', body: "It's under LOI",
      occurred_at: world.clock.peek().toISOString(), ...input } });
  assert.equal(logged.ok, true, JSON.stringify(logged));
}

/** The owner sets a deal's stage, or what kind of reply came, in the Pursued deals tracker. */
async function ownerSaysInTracker(world, opportunityId, input) {
  const now = world.clock.peek();
  const { rows } = await listPursuedDeals({ storage: world.storage, config: world.config, role: 'admin', now });
  const said = await recordPursuitOwnerEvent({ storage: world.storage, config: world.config, opportunityId,
    kind: input.replyType ? 'reply-type' : 'stage-move', actor: OWNER, role: 'admin', now,
    input: { idempotencyKey: randomUUID(),
      expectedLatestEventId: rows.find((row) => row.opportunityId === opportunityId).latestEventId, ...input } });
  assert.equal(said.ok, true, JSON.stringify(said));
  return said;
}

/** The owner edits the broker's email on a listing's CRM record. */
async function ownerEditsBroker(world, opportunityId, brokerEmail) {
  const { crm_submission_id: id } = await world.campaignFor(opportunityId);
  const { updated_at: expected } = await world.storage.getSubmission(id);
  const edited = await updateSubmissionWorkflow(id, { broker_email: brokerEmail, expected_updated_at: expected },
    { storage: world.storage, actor: OWNER });
  assert.equal(edited?.broker_email, brokerEmail, JSON.stringify(edited));
}

/** The owner sets the diligence stage on a deal's CRM record (PATCH /api/admin/submissions/:id). */
async function ownerSetsCrmStage(world, opportunityId, stage) {
  const { id, updated_at: expected } = await linkedRecord(world, opportunityId);
  const saved = await updateSubmissionWorkflow(id, { diligence: { stage }, expected_updated_at: expected },
    { storage: world.storage, actor: OWNER });
  assert.equal(saved?.metadata?.diligence?.stage, stage, JSON.stringify(saved));
}

/** The stage the Pursued deals tracker shows for a deal. */
async function trackerStage(world, opportunityId) {
  const { rows } = await listPursuedDeals({ storage: world.storage, config: world.config, role: 'admin',
    now: world.clock.peek() });
  return rows.find((row) => row.opportunityId === opportunityId).stage;
}

/** An older Request CIM email on a listing's record; returns how mail to its Resend reply address arrives. */
async function olderCimRequest(world, opportunityId) {
  const { crm_submission_id: submissionId } = await world.campaignFor(opportunityId);
  const id = randomUUID();
  const alias = `cim-${id}@inbound.test`;
  const at = new Date(world.clock.peek().getTime() - 5 * 24 * HOUR).toISOString();
  await world.storage.upsertDealHunterCimRequest({ id, created_at: at, updated_at: at, deal_key: 'old-deal',
    opportunity_id: opportunityId, submission_id: submissionId, recipient_email: BROKER_EMAIL,
    status: 'sent', request_state: 'provider_accepted', provider_message_id: 'resend-1',
    first_requested_at: at, first_provider_accepted_at: at, reply_to_address: alias });
  let messages = 0;
  return async (fromEmail) => {
    messages += 1;
    const received = await ingestResendReceivedEmail({ storage: world.storage, configOverride: world.config,
      fetcher: async () => { throw new Error('offline'); },
      event: { id: `event-${messages}`, provider: 'resend', message_id: `inbound-${messages}`,
        subject: 'Re: CIM request', created_at: world.clock.peek().toISOString(),
        metadata: { resendEmailId: `inbound-${messages}`, fromEmail, to: [alias] } } });
    assert.equal(received.accepted, true, JSON.stringify(received));
  };
}

/** The broker answers an older Request CIM email through its Resend reply address (the signed webhook). */
async function brokerRepliesThroughResend(world, opportunityId) {
  const arrives = await olderCimRequest(world, opportunityId);
  await arrives(BROKER_EMAIL);
}

/** Each way a broker's answer is recorded outside the owner's Gmail. */
const ANSWERS_OUTSIDE_GMAIL = [
  ['a reply to an older CIM request, received through Resend', brokerRepliesThroughResend],
  ['an email the owner logs in the CRM', (world, opportunityId) =>
    ownerLogs(world, opportunityId, { fromAddress: 'Jordan Lee <Jordan.Lee+crm@BrokerFirm.test>' })],
  ['an email the owner logs in the CRM with the broker named second', (world, opportunityId) =>
    ownerLogs(world, opportunityId, { fromAddress: 'pat@seller.test, (mailto:jordan.lee@brokerfirm.test).' })],
  // The form's From is optional: without it, the email counts as from the record's broker.
  ['an email the owner logs in the CRM without its sender', (world, opportunityId) =>
    ownerLogs(world, opportunityId, { fromAddress: '' })],
  ...[['Broker replied', { stage: 'broker-replied' }], ['NDA requested', { replyType: 'nda-requested' }],
    ['SIM received', { replyType: 'sim-received' }], ['Not available', { replyType: 'not-available' }],
    ['Question', { replyType: 'question' }], ['Other', { replyType: 'other' }],
  ].map(([name, input]) => [`"${name}", said by the owner in the tracker,`, async (world, opportunityId) => {
    const said = await ownerSaysInTracker(world, opportunityId, input);
    assert.equal(said.emailsStopped, 'broker');
    // At once, not at the next reply check.
    const campaign = await world.campaignFor(opportunityId);
    assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'broker_replied_elsewhere']);
    // Setting it back changes nothing about the broker having answered.
    assert.equal((await ownerSaysInTracker(world, opportunityId, { stage: 'cim-requested' })).emailsStopped, null);
  }]),
  ['"broker-replied", set by the owner as the CRM record\'s pipeline stage,', async (world, opportunityId) => {
    const { crm_submission_id: submissionId } = await world.campaignFor(opportunityId);
    const saved = await updateAcquisitionCommandCenterRecord({ submissionId, pipelineStage: 'broker-replied',
      updatedBy: OWNER, storage: world.storage });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(await trackerStage(world, opportunityId), 'broker-replied');
  }],
];

/** An answer that never reaches the owner's Gmail ends every listing of that broker too. */
function answerOutsideGmailEndsEverything(answer) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
      criteriaGroup: 'review' });
    assert.equal((await ownerRequestsSim(world, other)).enrollment.state, 'campaign-created');
    world.clock.set(pacific('2030-01-07', '12:00'));
    await answer(world, opportunityId);

    // Request SIM on another listing of theirs starts nothing.
    const third = await seedDeal(world, { opportunityId: 'opp-third', name: 'Valley Fire Protection', fitScore: 84,
      criteriaGroup: 'review' });
    assert.equal((await ownerRequestsSim(world, third)).notice?.code, 'broker_already_replied');
    assert.equal(await world.campaignFor(third), undefined);

    await nothingGoesOut(world, ['2030-01-08', '2030-01-09', '2030-01-10']);
    for (const id of [opportunityId, other]) {
      const campaign = await world.campaignFor(id);
      assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'broker_replied_elsewhere']);
      assert.deepEqual(await world.scheduled(campaign), []);
    }
  };
}

/** Request SIM on another listing of the broker who answered starts nothing, and nothing goes out. */
async function answeredBrokerStaysStopped(world, days) {
  const another = await seedDeal(world, { opportunityId: 'opp-another', name: 'Valley Fire Protection', fitScore: 84,
    criteriaGroup: 'review' });
  assert.equal((await ownerRequestsSim(world, another)).notice?.code, 'broker_already_replied');
  assert.equal(await world.campaignFor(another), undefined);
  await nothingGoesOut(world, days);
}

/** Once an answer stopped a campaign, deleting the CRM record it was logged on frees no one. */
async function stopOutlivesItsRecord(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  // Another CRM record of the same broker, tied to no campaign, so it can be deleted.
  const { crm_submission_id: linked } = await world.campaignFor(opportunityId);
  const at = world.clock.peek().toISOString();
  const record = { ...await world.storage.getSubmission(linked), id: randomUUID(), created_at: at, updated_at: at,
    source: 'contact-form', deal_hunter_opportunity_id: null, metadata: {} };
  await world.storage.insertSubmission(record);
  const logged = await createManualCommunication({ submissionId: record.id, storage: world.storage, actor: OWNER,
    input: { direction: 'inbound', channel: 'email', subject: 'Re: your listing', body: "It's under LOI",
      fromAddress: BROKER_EMAIL, occurred_at: at } });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  await nothingGoesOut(world, ['2030-01-08']);
  const campaign = await world.campaignFor(opportunityId);
  assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'broker_replied_elsewhere']);

  await world.storage.deleteSubmission(record.id);
  assert.deepEqual(await world.all("SELECT id FROM crm_communications WHERE direction = 'inbound'"), []);
  await answeredBrokerStaysStopped(world, ['2030-01-09', '2030-01-10']);
}

/**
 * An email logged without its sender is from who the record's broker was then. Editing the record
 * later neither frees that broker nor blocks the new one, who never wrote.
 */
async function loggedSenderOutlivesBrokerEdit(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  // Nothing of theirs is running when the email is logged, so no stop remembers it.
  await ownerStops(world, opportunityId);
  await ownerLogs(world, opportunityId, { fromAddress: '' });
  await ownerEditsBroker(world, opportunityId, 'kim@otherfirm.test');
  await answeredBrokerStaysStopped(world, ['2030-01-08']);
  const kims = await seedDeal(world, { opportunityId: 'opp-kim', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review', brokerEmail: 'kim@otherfirm.test' });
  assert.equal((await ownerRequestsSim(world, kims)).enrollment.state, 'campaign-created');
  assert.equal((await sendAt(world, pacific('2030-01-09', '08:05'))).sentInitial, 1);
}

/** The owner closing one deal in the tracker ends that deal's emails at once, and no others. */
function trackerEndsItsOwnDeal(stage) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
      criteriaGroup: 'review' });
    assert.equal((await ownerRequestsSim(world, other)).enrollment.state, 'campaign-created');
    world.clock.set(pacific('2030-01-07', '12:00'));
    const said = await ownerSaysInTracker(world, opportunityId, { stage });
    assert.equal(said.emailsStopped, 'deal');
    assert.equal(said.row.release.canStop, false);
    const ended = async () => {
      const campaign = await world.campaignFor(opportunityId);
      assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'campaign_stopped']);
      assert.deepEqual(await world.scheduled(campaign), []);
    };
    await ended();

    // The broker's other deal goes on: its first email the next day, then two follow-ups.
    assert.equal((await sendAt(world, pacific('2030-01-08', '08:05'))).sentInitial, 1);
    // Moved back, a stopped campaign stays stopped.
    assert.equal((await ownerSaysInTracker(world, opportunityId, { stage: 'cim-requested' })).emailsStopped, null);
    await ended();
    const { gmail_thread_id: thread } = await world.conversation((await world.campaignFor(opportunityId)).conversation_id);
    for (const day of ['2030-01-09', '2030-01-10', '2030-01-11', '2030-01-14']) await sendAt(world, pacific(day, '08:05'));
    assert.equal(world.mailProvider.sent.filter((message) => message.threadId === thread).length, 1);
    assert.equal(world.mailProvider.sent.length, 4);
  };
}

/** The owner closing one deal on its CRM record ends that deal's emails before the next one, and no others. */
function crmStageEndsItsOwnDeal({ stage, firstEmailSent }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent });
    world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
    await ownerSetsCrmStage(world, opportunityId, stage);
    assert.equal(await trackerStage(world, opportunityId), stage);
    await nothingGoesOut(world, firstEmailSent ? ['2030-01-08', '2030-01-09'] : ['2030-01-07', '2030-01-08']);
    const campaign = await world.campaignFor(opportunityId);
    assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'campaign_stopped']);
    assert.deepEqual(await world.scheduled(campaign), []);

    const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
      criteriaGroup: 'review' });
    assert.equal((await ownerRequestsSim(world, other)).enrollment.state, 'campaign-created');
    assert.equal((await sendAt(world, pacific('2030-01-10', '08:05'))).sentInitial, 1);
  };
}

/** Moved back to "SIM requested" in the tracker, the newer word, before a check stopped it, the deal goes on. */
async function crmStageMovedBackGoesOn(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  await ownerSetsCrmStage(world, opportunityId, 'passed');
  world.clock.set(pacific('2030-01-07', '12:01'));
  assert.equal((await ownerSaysInTracker(world, opportunityId, { stage: 'cim-requested' })).emailsStopped, null);
  assert.equal(await trackerStage(world, opportunityId), 'cim-requested');
  assert.equal((await sendAt(world, pacific('2030-01-09', '08:05'))).sentFollowUps, 1);
  // Passed again on the record, now the newest word.
  await ownerSetsCrmStage(world, opportunityId, 'nda-sent');
  assert.equal(await trackerStage(world, opportunityId), 'nda-sent');
  await nothingGoesOut(world, ['2030-01-11', '2030-01-14']);
}

/**
 * A pursued deal whose CRM record exists but whose campaign doesn't yet: the records couldn't be read
 * in full when the owner pressed Request SIM, so the request waits.
 */
async function waitingDeal(world, deal) {
  const opportunityId = await seedDeal(world, { name: 'Harbor Electric', fitScore: 85, criteriaGroup: 'review', ...deal });
  const read = world.storage.readPursuitCrmMatchAuthorityFingerprint;
  world.storage.readPursuitCrmMatchAuthorityFingerprint = async () => null;
  assert.equal((await ownerRequestsSim(world, opportunityId)).enrollment.state, 'waiting-on-eligibility');
  world.storage.readPursuitCrmMatchAuthorityFingerprint = read;
  assert.equal(await world.campaignFor(opportunityId), undefined);
  return opportunityId;
}

/** The CRM record a listing is linked to. */
async function linkedRecord(world, opportunityId) {
  const { primary_submission_id: id } = await world.storage.getCurrentDealHunterOpportunity(opportunityId);
  return world.storage.getSubmission(id);
}

/** The owner stops a deal's campaign by hand (Stop SIM requests). */
async function ownerStops(world, opportunityId) {
  const { id, row_version: rowVersion, terminal_revision: terminalRevision } = await world.campaignFor(opportunityId);
  assert.equal((await stopPursueCimCampaign({ storage: world.storage, opportunityId, campaignId: id,
    expectedRowVersion: Number(rowVersion), expectedTerminalRevision: Number(terminalRevision),
    idempotencyKey: randomUUID(), actor: OWNER, now: world.clock.peek().toISOString() })).ok, true);
}

/** "Broker replied" on a deal that has neither a campaign nor a CRM record counts for the listing's broker. */
async function brokerRepliedOnADealNeverStarted(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  const deal = await seedDeal(world, { opportunityId: 'opp-no-campaign', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review' });
  // Nothing says where the listing is, so its time zone is unknown and nothing starts.
  await world.run("UPDATE deal_hunter_opportunity_scores SET state = '' WHERE opportunity_id = ?", deal);
  await world.run("UPDATE deal_hunter_opportunities SET canonical_location = '' WHERE opportunity_id = ?", deal);
  assert.equal((await ownerRequestsSim(world, deal)).enrollment.state, 'action-required');
  assert.equal(await world.campaignFor(deal), undefined);
  assert.equal((await world.storage.getCurrentDealHunterOpportunity(deal)).primary_submission_id, null);

  assert.equal((await ownerSaysInTracker(world, deal, { stage: 'broker-replied' })).emailsStopped, 'broker');
  const campaign = await world.campaignFor(opportunityId);
  assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'broker_replied_elsewhere']);
  await answeredBrokerStaysStopped(world, ['2030-01-09', '2030-01-10']);
}

/** Without a campaign the listing still names its broker, whatever becomes of the CRM record. */
function brokerRepliedOutlivesTheRecord(change) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    const deal = await waitingDeal(world, { opportunityId: 'opp-no-campaign' });
    // Nothing of theirs is running, so no stopped campaign remembers the answer.
    await ownerStops(world, opportunityId);
    assert.equal((await ownerSaysInTracker(world, deal, { stage: 'broker-replied' })).emailsStopped, 'broker');
    await change(world, (await linkedRecord(world, deal)).id);
    await answeredBrokerStaysStopped(world, ['2030-01-08', '2030-01-09']);
  };
}

/** With two addresses known and no email sent to either, "Broker replied" counts for both. */
async function brokerRepliedCountsForBothAddresses(t, createBackend) {
  const { world } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  const deal = await waitingDeal(world, { opportunityId: 'opp-no-campaign', brokerEmail: 'kim@otherfirm.test' });
  const { id, updated_at: expected } = await linkedRecord(world, deal);
  assert.ok(await updateSubmissionWorkflow(id, { broker_email: 'pat@thirdfirm.test', expected_updated_at: expected },
    { storage: world.storage, actor: OWNER }));
  assert.equal((await ownerSaysInTracker(world, deal, { stage: 'broker-replied' })).emailsStopped, 'broker');
  for (const [opportunityId, brokerEmail] of [['opp-kim', 'kim@otherfirm.test'], ['opp-pat', 'pat@thirdfirm.test']]) {
    await seedDeal(world, { opportunityId, name: `Next ${opportunityId}`, fitScore: 84, criteriaGroup: 'review', brokerEmail });
    assert.equal((await ownerRequestsSim(world, opportunityId)).notice?.code, 'broker_already_replied');
  }
  // No one else: the first broker's follow-up goes out.
  assert.equal((await sendAt(world, pacific('2030-01-09', '08:05'))).sentFollowUps, 1);
}

/** A deal whose broker no one knows stops nothing, and the tracker is told so. */
async function brokerRepliedWithNoAddress(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  const deal = await seedDeal(world, { opportunityId: 'opp-nobody', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review', brokerEmail: null });
  assert.equal((await ownerRequestsSim(world, deal)).enrollment.state, 'action-required');
  assert.equal((await ownerSaysInTracker(world, deal, { stage: 'broker-replied' })).emailsStopped, 'unmatched');
  assert.equal((await world.campaignFor(opportunityId)).state, 'active-follow-up');
  assert.equal((await sendAt(world, pacific('2030-01-09', '08:05'))).sentFollowUps, 1);
}

/** Request SIM on a waiting deal the owner has closed since is refused, and works again once reopened. */
function requestSimRefusedOnAClosedDeal({ close, reopen, says }) {
  return async (t, createBackend) => {
    const { world } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    const deal = await waitingDeal(world, { opportunityId: 'opp-closed', brokerEmail: 'kim@otherfirm.test' });
    await close(world, deal);
    await rescored(world, deal);
    const { ok, status, code, error } = await ownerPresses(world, deal, 'pursue');
    assert.deepEqual({ ok, status, code }, { ok: false, status: 409, code: 'deal_closed' });
    // Nor does the refused press approve the new score.
    assert.equal(scoreChangedSinceReview(await world.storage.getDealHunterOpportunityScore(deal)), true);
    assert.equal(error, says);
    // The re-check after a Sheet sync doesn't start it either, and it stays ready for later.
    assert.deepEqual(await reevaluateWaitingPursuitEnrollments({ storage: world.storage, now: world.clock.peek() }),
      { enrolled: 0, stillWaiting: 1, actionRequired: 0 });
    assert.equal(await world.campaignFor(deal), undefined);
    assert.equal((await sendAt(world, pacific('2030-01-08', '08:05'))).sentInitial, 0);

    world.clock.set(pacific('2030-01-08', '12:00'));
    await reopen(world, deal);
    assert.equal((await ownerRequestsSim(world, deal)).enrollment.state, 'campaign-created');
    assert.equal((await sendAt(world, pacific('2030-01-09', '08:05'))).sentInitial, 1);
    assert.equal((await world.campaignFor(deal)).state, 'active-follow-up');
  };
}

/** When the owner's word on a waiting deal was the broker's answer, Request SIM says so instead. */
function requestSimNamesTheBrokersAnswer(input) {
  return async (t, createBackend) => {
    const { world } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    const deal = await waitingDeal(world, { opportunityId: 'opp-closed', brokerEmail: 'kim@otherfirm.test' });
    await ownerSaysInTracker(world, deal, input);
    const { enrollment, notice } = await ownerRequestsSim(world, deal);
    assert.deepEqual([enrollment.state, notice?.code], ['action-required', 'broker_already_replied']);
    assert.equal(await world.campaignFor(deal), undefined);
  };
}

/** Request SIM is newer than a stage already on the CRM record, so the deal's emails go out. */
async function requestSimOutranksAnOlderCrmStage(t, createBackend) {
  const { world, opportunityId: first } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  const deal = await waitingDeal(world, { opportunityId: 'opp-earlier', brokerEmail: 'kim@otherfirm.test' });
  await ownerSetsCrmStage(world, deal, 'passed');
  world.clock.set(pacific('2030-01-07', '12:00'));
  assert.equal((await ownerPresses(world, deal, 'watch')).ok, true);
  world.clock.set(pacific('2030-01-07', '12:30'));
  assert.equal((await ownerRequestsSim(world, deal)).enrollment.state, 'campaign-created');
  await sendAt(world, pacific('2030-01-08', '08:05'));
  await sendAt(world, pacific('2030-01-10', '08:05'));
  const campaign = await world.campaignFor(deal);
  assert.equal(campaign.state, 'active-follow-up');
  const { gmail_thread_id: thread } = await world.conversation(campaign.conversation_id);
  assert.equal(world.mailProvider.sent.filter((message) => message.threadId === thread).length, 2);
  assert.equal((await world.campaignFor(first)).state, 'active-follow-up');
}

/**
 * Automatic Pursue never starts a deal whose CRM record is already past "SIM requested", however old
 * that stage is. The owner's own press is newer, so it does.
 */
async function autoPursueLeavesAnAdvancedDealAlone(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  await ownerTurnsSendingOn(world);
  await ownerActivatesAutoPursue(world);
  const pipeline = (pipelineStage) => async (deal) => {
    const { id: submissionId } = await linkedRecord(world, deal);
    const saved = await updateAcquisitionCommandCenterRecord({ submissionId, pipelineStage, updatedBy: OWNER,
      storage: world.storage });
    assert.equal(saved.ok, true, JSON.stringify(saved));
  };
  const past = [(deal) => ownerSetsCrmStage(world, deal, 'passed'), (deal) => ownerSetsCrmStage(world, deal, 'nda-sent'),
    pipeline('broker-replied'), pipeline('diligence')];
  const deals = [];
  for (const [index, setStage] of [...past, pipeline('cim-requested')].entries()) {
    const deal = await seedDeal(world, { opportunityId: `opp-crm-${index}`, name: `Acme Plumbing ${index}`, fitScore: 93,
      criteriaGroup: 'auto', brokerEmail: `pat@firm${index}.test` });
    await ensureDealHunterSubmissionForCim(world.storage, { opportunityId: deal, dealKey: `deal-${deal}`,
      name: `Acme Plumbing ${index}`, listingUrl: `https://broker.example/${deal}`, location: 'Sacramento, CA',
      sourceId: 'sheet-0', sourceName: 'Synthetic Sheet', sourceMode: 'canonical', id: `row-${deal}`, score: 93,
      brokerName: 'Pat', brokerEmail: `pat@firm${index}.test`, listingAliases: [], dealKeyAliases: [] }, OWNER);
    await setStage(deal);
    deals.push(deal);
  }

  world.clock.set(pacific('2030-01-07', '06:45'));
  const run = await autoPursueRuns(world);
  assert.deepEqual(run.skipped.filter((item) => deals.includes(item.opportunityId)),
    deals.slice(0, past.length).map((opportunityId) => ({ opportunityId, reason: 'crm_stage_advanced' })));
  assert.equal(run.commands, 1, JSON.stringify(run));
  for (const deal of deals.slice(0, past.length)) assert.equal(await world.decisionFor(deal), undefined);
  assert.equal((await world.decisionFor(deals.at(-1))).actor, 'automation-auto-pursue');

  assert.equal((await ownerRequestsSim(world, deals[0])).enrollment.state, 'campaign-created');
}

/**
 * The owner's own message to an older CIM request's reply address is not the broker's answer. The
 * next one there is, whatever address it comes from.
 */
async function ownMessageIsNoAnswer(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review' });
  await ownerRequestsSim(world, other);
  world.clock.set(pacific('2030-01-07', '12:00'));
  const arrives = await olderCimRequest(world, opportunityId);
  await arrives(`Owner <${SENDER.replace('@', '+listings@').toUpperCase()}>`);
  // The older request's own follow-ups still stop.
  const [request] = await world.all('SELECT request_state, next_follow_up_at FROM deal_hunter_cim_requests');
  assert.deepEqual([request.request_state, request.next_follow_up_at], ['responded', null]);
  assert.equal((await sendAt(world, pacific('2030-01-08', '08:05'))).sentInitial, 1);
  assert.equal((await world.campaignFor(other)).state, 'active-follow-up');

  await arrives('assistant@elsewhere.test');
  await answeredBrokerStaysStopped(world, ['2030-01-09', '2030-01-10']);
  for (const id of [opportunityId, other]) {
    const campaign = await world.campaignFor(id);
    assert.deepEqual([campaign.state, campaign.reason_code], ['stopped', 'broker_replied_elsewhere']);
  }
}

/** A logged phone call is not an email: it holds the listing it is logged on, and no other. */
async function loggedCallHoldsItsOwnListing(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
    criteriaGroup: 'review' });
  await ownerRequestsSim(world, other);
  world.clock.set(pacific('2030-01-07', '12:00'));
  await ownerLogs(world, opportunityId, { channel: 'phone', fromAddress: BROKER_EMAIL });
  const tuesday = await sendAt(world, pacific('2030-01-08', '08:05'));
  assert.equal(tuesday.sentInitial, 1, JSON.stringify(tuesday));
  for (const day of ['2030-01-09', '2030-01-10', '2030-01-11']) await sendAt(world, pacific(day, '08:05'));
  assert.deepEqual(await shownHold(world, opportunityId), ['contact-logged']);
  assert.deepEqual(await shownHold(world, other), []);
  assert.deepEqual((await Promise.all([opportunityId, other].map((id) => world.campaignFor(id))))
    .map(({ state }) => state), ['active-follow-up', 'active-follow-up']);
  const names = world.mailProvider.sent.map(({ subject }) => subject);
  assert.equal(names.filter((subject) => subject.includes('Acme Plumbing')).length, 1, JSON.stringify(names));
  assert.equal(names.filter((subject) => subject.includes('Harbor Electric')).length, 2, JSON.stringify(names));
}

/**
 * Changing the Gmail signature after approval pauses sending until the owner approves it again:
 * the sender reads the signature from Gmail at the start of every slot.
 */
async function wordingChangePauses(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  const campaign = await autoPursuedAndSent(world);
  const initialText = world.mailProvider.sent[0].text;
  assert.match(initialText, /\n\nBest,\nPat Example\nExample Holdings LLC\npat@example\.com$/);
  assert.doesNotMatch(initialText, /reply "stop"|Uckele Group/);

  // The owner changes their title in their Gmail signature after the wording was approved.
  world.clock.set(pacific('2030-01-08', '12:00'));
  world.mailProvider.setSignature('<div dir="ltr"><b>Pat Example</b><br>Managing Partner<br>'
    + '<a href="mailto:pat@example.com">pat@example.com</a></div>');
  // Nothing has read it from Gmail yet.
  assert.deepEqual((await world.readiness()).reasons, []);

  // Follow-up 1 is due Wednesday 08:00: the sender reads the new signature first, then stops
  // before touching the follow-up.
  for (const at of [pacific('2030-01-09', '08:00'), pacific('2030-01-09', '08:15')]) {
    const paused = await sendAt(world, at);
    assert.equal(paused.stoppedFor, 'not_ready', JSON.stringify(paused));
    assert.deepEqual(paused.notReadyReasons, ['wording_not_approved']);
    assert.equal(paused.sentFollowUps, 0);
  }
  assert.equal(world.mailProvider.attempts.length, 1);
  assert.equal(await world.count('deal_hunter_cim_transmissions'), 1);
  assert.equal((await world.campaignFor('opp-auto')).state, 'active-follow-up');
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-1', pacific('2030-01-09', '08:00')]]);

  // The owner approves the new wording; the next run sends follow-up 1 with it, the same day.
  world.clock.set(pacific('2030-01-09', '09:00'));
  await world.control('wording_approval', true);
  const resumed = await sendAt(world, pacific('2030-01-09', '09:15'));
  assert.equal(resumed.sentFollowUps, 1, JSON.stringify(resumed));
  const [initial, followUp] = world.mailProvider.sent;
  const copy = await expectedEmail(world, { kind: 'follow-up', followUpNumber: 1, name: 'Acme Plumbing' });
  assert.deepEqual([followUp.text, followUp.threadId], [copy.text, initial.threadId]);
  assert.match(followUp.text, /\n\nBest,\nPat Example\nManaging Partner\npat@example\.com$/);
  assert.match(followUp.html, /<p>Best,<\/p>\n<div><div dir="ltr"><b>Pat Example<\/b><br>Managing Partner<br>/);
}

/** Live sending off mid-campaign holds the next follow-up; on again sends it. */
async function liveSendingOffAndOn(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  const campaign = await autoPursuedAndSent(world);
  const first = await sendAt(world, pacific('2030-01-09', '08:00'));
  assert.equal(first.sentFollowUps, 1, JSON.stringify(first));

  // The owner turns Live sending off in Operations; the capability chain is withdrawn.
  world.clock.set(pacific('2030-01-10', '10:00'));
  const off = await world.control('live_sending', false);
  assert.deepEqual([off.enabled, off.capabilitiesInSync], [false, true]);
  assert.equal(await world.count('deal_hunter_cim_capability_activations', "status = 'current'"), 0);

  // Follow-up 2 is due Friday 08:00 and does not go out.
  for (const at of [pacific('2030-01-11', '08:00'), pacific('2030-01-11', '08:15')]) {
    const run = await sendAt(world, at);
    assert.equal(run.stoppedFor, 'not_ready', JSON.stringify(run));
    assert.deepEqual(run.notReadyReasons, ['live_sending_off']);
    assert.equal(run.sentFollowUps, 0);
  }
  assert.equal(world.mailProvider.attempts.length, 2);
  assert.equal((await world.campaignFor('opp-auto')).state, 'active-follow-up');
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-2', pacific('2030-01-11', '08:00')]]);

  // On again: the next run sends follow-up 2 in the same thread.
  world.clock.set(pacific('2030-01-11', '09:00'));
  const on = await world.control('live_sending', true);
  assert.deepEqual([on.enabled, on.capabilitiesInSync], [true, true]);
  const resumed = await sendAt(world, pacific('2030-01-11', '09:15'));
  assert.equal(resumed.sentFollowUps, 1, JSON.stringify(resumed));
  const [initial, , followUp2] = world.mailProvider.sent;
  const copy = await expectedEmail(world, { kind: 'follow-up', followUpNumber: 2, name: 'Acme Plumbing' });
  assert.deepEqual([followUp2.text, followUp2.threadId, followUp2.inReplyTo],
    [copy.text, initial.threadId, initial.rfcMessageId]);
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-3', pacific('2030-01-15', '08:00')]]);
}

/**
 * Google's OAuth endpoints for the owner's Connect Gmail and Disconnect clicks: the token
 * exchange grants both scopes and the profile reports the fake mailbox's current historyId,
 * as Google's profile does.
 */
function fakeGoogle(world) {
  return async (url) => {
    let body = {};
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      body = { access_token: 'e2e-access', refresh_token: 'e2e-refresh', scope: SCOPES.join(' ') };
    } else if (url.endsWith('/users/me/profile')) {
      const { nextCheckpoint } = await world.mailProvider.listThreadChanges({ checkpoint: '0', threadIds: [] });
      body = { emailAddress: SENDER, historyId: nextCheckpoint };
    }
    return { ok: true, json: async () => body };
  };
}

function connectConfig(world) {
  const config = world.config;
  return { ...config, dealHunter: { ...config.dealHunter,
    gmail: { ...config.dealHunter.gmail, tokenKey: Buffer.alloc(32, 7).toString('base64') } } };
}

/** A broker reply that arrives while Gmail is disconnected is applied after the owner reconnects. */
async function reconnectKeepsReplies(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  const campaign = await autoPursuedAndSent(world);
  const config = connectConfig(world);
  const fetcher = fakeGoogle(world);

  // The owner clicks Disconnect; the mailbox reads as not connected until they reconnect.
  world.clock.set(pacific('2030-01-07', '10:00'));
  await disconnectGmail({ storage: world.storage, config, actor: OWNER, now: world.clock.peek(), fetcher });
  world.mailProvider.setReadinessReasons(['gmail_not_connected']);

  // The broker replies during the gap; the poller cannot read the mailbox.
  world.clock.set(pacific('2030-01-07', '11:00'));
  await brokerReplies(world, campaign, { body: 'Happy to help. NDA attached.' });
  const gap = await pollAt(world, pacific('2030-01-07', '11:05'));
  assert.equal(gap.stoppedFor, 'gmail_not_connected', JSON.stringify(gap));

  // Follow-up 1 falls due while disconnected: nothing is sent.
  const due = await sendAt(world, pacific('2030-01-09', '08:00'));
  assert.equal(due.stoppedFor, 'not_ready', JSON.stringify(due));
  assert.equal(world.mailProvider.sent.length, 1);

  // The owner reconnects the same mailbox. Google's current historyId is already past the reply.
  world.clock.set(pacific('2030-01-09', '09:00'));
  const { state } = buildGmailConnectUrl({ config, actor: OWNER, now: world.clock.peek() });
  await completeGmailConnect({ storage: world.storage, config, code: 'e2e-code', state, actor: OWNER,
    now: world.clock.peek(), fetcher });
  world.mailProvider.setReadinessReasons([]);
  assert.deepEqual((await world.readiness()).reasons, []);

  // The next poll still reads the reply and stops the campaign before any follow-up.
  const poll = await pollAt(world, pacific('2030-01-09', '09:05'));
  assert.equal(poll.responded, 1, JSON.stringify(poll));
  const stopped = await world.campaignFor('opp-auto');
  assert.deepEqual([stopped.state, stopped.reason_code], ['responded', 'reply_received']);
  assert.deepEqual(await world.scheduled(stopped), []);
  for (const at of [pacific('2030-01-09', '09:10'), pacific('2030-01-11', '08:00')]) {
    const later = await sendAt(world, at);
    assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
  }
  assert.equal(world.mailProvider.sent.length, 1);
  assert.equal(world.mailProvider.attempts.length, 1);
}

const TEST_INBOX = 'owner.test-inbox@example.test';

/**
 * The owner's controlled test (runbook Part C, step 5): controlled-mailbox-v1 sending through
 * Gmail with exactly one allowed recipient, the owner's test inbox.
 */
function controlledTestConfig() {
  const base = gmailConfig();
  return { ...base, dealHunter: { ...base.dealHunter, cimProvider: {
    enabled: true, profile: CONTROLLED_CIM_MAILBOX_PROFILE, mode: 'controlled-mailbox', provider: 'gmail',
    gmailSenderAddress: SENDER, resendApiKey: '', resendFromEmail: '', resendReplyTo: '',
    resendInboundDomain: '', emailWebhookSecret: '', reconciliationApiKey: '',
    allowedRecipients: [TEST_INBOX] } } };
}

/**
 * Runbook step 5 from the Inbox: a dedicated test listing (a Sheet row in a state the app
 * sends to) whose only broker email is the test inbox → Request SIM → the initial → a
 * threaded follow-up two business days later → a reply from the test inbox stops it.
 */
async function controlledTestFromInbox(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START, config: controlledTestConfig() });
  await ownerTurnsSendingOn(world);
  const id = await seedDeal(world, { opportunityId: 'opp-controlled-test', name: 'Uckele Test Listing',
    fitScore: 80, criteriaGroup: 'review', brokerEmail: TEST_INBOX });

  // Request SIM on the test listing: its one broker email is the test inbox, its state is CA.
  world.clock.set(pacific('2030-01-07', '09:00'));
  const command = await ownerRequestsSim(world, id);
  assert.equal(command.enrollment.state, 'campaign-created', JSON.stringify(command.enrollment));
  let campaign = await world.campaignFor(id);
  assert.deepEqual([campaign.state, campaign.permission_version], ['initial-pending', 'listing-broker-inquiry-v1']);

  // The next sender run in the window sends the initial, under the controlled test profile.
  const first = await sendAt(world, pacific('2030-01-07', '09:15'));
  assert.equal(first.sentInitial, 1, JSON.stringify(first));
  const [initial] = world.mailProvider.sent;
  assert.deepEqual([initial.to, initial.from], [TEST_INBOX, { name: SENDER_SETTINGS.name, address: SENDER }]);
  assert.deepEqual(new Set((await world.all(`SELECT provider_profile FROM deal_hunter_cim_live_provider_authorizations`))
    .map((row) => row.provider_profile)), new Set([CONTROLLED_CIM_MAILBOX_PROFILE]));

  // Two business days later at 08:00 the follow-up goes out in the same thread.
  const early = await sendAt(world, pacific('2030-01-08', '16:00'));
  assert.equal(early.sentFollowUps, 0, JSON.stringify(early));
  const due = await sendAt(world, pacific('2030-01-09', '08:00'));
  assert.equal(due.sentFollowUps, 1, JSON.stringify(due));
  const followUp = world.mailProvider.sent[1];
  assert.deepEqual([followUp.to, followUp.threadId, followUp.inReplyTo],
    [TEST_INBOX, initial.threadId, initial.rfcMessageId]);

  // The owner replies from the test inbox; the next reply check stops the campaign.
  world.clock.set(pacific('2030-01-09', '10:00'));
  await brokerReplies(world, campaign, { body: 'Test reply from my inbox.',
    from: `Owner Test <${TEST_INBOX}>` });
  const poll = await pollAt(world, pacific('2030-01-09', '10:05'));
  assert.equal(poll.responded, 1, JSON.stringify(poll));
  campaign = await world.campaignFor(id);
  assert.deepEqual([campaign.state, campaign.reason_code], ['responded', 'reply_received']);
  for (const at of [pacific('2030-01-11', '08:00'), pacific('2030-01-15', '08:00')]) {
    const later = await sendAt(world, at);
    assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
  }
  assert.equal(world.mailProvider.sent.length, 2);
  assert.equal(world.mailProvider.attempts.length, 2);
}

/** The world's config with the SIM vault in a temporary directory removed after the test; the
 *  disk reserve reads the missing SQLite file as 0 bytes. */
function vaultConfig(t, world) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-pursued-e2e-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { ...world.config,
    secureDocuments: { storageDir: path.join(directory, 'secure-documents') },
    storage: { sqlitePath: path.join(directory, 'absent.sqlite') } };
}

/** The owner uploads a small SIM PDF for the deal (the service behind the streaming route). */
function uploadSim(world, config, opportunityId) {
  const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(2048, 0x20), Buffer.from('%%EOF\n')]);
  return receivePursuitSimUpload({ storage: world.storage, config,
    request: Object.assign(Readable.from([pdfBytes]), { headers: {} }), opportunityId,
    headers: { idempotencyKey: randomUUID(), fileName: 'Acme-SIM.pdf', contentLength: pdfBytes.length,
      acknowledgedReplyId: null },
    actor: OWNER, role: 'admin', diskStats: async () => ({ bavail: 2 ** 30, bsize: 4096 }),
    now: world.clock.peek() });
}

/**
 * The Pursued deals tracker (spec 2026-11-04) end to end: a broker reply lands in Needs Your
 * Action, the owner marks it an NDA request and uploads the SIM, and not one email goes out after
 * the initial. The tracker's writes never reach the mail provider, the sender or the poller.
 * The broker reply already ended the campaign, so its no-send proof is the sent-count check
 * before the send windows; the live-campaign scenario below proves the send windows stay quiet.
 */
async function pursuedDealSendsNothing(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  const campaign = await autoPursuedAndSent(world);
  const opportunityId = campaign.opportunity_id;
  const sentAfterInitial = world.mailProvider.sent.length;
  assert.equal(sentAfterInitial, 1);

  const config = vaultConfig(t, world);
  const rowOf = async () => {
    const page = await listPursuedDeals({ storage: world.storage, config, role: 'admin', now: world.clock.peek() });
    assert.equal(page.ok, true, JSON.stringify(page));
    return page.rows.find((row) => row.opportunityId === opportunityId);
  };

  // The broker answers; the next reply check puts the deal at the top of Needs Your Action.
  world.clock.set(pacific('2030-01-07', '10:00'));
  const reply = await brokerReplies(world, campaign, { body: 'Happy to share. Please sign the attached NDA first.' });
  assert.ok(reply);
  const poll = await pollAt(world, pacific('2030-01-07', '10:05'));
  assert.equal(poll.responded, 1, JSON.stringify(poll));
  const page = await listPursuedDeals({ storage: world.storage, config, role: 'admin', now: world.clock.peek() });
  assert.equal(page.rows[0].opportunityId, opportunityId);
  assert.equal(page.rows[0].needsAction.reason, 'reply');
  assert.equal(page.counts.needsAction, 1);

  // The owner marks the reply an NDA request: the stage is NDA and the row stops needing action.
  const nda = await recordPursuitOwnerEvent({ storage: world.storage, config, opportunityId, kind: 'reply-type',
    input: { idempotencyKey: randomUUID(), replyType: 'nda-requested',
      expectedLatestEventId: page.rows[0].latestEventId, acknowledgedReplyId: page.rows[0].needsAction.replyId },
    actor: OWNER, role: 'admin', now: world.clock.peek() });
  assert.equal(nda.ok, true, JSON.stringify(nda));
  let row = await rowOf();
  assert.deepEqual([row.stage, row.needsAction], ['nda-sent', null]);

  // The owner uploads the SIM: SIM received. The broker's reply already ended the campaign
  // (`responded` is terminal), so the existing materials convergence has nothing left to move;
  // only a still-live campaign goes to `materials-received` (covered in test/httpPursuedDeals.test.js).
  world.clock.set(pacific('2030-01-07', '11:00'));
  const upload = await uploadSim(world, config, opportunityId);
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  row = await rowOf();
  assert.equal(row.stage, 'cim-received');
  assert.equal(row.simDocuments.length, 1);
  const ended = await world.campaignFor(opportunityId);
  assert.deepEqual([ended.state, ended.reason_code], ['responded', 'reply_received']);

  // Nothing was sent: not by the tracker's writes, and not by the sender on the days follow-ups were due.
  assert.equal(world.mailProvider.sent.length, sentAfterInitial);
  for (const at of [pacific('2030-01-09', '08:05'), pacific('2030-01-14', '08:05')]) {
    const later = await sendAt(world, at);
    assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
    assert.equal(world.mailProvider.sent.length, sentAfterInitial);
  }
  assert.equal(world.mailProvider.attempts.length, sentAfterInitial);
}

/**
 * The upload on a LIVE campaign: no broker reply, so the SIM intake itself converges the campaign
 * on materials-received and cancels its scheduled touches. Follow-up 1 was due 2030-01-09 08:00,
 * so the sender windows at 2030-01-09 08:05 and 2030-01-14 08:05 are exactly when follow-ups would
 * otherwise have gone out; nothing is sent in either.
 */
async function pursuedDealLiveCampaignSimUpload(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  let campaign = await autoPursuedAndSent(world);
  const opportunityId = campaign.opportunity_id;
  const config = vaultConfig(t, world);
  assert.equal(campaign.state, 'active-follow-up');
  assert.deepEqual(await world.scheduled(campaign), [['follow-up-1', pacific('2030-01-09', '08:00')]]);
  const sentAfterInitial = world.mailProvider.sent.length;
  const attemptsAfterInitial = world.mailProvider.attempts.length;
  assert.deepEqual([sentAfterInitial, attemptsAfterInitial], [1, 1]);

  world.clock.set(pacific('2030-01-07', '11:00'));
  const upload = await uploadSim(world, config, opportunityId);
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  assert.equal(upload.body.stoppedFollowUps, true);
  assert.equal(upload.body.row.stage, 'cim-received');
  campaign = await world.campaignFor(opportunityId);
  assert.equal(campaign.state, 'materials-received');
  assert.deepEqual(await world.scheduled(campaign), []);

  for (const at of [pacific('2030-01-09', '08:05'), pacific('2030-01-14', '08:05')]) {
    const later = await sendAt(world, at);
    assert.deepEqual([later.sentInitial, later.sentFollowUps], [0, 0], JSON.stringify(later));
    assert.equal(world.mailProvider.sent.length, sentAfterInitial);
    assert.equal(world.mailProvider.attempts.length, attemptsAfterInitial);
  }
}

/** The owner sets a deal's priority or marks it reviewed in Operations (POST …/triage/:id/decision). */
export async function ownerDecides(world, opportunityId, decision) {
  const result = await setTriageOperatorDecision({ opportunityId, ...decision, actor: OWNER,
    storage: world.storage, getCachedSourceHealth: getSourceHealth });
  assert.equal(result.ok, true, JSON.stringify(result));
}

/** What holds the campaign, as the listing's card, the Pursued deals tracker and the list row all say it. */
export async function shownHold(world, opportunityId) {
  const now = world.clock.peek();
  const { hold } = await getPursueCimReleaseReport({ storage: world.storage, opportunityId, now });
  const { rows } = await listPursuedDeals({ storage: world.storage, config: world.config, role: 'admin', now });
  assert.equal(rows.find((row) => row.opportunityId === opportunityId).release.onHold, hold.length > 0);
  for (const list of [{ view: 'all' }, { view: 'inbox', area: 'all-active' }]) {
    const { rows: listed } = await listTriageQueue({ ...list, pageSize: 100, storage: world.storage });
    // A deal that was passed or scores too low leaves the lists.
    const row = listed.find((item) => item.opportunityId === opportunityId);
    if (row) assert.deepEqual(row.campaign.hold ?? [], hold, `the row in ${list.view}`);
  }
  const { opportunity } = await getTriageOpportunityDetail({ storage: world.storage, opportunityId });
  if (opportunity) assert.deepEqual(opportunity.campaign.hold ?? [], hold, 'the deal before its report loads');
  return hold;
}

/** A running campaign with its first email still ahead, or already sent with follow-up 1 ahead. */
export async function runningCampaign(t, createBackend, { firstEmailSent }) {
  const world = await createWorld(t, createBackend, { start: START });
  await ownerTurnsSendingOn(world);
  const opportunityId = await seedDeal(world, { opportunityId: 'opp-held', name: 'Acme Plumbing',
    fitScore: 80, criteriaGroup: 'near' });
  await ownerRequestsSim(world, opportunityId);
  if (firstEmailSent) {
    const initial = await sendAt(world, pacific('2030-01-07', '08:05'));
    assert.equal(initial.sentInitial, 1, JSON.stringify(initial));
  }
  assert.deepEqual(await shownHold(world, opportunityId), []);
  return { world, opportunityId };
}

// Three days of runs with an email due, and nothing goes out.
export async function nothingGoesOut(world, days = ['2030-01-09', '2030-01-10', '2030-01-11']) {
  const attempts = world.mailProvider.attempts.length;
  for (const day of days) {
    const run = await sendAt(world, pacific(day, '08:05'));
    assert.deepEqual([run.sentInitial, run.sentFollowUps], [0, 0], JSON.stringify(run));
  }
  assert.equal(world.mailProvider.attempts.length, attempts);
}

const rescoredAs = (world, opportunityId, version) => world.run(`UPDATE deal_hunter_opportunity_scores
  SET semantic_digest = ?, score_fingerprint = ? WHERE opportunity_id = ?`, `sd-${version}`, `fp-${version}`, opportunityId);
export const rescored = (world, opportunityId) => rescoredAs(world, opportunityId, 'rescored');

/** Each hold the owner can clear, and the clicks in Operations that clear it. */
const RESUMABLE_HOLDS = [
  { change: rescored, hold: ['review-out-of-date'], clicks: [{ markReviewed: true }] },
  { change: (world, opportunityId) => ownerDecides(world, opportunityId, { priority: 'normal' }),
    hold: ['priority-not-high'], clicks: [{ priority: 'high' }] },
  { change: async (world, opportunityId) => {
    await ownerDecides(world, opportunityId, { priority: 'watch' });
    await rescored(world, opportunityId);
  }, hold: ['review-out-of-date', 'priority-not-high'], clicks: [{ markReviewed: true }, { priority: 'high' }] },
];

function heldUntilTheOwnerActs({ change, hold, clicks, firstEmailSent }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent });
    world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
    await change(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), hold);
    await nothingGoesOut(world);

    // Request SIM again can't clear a lowered priority, so it approves nothing.
    if (hold.includes('priority-not-high')) {
      const again = await ownerRequestsSim(world, opportunityId);
      assert.deepEqual(again.notice, { code: 'campaign_on_hold', hold, approved: false });
      assert.deepEqual(await shownHold(world, opportunityId), hold);
      await nothingGoesOut(world, ['2030-01-14']);
    }

    // Every click is needed; after the last one emails go out again (an overdue follow-up waits for
    // the next weekday's 08:00 window).
    for (const [index, click] of clicks.entries()) {
      assert.deepEqual(await shownHold(world, opportunityId), hold.slice(index));
      await ownerDecides(world, opportunityId, click);
    }
    assert.deepEqual(await shownHold(world, opportunityId), []);
    const resumed = await sendAt(world, pacific('2030-01-15', '08:05'));
    assert.deepEqual([resumed.sentInitial, resumed.sentFollowUps], firstEmailSent ? [0, 1] : [1, 0],
      JSON.stringify(resumed));
  };
}

// What an upgrade of the scoring rules does to runningCampaign's deal. Only new conclusions hold its campaign.
const upgradeRescores = (world, opportunityId, conclusions = 'upgraded') => scoreDeal(world, { opportunityId,
  name: 'Acme Plumbing', fitScore: 93, criteriaGroup: 'auto', version: 'upgraded', conclusions });

/** Request SIM again on a re-scored deal is the owner's approval of it: its one campaign goes on. */
function requestSimAgainResumes({ firstEmailSent }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent });
    const { id } = await world.campaignFor(opportunityId);
    world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
    await upgradeRescores(world, opportunityId, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), [], 'the same conclusions hold nothing');
    await upgradeRescores(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
    await nothingGoesOut(world);
    const again = await ownerRequestsSim(world, opportunityId);
    assert.equal(again.notice?.code, 'campaign_confirmed');
    assert.match(again.notice.message, /its emails will continue\.$/);
    assert.deepEqual(await shownHold(world, opportunityId), []);
    const resumed = await sendAt(world, pacific('2030-01-14', '08:05'));
    assert.deepEqual([resumed.sentInitial, resumed.sentFollowUps], firstEmailSent ? [0, 1] : [1, 0],
      JSON.stringify(resumed));
    await nothingGoesOut(world, ['2030-01-15']);
    assert.equal((await world.campaignFor(opportunityId)).id, id);
  };
}

/** A re-scored deal whose campaign is over stays that way: Request SIM approves and sends nothing. */
function requestSimAgainRevivesNothing({ end, state, answer }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    await upgradeRescores(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
    await end(world, opportunityId);
    const { id, state: ended } = await world.campaignFor(opportunityId);
    assert.equal(ended, state);
    const before = await world.storage.getDealHunterOpportunityScore(opportunityId);
    const result = await ownerPresses(world, opportunityId, 'pursue');
    assert.deepEqual([result.status, result.code ?? result.notice?.code], answer);
    assert.deepEqual(await world.storage.getDealHunterOpportunityScore(opportunityId), before);
    await nothingGoesOut(world, ['2030-02-11', '2030-02-12', '2030-02-13']);
    const after = await world.campaignFor(opportunityId);
    assert.deepEqual([after.id, after.state], [id, state]);
  };
}

/**
 * The automatic run never approves a re-scored deal, however well it scores now. Its writer refuses a
 * deal that already has a decision; should it ever answer like a repeat click, approving must still be
 * the owner's act alone.
 */
async function automationApprovesNothing(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  await upgradeRescores(world, opportunityId);
  await ownerActivatesAutoPursue(world);
  assert.equal((await autoPursueRuns(world)).commands, 0);
  const automatic = (recordAutoPursueDecision) => recordAcquisitionOwnerCommand({ opportunityId, action: 'pursue',
    idempotencyKey: randomUUID(), expectedDiscoveryRevision: 0, expectedMaterialRevision: 0, scoreFingerprint: 'fp-upgraded',
    actor: 'automation-auto-pursue', decisionPolicyVersion: 'auto-pursue-v1', getCachedSourceHealth: getSourceHealth,
    autoPursueGuard: { since: pacific('2030-01-07', '00:00'), until: pacific('2030-01-08', '00:00'), dailyCap: 1 },
    storage: recordAutoPursueDecision ? new Proxy(world.storage, { get: (target, key) => (
      key === 'recordAutoPursueDecision' ? recordAutoPursueDecision : Reflect.get(target, key)) }) : world.storage });
  assert.equal((await automatic()).status, 409);
  assert.equal((await automatic(async () => ({ applied: false, replay: false, decision: null, enrollment: null }))).ok, true);
  assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
  await nothingGoesOut(world);
}

/**
 * Between the broker's answer, or the owner closing the deal, and the next reply check the campaign
 * still runs. Request SIM is refused then, and a refused click approves nothing.
 */
function refusedRequestSimApprovesNothing({ end, refusal }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    await rescored(world, opportunityId);
    await end(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
    const result = await ownerPresses(world, opportunityId, 'pursue');
    assert.deepEqual([result.status, result.code ?? result.notice?.code], refusal);
    assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
    await nothingGoesOut(world);
    assert.equal((await world.campaignFor(opportunityId)).state, 'stopped');
  };
}

/** Request SIM never promises emails that won't go out, and what it answers is what the card then says. */
async function requestSimAnswersWhatIsTrue(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  // Sending is off altogether: the approval counts, and the answer says what else it takes.
  for (const [off, on] of [[() => world.control('live_sending', false), () => world.control('live_sending', true)],
    [() => setCimOutreachPaused({ paused: true, actor: OWNER, reason: 'break', storage: world.storage }),
      () => setCimOutreachPaused({ paused: false, actor: OWNER, reason: 'back', storage: world.storage })]]) {
    await off();
    await rescored(world, opportunityId);
    const { notice } = await ownerRequestsSim(world, opportunityId);
    assert.equal(notice.code, 'campaign_confirmed');
    assert.match(notice.message, /will continue once sending is on again in Operations\.$/);
    await on();
    await world.run(`UPDATE deal_hunter_opportunity_scores SET reviewed_semantic_digest = 'sd-before'
      WHERE opportunity_id = ?`, opportunityId);
  }

  // The listing itself changes at the moment the owner approves it: that can't be cleared.
  const { storage } = world;
  world.storage = new Proxy(storage, { get: (target, key) => (key !== 'setDealHunterOpportunityOperatorDecision'
    ? Reflect.get(target, key) : async (decision) => {
      const updated = await target.setDealHunterOpportunityOperatorDecision(decision);
      await world.run(`UPDATE deal_hunter_opportunities SET material_revision = material_revision + 1
        WHERE opportunity_id = ?`, opportunityId);
      return updated;
    }) });
  const late = await ownerRequestsSim(world, opportunityId);
  world.storage = storage;
  assert.deepEqual(late.notice, { code: 'campaign_on_hold', hold: ['listing-changed'], approved: true });
  assert.deepEqual(await shownHold(world, opportunityId), ['listing-changed']);
  await nothingGoesOut(world);
}

/** Request SIM approves the score the owner saw and no later one, whatever is sent again. */
async function requestSimApprovesOnlyWhatWasSeen(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  const score = () => world.storage.getDealHunterOpportunityScore(opportunityId);
  const refused = async (sent) => {
    const { ok, status, code, error } = await ownerPresses(world, opportunityId, 'pursue', sent);
    assert.deepEqual({ ok, status, code, error }, { ok: false, status: 409, code: 'score_changed',
      error: 'This deal was re-scored since you opened it. Reload and look again.' });
    assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
  };
  await rescoredAs(world, opportunityId, 'newer');
  const before = await score();
  for (const scoreFingerprint of ['fp-opp-held', undefined, '', null, ['fp-newer']]) await refused({ scoreFingerprint });
  assert.deepEqual(await score(), before);

  // The same click sent again after one more re-score doesn't approve that one.
  const click = { idempotencyKey: randomUUID(), scoreFingerprint: 'fp-newer' };
  assert.equal((await ownerPresses(world, opportunityId, 'pursue', click)).notice?.code, 'campaign_confirmed');
  await rescoredAs(world, opportunityId, 'newest');
  await refused(click);

  // Nor does a click that a re-score overtakes between the check and the write.
  const { storage } = world;
  world.storage = new Proxy(storage, { get: (target, key) => (key !== 'setDealHunterOpportunityOperatorDecision'
    ? Reflect.get(target, key) : async (decision) => {
      await rescoredAs(world, opportunityId, 'overtaking');
      return target.setDealHunterOpportunityOperatorDecision(decision);
    }) });
  const overtaken = ownerPresses(world, opportunityId, 'pursue');
  await overtaken;
  world.storage = storage;
  assert.equal((await overtaken).code, 'score_changed');
  assert.deepEqual(await shownHold(world, opportunityId), ['review-out-of-date']);
  assert.notEqual((await score()).reviewed_semantic_digest, 'sd-overtaking');
  await nothingGoesOut(world);
}

/** The first Request SIM, and one on a deal that still waits for its campaign, start only the score shown. */
async function firstRequestSimStartsOnlyWhatWasSeen(t, createBackend) {
  const world = await createWorld(t, createBackend, { start: START });
  await ownerTurnsSendingOn(world);
  const decisions = (deal) => world.count('deal_hunter_owner_decision_events', 'opportunity_id = ?', deal);
  const stored = async (deal) => [await world.storage.getDealHunterOpportunityScore(deal),
    await world.enrollmentFor(deal), await decisions(deal)];
  const refused = async (deal, scoreFingerprint) => {
    const before = await stored(deal);
    const { ok, status, code, error } = await ownerPresses(world, deal, 'pursue', { scoreFingerprint });
    assert.deepEqual({ ok, status, code, error }, { ok: false, status: 409, code: 'score_changed',
      error: 'This deal was re-scored since you opened it. Reload and look again.' });
    assert.deepEqual(await stored(deal), before);
    assert.equal(await world.campaignFor(deal), undefined);
  };
  const review = { fitScore: 85, criteriaGroup: 'review' };
  const first = await seedDeal(world, { ...review, opportunityId: 'opp-first', name: 'Acme HVAC' });
  const waiting = await waitingDeal(world, { opportunityId: 'opp-waiting', brokerEmail: 'kim@otherfirm.test' });
  for (const deal of [first, waiting]) {
    await rescoredAs(world, deal, `newer-${deal}`);
    for (const scoreFingerprint of [`fp-${deal}`, '', null, [`fp-newer-${deal}`]]) await refused(deal, scoreFingerprint);
  }

  // Nor does a click that a re-score overtakes on its way to the store.
  const { storage } = world;
  world.storage = new Proxy(storage, { get: (target, key) => (key !== 'recordOwnerDecision'
    ? Reflect.get(target, key) : async (command) => {
      await rescoredAs(world, first, 'overtaking');
      return target.recordOwnerDecision(command);
    }) });
  const overtaken = await ownerPresses(world, first, 'pursue');
  world.storage = storage;
  assert.equal(overtaken.code, 'score_changed');
  assert.equal(await decisions(first), 0);

  // The score shown starts the campaign. The same click sent again gets its answer, re-scored or not.
  const click = { idempotencyKey: randomUUID(), scoreFingerprint: 'fp-overtaking' };
  assert.equal((await ownerPresses(world, first, 'pursue', click)).enrollment.state, 'campaign-created');
  await rescoredAs(world, first, 'later');
  const again = await ownerPresses(world, first, 'pursue', click);
  assert.deepEqual([again.ok, again.replay, await decisions(first)], [true, true, 1]);

  // A page from before this check sends no score, and Watch and Pass don't need one.
  const older = await seedDeal(world, { ...review, opportunityId: 'opp-older', name: 'Harbor Electric' });
  await rescoredAs(world, older, 'newer-older');
  assert.equal((await ownerPresses(world, older, 'pursue', { scoreFingerprint: undefined })).enrollment.state,
    'campaign-created');
  // On a deal that still waits, such a page approves nothing new.
  const { reviewed_semantic_digest: reviewed } = await world.storage.getDealHunterOpportunityScore(waiting);
  await ownerPresses(world, waiting, 'pursue', { scoreFingerprint: undefined });
  assert.equal((await world.storage.getDealHunterOpportunityScore(waiting)).reviewed_semantic_digest, reviewed);
  assert.equal(await world.campaignFor(waiting), undefined);
  for (const [action, sent] of [['watch', {}], ['pass', { reason: 'not-a-fit' }]]) {
    const result = await ownerPresses(world, waiting, action, { ...sent, scoreFingerprint: 'fp-old' });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
}

/** One press starts a deal that was re-scored while its Request SIM waited; `change` is the listing's. */
function oneRequestSimStartsARescoredWaitingDeal(change = async () => {}) {
  return async (t, createBackend) => {
    const world = await createWorld(t, createBackend, { start: START });
    await ownerTurnsSendingOn(world);
    const deal = await waitingDeal(world, { opportunityId: 'opp-waiting' });
    await change(world, deal);
    await rescored(world, deal);
    const { enrollment, opportunity } = await ownerRequestsSim(world, deal);
    assert.equal(enrollment.state, 'campaign-created');
    assert.equal(opportunity.changedSinceReview, false);
    assert.equal(opportunity.campaign.hold, undefined);
    assert.equal((await sendAt(world, pacific('2030-01-07', '08:05'))).sentInitial, 1);
  };
}

/** Each way a listing's facts change under a campaign. */
const LISTING_CHANGES = [
  ['new source evidence', (world, opportunityId) => world.run(`UPDATE deal_hunter_opportunity_source_observations
    SET accepted_at = ? WHERE opportunity_id = ? AND field = 'name'`, world.clock.peek().toISOString(), opportunityId)],
  ['a new material revision', (world, opportunityId) => world.run(`UPDATE deal_hunter_opportunities
    SET material_revision = material_revision + 1 WHERE opportunity_id = ?`, opportunityId)],
  ['a new discovery revision', (world, opportunityId) => world.run(`UPDATE deal_hunter_opportunities
    SET discovery_revision = discovery_revision + 1 WHERE opportunity_id = ?`, opportunityId)],
];

/** Each thing the owner or a scoring run does that stops a campaign's emails with no way to restart them. */
const HOLDS_FOR_GOOD = [
  ["the broker's email on the CRM record was edited", (world, opportunityId) =>
    ownerEditsBroker(world, opportunityId, 'jordan@newfirm.test'), ['broker-changed']],
  ['the owner logged a call from the broker', (world, opportunityId) =>
    ownerLogs(world, opportunityId, { channel: 'phone', fromAddress: BROKER_EMAIL }), ['contact-logged']],
  ['the deal now scores too low', (world, opportunityId) => world.run(`UPDATE deal_hunter_opportunity_scores
    SET should_remove = TRUE, fit_score = 40 WHERE opportunity_id = ?`, opportunityId), ['marked-for-removal']],
];

/** Every run skips the campaign, so the card and the tracker say it is on hold. */
function heldForGood({ change, hold, firstEmailSent }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent });
    world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
    await change(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), hold);
    await nothingGoesOut(world);
    assert.deepEqual(await shownHold(world, opportunityId), hold);
  };
}

/** Every click a held campaign's card can name, by the words it uses. */
const CARD_CLICKS = [
  [/turn on the contact rule under Email sending/, (world) => world.control('contact_rule', true)],
  [/press Request SIM again/, ownerRequestsSim],
  [/press Mark reviewed/, (world, opportunityId) => ownerDecides(world, opportunityId, { markReviewed: true })],
  [/set its priority to high/, (world, opportunityId) => ownerDecides(world, opportunityId, { priority: 'high' })],
];

/**
 * The card keeps its word. If it says how to send again, doing exactly that, and no less, sends
 * the next email. If it doesn't, none of those clicks would have sent it either.
 */
export async function cardKeepsItsWord(world, opportunityId, { firstEmailSent }) {
  const card = async () => {
    const cimRelease = await getPursueCimReleaseReport({ storage: world.storage, opportunityId,
      now: world.clock.peek() });
    return pursueNextActionPresentation({ cimRelease, opportunity: {}, brokerMaterials: {} });
  };
  const { kind, detail } = await card();
  assert.equal(kind, 'Campaign on hold', detail);
  world.clock.set(pacific('2030-01-11', '12:00'));
  if (!detail.includes('To send again')) {
    assert.doesNotMatch(detail, /send again|resume/i);
    for (const [, click] of CARD_CLICKS) await click(world, opportunityId).catch(() => {});
    await nothingGoesOut(world, ['2030-01-14', '2030-01-15']);
    assert.equal((await card()).kind, 'Campaign on hold');
    return false;
  }
  const clicks = CARD_CLICKS.filter(([words]) => words.test(detail));
  for (const [, click] of clicks) {
    assert.equal((await card()).kind, 'Campaign on hold', 'every click it names is needed');
    await click(world, opportunityId);
  }
  assert.notEqual((await card()).kind, 'Campaign on hold', detail);
  const resumed = await sendAt(world, pacific('2030-01-14', '08:05'));
  assert.deepEqual([resumed.sentInitial, resumed.sentFollowUps], firstEmailSent ? [0, 1] : [1, 0],
    `${detail} ${JSON.stringify(resumed)}`);
  return true;
}

const ruleOff = (world) => world.control('contact_rule', false);
const priorityLowered = (world, opportunityId) => ownerDecides(world, opportunityId, { priority: 'normal' });
// What the owner can clear, alone and together: the first email's card and a follow-up's.
const CLEARABLE = [['an old review', rescored], ['a lowered priority', priorityLowered], ['the contact rule off', ruleOff]];
const CLEARABLE_COMBINATIONS = [1, 2, 3, 4, 5, 6, 7]
  .map((mask) => CLEARABLE.filter((_, index) => mask & (1 << index)));

function advice({ changes, clears, firstEmailSent = true }) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent });
    world.clock.set(pacific('2030-01-07', firstEmailSent ? '12:00' : '07:00'));
    for (const change of changes) await change(world, opportunityId);
    await nothingGoesOut(world);
    assert.equal(await cardKeepsItsWord(world, opportunityId, { firstEmailSent }), clears);
  };
}

/** The older Pass (POST /api/admin/deal-hunter/dispositions) leaves the campaign running, but held. It also
 * sets the CRM record's pipeline stage to passed, so the next reply check stops the campaign. */
async function ownerPassesTheOlderWay(world, opportunityId) {
  const passed = await passTriageOpportunity({ opportunityId, reason: 'not-a-fit', actor: OWNER,
    storage: world.storage, getCachedSourceHealth: getSourceHealth });
  assert.equal(passed.ok, true, JSON.stringify(passed));
}

async function heldByOlderPass(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  await ownerPassesTheOlderWay(world, opportunityId);
  // This Pass archives the CRM record. On Postgres a trigger ends the campaign with that write; on
  // SQLite it is on hold until the next reply check.
  const atOnce = (await world.campaignFor(opportunityId)).state === 'stopped';
  assert.deepEqual(await shownHold(world, opportunityId), atOnce ? [] : ['passed']);
  await nothingGoesOut(world);
  const campaign = await world.campaignFor(opportunityId);
  assert.deepEqual([campaign.state, campaign.reason_code],
    ['stopped', atOnce ? 'crm_archived' : 'campaign_stopped']);
}

/** The contact rule off holds every campaign that runs under it, and its card says so. */
async function heldByContactRule(t, createBackend) {
  const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
  world.clock.set(pacific('2030-01-07', '12:00'));
  await world.control('contact_rule', false);
  assert.deepEqual(await shownHold(world, opportunityId), ['contact-rule-off']);
  await nothingGoesOut(world);
  await world.control('contact_rule', true);
  assert.deepEqual(await shownHold(world, opportunityId), []);
  const resumed = await sendAt(world, pacific('2030-01-14', '08:05'));
  assert.equal(resumed.sentFollowUps, 1, JSON.stringify(resumed));
}

/** Nothing the owner can press restarts it, so the card only offers Stop. */
function heldForGoodByListingChange(change) {
  return async (t, createBackend) => {
    const { world, opportunityId } = await runningCampaign(t, createBackend, { firstEmailSent: true });
    world.clock.set(pacific('2030-01-07', '12:00'));
    await change(world, opportunityId);
    // A re-scored deal is out of date too, but only the change that can't be cleared is shown.
    await rescored(world, opportunityId);
    assert.deepEqual(await shownHold(world, opportunityId), ['listing-changed']);
    await nothingGoesOut(world);

    const before = await world.storage.getDealHunterOpportunityScore(opportunityId);
    assert.deepEqual((await ownerRequestsSim(world, opportunityId)).notice,
      { code: 'campaign_on_hold', hold: ['listing-changed'], approved: false });
    assert.deepEqual(await world.storage.getDealHunterOpportunityScore(opportunityId), before);
    await ownerDecides(world, opportunityId, { markReviewed: true });
    await ownerDecides(world, opportunityId, { priority: 'high' });
    assert.deepEqual(await shownHold(world, opportunityId), ['listing-changed']);
    await nothingGoesOut(world, ['2030-01-14']);

    const campaign = await world.campaignFor(opportunityId);
    const stopped = await stopPursueCimCampaign({ storage: world.storage, opportunityId, campaignId: campaign.id,
      expectedRowVersion: Number(campaign.row_version), expectedTerminalRevision: Number(campaign.terminal_revision),
      idempotencyKey: randomUUID(), actor: OWNER, now: world.clock.peek() });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.deepEqual(await shownHold(world, opportunityId), []);
  };
}

/** The scenarios by their spec test names, each `(t, createBackend) => Promise`. */
export const END_TO_END_SCENARIOS = Object.freeze([
  ['90+ deal → auto-Pursue active → initial sent in window → 2 follow-ups → broker reply → campaign responded, no more sends',
    autoPursueReplyStops],
  ['75-89 deal → owner Request SIM → same loop to expiry at day 28 with ≤10 follow-ups and Final last',
    requestSimToExpiry],
  ['stop reply suppresses broker; a second listing from the same broker is refused recipient_suppressed',
    stopSuppressesBroker],
  ...["It's under LOI", 'No longer available'].flatMap((body) => [
    [`"${body}" in one listing's thread ends every listing of that broker, and a later Request SIM is refused`,
      brokerAnswerEndsEverything({ body, inThread: true })],
    [`"${body}" in a new email ends every listing of that broker, and a later Request SIM is refused`,
      brokerAnswerEndsEverything({ body, inThread: false })],
  ]),
  ...ANSWERS_OUTSIDE_GMAIL.map(([name, answer]) => [
    `${name} ends every listing of that broker, and a later Request SIM is refused`,
    answerOutsideGmailEndsEverything(answer)]),
  ['a broker whose answer stopped a campaign stays stopped when the CRM record it was logged on is deleted',
    stopOutlivesItsRecord],
  ["an email logged without its sender stays the old broker's when the record's broker changes",
    loggedSenderOutlivesBrokerEdit],
  ...[['Passed', 'passed'], ['NDA', 'nda-sent']].map(([name, stage]) => [
    `a deal the owner moves to "${name}" in the tracker ends that deal's emails and no others`,
    trackerEndsItsOwnDeal(stage)]),
  ...[['Passed', 'passed'], ['NDA sent', 'nda-sent']].flatMap(([name, stage]) => [false, true].map((firstEmailSent) => [
    `a deal the owner sets to "${name}" on its CRM record gets no ${firstEmailSent ? 'follow-up' : 'first email'}, and no other deal stops`,
    crmStageEndsItsOwnDeal({ stage, firstEmailSent })])),
  ['a deal passed on its CRM record and moved back in the tracker right after goes on', crmStageMovedBackGoesOn],
  ['a stage already on the CRM record when the owner presses Request SIM stops nothing', requestSimOutranksAnOlderCrmStage],
  ["\"Broker replied\" on a deal that never started ends every listing of the listing's broker",
    brokerRepliedOnADealNeverStarted],
  ["\"Broker replied\" on a deal without a campaign still counts when its CRM record's broker is edited",
    brokerRepliedOutlivesTheRecord(async (world, id) => {
      const { updated_at: expected } = await world.storage.getSubmission(id);
      const edited = await updateSubmissionWorkflow(id, { broker_email: 'jordan@newfirm.test',
        expected_updated_at: expected }, { storage: world.storage, actor: OWNER });
      assert.equal(edited?.broker_email, 'jordan@newfirm.test', JSON.stringify(edited));
    })],
  ['"Broker replied" on a deal without a campaign still counts when its CRM record is deleted',
    brokerRepliedOutlivesTheRecord(async (world, id) => {
      assert.equal((await deleteDashboardSubmission(id, { storage: world.storage, actor: OWNER }))?.ok, true);
      assert.equal(await world.storage.getSubmission(id), null);
    })],
  ['"Broker replied" on a deal without a campaign counts for the broker on its CRM record and the one on the listing',
    brokerRepliedCountsForBothAddresses],
  ["\"Broker replied\" on a deal whose broker isn't known stops nothing and says so", brokerRepliedWithNoAddress],
  ...[['nda-sent', 'NDA'], ['passed', 'Passed']].map(([stage, label]) => [
    `Request SIM on a waiting deal moved to ${label} is refused until the deal is moved back`,
    requestSimRefusedOnAClosedDeal({
      close: (world, deal) => ownerSaysInTracker(world, deal, { stage }),
      reopen: (world, deal) => ownerSaysInTracker(world, deal, { stage: 'cim-requested' }),
      says: `You moved this deal to ${label} in Pursued deals, so Request SIM didn't start anything. Move it back to SIM requested there first.`,
    })]),
  ['Request SIM on a waiting deal whose CRM record says Passed is refused until that changes',
    requestSimRefusedOnAClosedDeal({
      close: (world, deal) => ownerSetsCrmStage(world, deal, 'passed'),
      reopen: (world, deal) => ownerSetsCrmStage(world, deal, 'not-started'),
      says: "This deal's CRM record says Passed, so Request SIM didn't start anything. Change the stage on the CRM record first.",
    })],
  ["automatic Pursue skips a deal whose CRM record is past SIM requested, and the owner's own press doesn't",
    autoPursueLeavesAnAdvancedDealAlone],
  ['Request SIM on a waiting deal moved to Broker replied says the broker replied',
    requestSimNamesTheBrokersAnswer({ stage: 'broker-replied' })],
  ['Request SIM on a waiting deal marked Not available says the broker replied',
    requestSimNamesTheBrokersAnswer({ replyType: 'not-available' })],
  ["the owner's own message to an older CIM request's reply address is not the broker's answer", ownMessageIsNoAnswer],
  ['a phone call logged on one listing holds that listing only', loggedCallHoldsItsOwnListing],
  ['wording change after approval pauses sending until re-approved', wordingChangePauses],
  ['Live sending off mid-campaign stops the next follow-up; on again resumes it', liveSendingOffAndOn],
  ['a reply that arrives while Gmail is disconnected stops the campaign after reconnect, with no follow-up sent',
    reconnectKeepsReplies],
  ['controlled Gmail test from the Inbox: a test listing whose only broker email is the test inbox → Request SIM → initial → threaded follow-up → reply stops',
    controlledTestFromInbox],
  ['pursued deal: broker reply → Broker replies row → NDA requested → SIM upload → SIM received, with no email sent after the initial',
    pursuedDealSendsNothing],
  ['pursued deal: live campaign → SIM upload → materials-received, and no follow-up is sent',
    pursuedDealLiveCampaignSimUpload],
  ...RESUMABLE_HOLDS.flatMap((reason) => [false, true].map((firstEmailSent) => [
    `a campaign held for ${reason.hold.join(' and ')} shows it and sends ${firstEmailSent ? 'its follow-up' : 'its first email'} only after the owner clears it in Operations`,
    heldUntilTheOwnerActs({ ...reason, firstEmailSent })])),
  ...[false, true].map((firstEmailSent) => [
    `Request SIM again on a re-scored deal sends its campaign's ${firstEmailSent ? 'follow-up' : 'first email'}, once`,
    requestSimAgainResumes({ firstEmailSent })]),
  ...[
    ['stopped', { end: ownerStops, state: 'stopped', answer: [200, 'campaign_finished'] }],
    ['passed', { state: 'stopped', answer: [409, 'owner_command_conflict'], end: async (world, opportunityId) => {
      assert.equal((await ownerPresses(world, opportunityId, 'pass', { reason: 'not-a-fit' })).ok, true);
    } }],
    ['finished', { state: 'expired', answer: [200, 'campaign_finished'],
      end: (world) => nothingGoesOut(world, ['2030-01-09', '2030-02-08']) }],
    ['answered', { state: 'responded', answer: [200, 'campaign_finished'], end: async (world, opportunityId) => {
      await brokerReplies(world, await world.campaignFor(opportunityId), { body: "It's under LOI" });
      await pollAt(world, pacific('2030-01-07', '12:05'));
    } }],
  ].map(([name, scenario]) => [`Request SIM again on a re-scored deal whose campaign is ${name} revives nothing`,
    requestSimAgainRevivesNothing(scenario)]),
  ['automatic Pursue never approves a re-scored deal', automationApprovesNothing],
  ['Request SIM again approves only the score the owner saw', requestSimApprovesOnlyWhatWasSeen],
  ['the first Request SIM starts only the score the owner saw', firstRequestSimStartsOnlyWhatWasSeen],
  ['one Request SIM starts a waiting deal that was re-scored', oneRequestSimStartsARescoredWaitingDeal()],
  ['one Request SIM starts a waiting deal whose listing changed and was re-scored',
    oneRequestSimStartsARescoredWaitingDeal((world, deal) => world.run(`UPDATE deal_hunter_opportunities
      SET material_revision = material_revision + 1 WHERE opportunity_id = ?`, deal))],
  ['Request SIM says emails will continue only when they will, and otherwise what still holds them',
    requestSimAnswersWhatIsTrue],
  ['Request SIM again on a re-scored deal is refused once its broker answered, and approves nothing',
    refusedRequestSimApprovesNothing({ refusal: [200, 'broker_already_replied'], end: async (world) => {
      const other = await seedDeal(world, { opportunityId: 'opp-other', name: 'Harbor Electric', fitScore: 85,
        criteriaGroup: 'review' });
      await ownerRequestsSim(world, other);
      await ownerLogs(world, other, { channel: 'email', fromAddress: BROKER_EMAIL });
    } })],
  ['Request SIM again on a re-scored deal the owner closed is refused, and approves nothing',
    refusedRequestSimApprovesNothing({ refusal: [409, 'deal_closed'],
      end: (world, opportunityId) => ownerSetsCrmStage(world, opportunityId, 'nda-sent') })],
  ...LISTING_CHANGES.map(([name, change]) => [
    `a campaign whose listing changed (${name}) shows on hold, and nothing but Stop is left`,
    heldForGoodByListingChange(change)]),
  ['the older Pass ends the campaign by the next reply check, and shows it on hold until then', heldByOlderPass],
  ...HOLDS_FOR_GOOD.flatMap(([name, change, hold]) => [false, true].map((firstEmailSent) => [
    `a campaign shows on hold when ${name} ${firstEmailSent ? 'after' : 'before'} the first email`,
    heldForGood({ change, hold, firstEmailSent })])),
  ['turning the contact rule off holds a campaign, says so, and turning it on again sends', heldByContactRule],
  ...CLEARABLE_COMBINATIONS.flatMap((causes) => [false, true].map((firstEmailSent) => [
    `doing what the card says sends ${firstEmailSent ? 'the follow-up' : 'the first email'} again after ${causes.map(([name]) => name).join(' and ')}`,
    advice({ changes: causes.map(([, change]) => change), clears: true, firstEmailSent })])),
  // With everything the owner could clear wrong too, so the card has every chance to say so.
  ...[...HOLDS_FOR_GOOD, ...LISTING_CHANGES]
    .map(([name, change]) => [`the card never offers to send again when ${name}, whatever else is wrong`,
      advice({ changes: [...CLEARABLE.map(([, cause]) => cause), change], clears: false })]),
]);
