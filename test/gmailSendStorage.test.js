import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import { brokerAnswered } from '../server/services/pursueBrokerContact.js';
import { emailAddressesIn, normalizeBrokerAddress } from '../server/storage/gmailSendStorageContract.js';
import { createSqliteStorage } from '../server/storage/sqlite.js';
import { createSupabaseStorage } from '../server/storage/supabase.js';

const at = '2026-11-03T15:00:00.000Z';
const later = '2026-11-03T16:00:00.000Z';
const ciphertext = 'v1.aXYtYnl0ZXM=.dGFnLWJ5dGVz.Y2lwaGVydGV4dA==';
const scopes = ['https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.readonly'];

function hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function openStorage(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ug-gmail-send-storage-'));
  const sqlitePath = path.join(directory, 'gmail.sqlite');
  const storage = createSqliteStorage({ storage: { sqlitePath },
    protection: { rateLimitRetentionMs: 0 } });
  const database = new Database(sqlitePath);
  t.after(() => {
    database.close();
    storage.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { storage, database };
}

function connection(overrides = {}) {
  return { emailAddress: 'owner@uckele.test', refreshTokenCiphertext: ciphertext,
    grantedScopes: scopes, historyCheckpoint: '1000', connectedBy: 'owner', now: at, ...overrides };
}

function seedConversation(database, suffix, { conversationState = 'open', campaignState = 'active-follow-up' } = {}) {
  const opportunityId = `opportunity-${suffix}`;
  database.prepare(`INSERT INTO deal_hunter_opportunities
    (opportunity_id, created_at, updated_at, canonical_name, identity_version)
    VALUES (?, ?, ?, ?, 'cim-identity-v1')`).run(opportunityId, at, at, `Fixture ${suffix}`);
  database.prepare(`INSERT INTO deal_hunter_owner_decision_events
    (id, idempotency_key, request_digest, opportunity_id, action, actor,
     expected_discovery_revision, expected_material_revision, observed_discovery_revision,
     observed_material_revision, policy_version, created_at)
    VALUES (?, ?, ?, ?, 'pursue', 'owner', 0, 0, 0, 0, 'owner-decision-v1', ?)`)
    .run(`decision-${suffix}`, `idempotency-${suffix}`, hex(`decision-${suffix}`), opportunityId, at);
  database.prepare(`INSERT INTO deal_hunter_pursuit_enrollments
    (id, decision_event_id, opportunity_id, state, authority_digest, created_at, updated_at)
    VALUES (?, ?, ?, 'campaign-created', ?, ?, ?)`)
    .run(`enrollment-${suffix}`, `decision-${suffix}`, opportunityId, hex(`enrollment-${suffix}`), at, at);
  database.prepare(`INSERT INTO deal_hunter_opportunity_timezone_revisions
    (opportunity_id, revision, state, iana_timezone, evidence_type, evidence_id,
     evidence_digest, resolver_version, dataset_digest, actor, created_at)
    VALUES (?, 1, 'verified', 'America/Los_Angeles', 'fixture', ?, ?, 'explicit-v1', ?, 'fixture', ?)`)
    .run(opportunityId, `timezone-${suffix}`, hex(`tz-${suffix}`), hex('dataset'), at);
  database.prepare(`INSERT INTO deal_hunter_broker_conversations
    (id, recipient_authority_id, recipient_fingerprint, recipient_address,
     sender_policy_version, reply_policy_version, reply_alias_token_digest,
     rfc_thread_key, state, batching_policy_version, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'deal-hunter-cim-autopilot-v1', 'deal-hunter-cim-autopilot-v1', ?, ?, ?,
      'batching-off-v1', ?, ?)`)
    .run(`conversation-${suffix}`, `recipient-${suffix}`, hex(`recipient-${suffix}`),
      `broker-${suffix}@example.test`, hex(`alias-${suffix}`), `thread-${suffix}`,
      conversationState, at, at);
  database.prepare(`INSERT INTO deal_hunter_cim_campaigns
    (id, opportunity_id, generation, enrollment_id, decision_event_id, policy_version,
     template_version, template_digest, permission_version, permission_digest,
     permission_revision, permission_scope, canonical_revision, crm_ownership_revision,
     recipient_authority_id, recipient_fingerprint, freshness_authority_digest,
     discovery_revision, material_revision, timezone_revision, conversation_id,
     state, reason_code, created_at, updated_at)
    VALUES (?, ?, 1, ?, ?, 'deal-hunter-cim-autopilot-v1', 'deal-hunter-cim-autopilot-v1', ?,
      'permission-fixture', ?, 1, 'cohort-fixture', 0, 0, ?, ?, ?, 0, 0, 1, ?, ?, NULL, ?, ?)`)
    .run(`campaign-${suffix}`, opportunityId, `enrollment-${suffix}`, `decision-${suffix}`,
      hex('template'), hex('permission'), `recipient-${suffix}`, hex(`recipient-${suffix}`),
      hex('freshness'), `conversation-${suffix}`, campaignState, at, at);
}

test('gmail connection save replaces the prior active row', async (t) => {
  const { storage, database } = openStorage(t);
  assert.equal(await storage.getGmailConnection(), null);

  const first = await storage.saveGmailConnection(connection());
  assert.equal(first.email_address, 'owner@uckele.test');
  assert.equal(first.refresh_token_ciphertext, ciphertext);
  assert.deepEqual(first.granted_scopes, scopes);
  assert.equal(first.history_checkpoint, '1000');
  assert.equal(first.connected_at, at);
  assert.equal(first.connected_by, 'owner');
  assert.equal(first.revoked_at, null);
  assert.equal(first.last_token_ok_at, null);
  assert.equal(first.last_error_code, null);

  const second = await storage.saveGmailConnection(connection({ historyCheckpoint: '2000',
    connectedBy: 'owner-again', now: later }));
  assert.notEqual(second.id, first.id);
  assert.deepEqual(await storage.getGmailConnection(), second);
  const rows = database.prepare(`SELECT id, revoked_at, revoked_by FROM deal_hunter_gmail_connections
    ORDER BY connected_at`).all();
  assert.deepEqual(rows, [
    { id: first.id, revoked_at: later, revoked_by: 'owner-again' },
    { id: second.id, revoked_at: null, revoked_by: null },
  ]);

  // Plaintext tokens, bad scopes and bad checkpoints never reach storage.
  await assert.rejects(storage.saveGmailConnection(connection({ refreshTokenCiphertext: '1//plain-refresh-token' })),
    (error) => /refreshTokenCiphertext/.test(error.message) && !error.message.includes('plain-refresh-token'));
  await assert.rejects(storage.saveGmailConnection(connection({ grantedScopes: 'gmail.send' })), /grantedScopes/);
  await assert.rejects(storage.saveGmailConnection(connection({ historyCheckpoint: 'abc' })), /historyCheckpoint/);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM deal_hunter_gmail_connections').get().n, 2);
});

test('revoke clears the active connection', async (t) => {
  const { storage } = openStorage(t);
  assert.equal(await storage.revokeGmailConnection({ revokedBy: 'owner', now: later }), null);
  const saved = await storage.saveGmailConnection(connection());

  const okCheck = await storage.recordGmailTokenCheck({ ok: true, errorCode: 'ignored_when_ok', now: later });
  assert.equal(okCheck.last_token_ok_at, later);
  assert.equal(okCheck.last_error_code, null);
  const failedCheck = await storage.recordGmailTokenCheck({ ok: false, errorCode: 'gmail_token_invalid',
    now: '2026-11-03T17:00:00.000Z' });
  assert.equal(failedCheck.last_token_ok_at, later, 'a failed check keeps the last good instant');
  assert.equal(failedCheck.last_error_code, 'gmail_token_invalid');
  await assert.rejects(storage.recordGmailTokenCheck({ ok: false, errorCode: 'Bearer ya29.secret', now: later }),
    /errorCode/);

  const revoked = await storage.revokeGmailConnection({ revokedBy: 'owner', now: later });
  assert.equal(revoked.id, saved.id);
  assert.equal(revoked.revoked_at, later);
  assert.equal(revoked.revoked_by, 'owner');
  assert.equal(await storage.getGmailConnection(), null);
  assert.equal(await storage.revokeGmailConnection({ revokedBy: 'owner', now: later }), null);
  assert.equal(await storage.recordGmailTokenCheck({ ok: true, now: later }), null);
});

test('checkpoint compare-and-set rejects a stale expected value', async (t) => {
  const { storage } = openStorage(t);
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: null, next: '5', now: at }), false,
    'no connection, nothing to advance');
  await storage.saveGmailConnection(connection({ historyCheckpoint: '1000' }));
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: '999', next: '1500', now: later }), false);
  assert.equal((await storage.getGmailConnection()).history_checkpoint, '1000');
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: '1000', next: '1500', now: later }), true);
  assert.equal((await storage.getGmailConnection()).history_checkpoint, '1500');
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: '1000', next: '1600', now: later }), false);
  assert.equal((await storage.getGmailConnection()).history_checkpoint, '1500');
  await assert.rejects(storage.updateGmailHistoryCheckpoint({ expected: '1500', next: 'x', now: later }),
    /historyCheckpoint/);

  // A different mailbox starts from its own checkpoint (here none).
  await storage.saveGmailConnection(connection({ emailAddress: 'other@uckele.test', historyCheckpoint: null,
    now: later }));
  assert.equal((await storage.getGmailConnection()).history_checkpoint, null);
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: null, next: '42', now: later }), true);
  assert.equal((await storage.getGmailConnection()).history_checkpoint, '42');
});

test('reconnecting the same mailbox carries the previous checkpoint forward (Ruling U)', async (t) => {
  const { storage } = openStorage(t);
  const t1 = '2026-11-03T17:00:00.000Z';
  const t2 = '2026-11-03T18:00:00.000Z';
  const t3 = '2026-11-03T19:00:00.000Z';
  const t4 = '2026-11-03T20:00:00.000Z';
  await storage.saveGmailConnection(connection({ historyCheckpoint: '1000' }));
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: '1000', next: '1500', now: later }), true);

  // Reconnect while connected: the same address (any case) keeps the poller's checkpoint, not
  // Google's current historyId, so nothing that arrived since the last poll is skipped.
  const again = await storage.saveGmailConnection(connection({ emailAddress: 'Owner@Uckele.TEST',
    historyCheckpoint: '9000', now: later }));
  assert.equal(again.history_checkpoint, '1500');
  assert.equal(again.email_address, 'Owner@Uckele.TEST');

  // Disconnect, then reconnect the same mailbox: the revoked row's checkpoint carries forward.
  await storage.revokeGmailConnection({ revokedBy: 'owner', now: t1 });
  const back = await storage.saveGmailConnection(connection({ historyCheckpoint: '9100', now: t1 }));
  assert.equal(back.history_checkpoint, '1500');

  // A different mailbox starts from its own checkpoint, and so does the next switch back.
  const other = await storage.saveGmailConnection(connection({ emailAddress: 'other@uckele.test',
    historyCheckpoint: '9200', now: t2 }));
  assert.equal(other.history_checkpoint, '9200');
  const switched = await storage.saveGmailConnection(connection({ historyCheckpoint: '9300', now: t3 }));
  assert.equal(switched.history_checkpoint, '9300');

  // A previous checkpoint of none carries forward as none (the poller then reads whole threads).
  assert.equal(await storage.updateGmailHistoryCheckpoint({ expected: '9300', next: '9400', now: t3 }), true);
  await storage.saveGmailConnection(connection({ emailAddress: 'other@uckele.test', historyCheckpoint: null,
    now: t3 }));
  const none = await storage.saveGmailConnection(connection({ emailAddress: 'other@uckele.test',
    historyCheckpoint: '9500', now: t4 }));
  assert.equal(none.history_checkpoint, null);
});

test('send control set is revisioned, audited, and rejects a stale revision with send_control_conflict', async (t) => {
  const { storage, database } = openStorage(t);
  const off = { enabled: false, valueDigest: null, policyVersion: null, changedAt: null,
    changedBy: null, revision: 0 };
  assert.deepEqual(await storage.getPursueSendControls(),
    { liveSending: off, contactRule: off, wordingApproval: off });

  const wordingDigest = hex('wording');
  const approved = await storage.setPursueSendControl({ controlKey: 'wording_approval', enabled: true,
    valueDigest: wordingDigest, policyVersion: 'pursue-cim-initial-v1', expectedRevision: 0,
    actor: 'owner', reason: 'approved copy', now: at });
  assert.deepEqual(approved, { enabled: true, valueDigest: wordingDigest,
    policyVersion: 'pursue-cim-initial-v1', changedAt: at, changedBy: 'owner', revision: 1 });

  const ruleOn = await storage.setPursueSendControl({ controlKey: 'contact_rule', enabled: true,
    valueDigest: hex('policy'), policyVersion: 'listing-broker-inquiry-v1', expectedRevision: 0,
    actor: 'owner', reason: 'standing rule', now: at });
  assert.equal(ruleOn.revision, 1);
  const ruleOff = await storage.setPursueSendControl({ controlKey: 'contact_rule', enabled: false,
    valueDigest: null, policyVersion: 'listing-broker-inquiry-v1', expectedRevision: 1,
    actor: 'owner', reason: 'pause', now: later });
  assert.equal(ruleOff.revision, 2);
  assert.equal(ruleOff.enabled, false);

  await assert.rejects(storage.setPursueSendControl({ controlKey: 'contact_rule', enabled: true,
    valueDigest: null, policyVersion: 'listing-broker-inquiry-v1', expectedRevision: 1,
    actor: 'owner', reason: 'stale', now: later }), (error) => error.code === 'send_control_conflict'
    && error.message === 'send_control_conflict');
  await assert.rejects(storage.setPursueSendControl({ controlKey: 'live_sending', enabled: true,
    expectedRevision: 3, actor: 'owner', reason: 'stale first write', now: later }),
  (error) => error.code === 'send_control_conflict');
  await assert.rejects(storage.setPursueSendControl({ controlKey: 'outbound_everything', enabled: true,
    expectedRevision: 0, actor: 'owner', reason: '', now: later }), /controlKey/);
  await assert.rejects(storage.setPursueSendControl({ controlKey: 'wording_approval', enabled: true,
    valueDigest: null, expectedRevision: 1, actor: 'owner', reason: '', now: later }), /valueDigest/);

  const controls = await storage.getPursueSendControls();
  assert.deepEqual(controls.liveSending, off);
  assert.deepEqual(controls.wordingApproval, approved);
  assert.deepEqual(controls.contactRule, ruleOff);

  const audit = database.prepare(`SELECT id, event_type, prior_state, next_state, reason_code,
    authority_digest, actor, source, occurred_at, metadata
    FROM deal_hunter_cim_audit_events WHERE event_type = 'send-control-changed'
    ORDER BY occurred_at, id`).all()
    .map((row) => ({ ...row, metadata: JSON.parse(row.metadata) }));
  assert.deepEqual(audit, [
    { id: 'send-control:contact_rule:1', event_type: 'send-control-changed', prior_state: 'off',
      next_state: 'on', reason_code: 'contact_rule', authority_digest: hex('policy'), actor: 'owner',
      source: 'pursue-send-controls', occurred_at: at,
      metadata: { controlKey: 'contact_rule', revision: 1, policyVersion: 'listing-broker-inquiry-v1',
        valueDigest: hex('policy'), reason: 'standing rule' } },
    { id: 'send-control:wording_approval:1', event_type: 'send-control-changed', prior_state: 'off',
      next_state: 'on', reason_code: 'wording_approval', authority_digest: wordingDigest, actor: 'owner',
      source: 'pursue-send-controls', occurred_at: at,
      metadata: { controlKey: 'wording_approval', revision: 1, policyVersion: 'pursue-cim-initial-v1',
        valueDigest: wordingDigest, reason: 'approved copy' } },
    { id: 'send-control:contact_rule:2', event_type: 'send-control-changed', prior_state: 'on',
      next_state: 'off', reason_code: 'contact_rule', authority_digest: null, actor: 'owner',
      source: 'pursue-send-controls', occurred_at: later,
      metadata: { controlKey: 'contact_rule', revision: 2, policyVersion: 'listing-broker-inquiry-v1',
        valueDigest: null, reason: 'pause' } },
  ]);
});

test('provider outcome accepts gmail and still rejects unknown providers', async (t) => {
  const { storage } = openStorage(t);
  const finalize = (provider) => storage.finalizeCimTransmission({ transmissionId: 'missing-transmission',
    payloadDigest: hex('payload'), expectedRowVersion: 1, outcome: 'accepted', provider,
    providerMessageId: '18c2f0a1b2c3d4e5', providerResultCode: 'accepted', actor: 'pursue-cim-sender',
    now: at });
  // An ambiguity between two provider identities exercises the per-identity provider check too.
  const reconcile = (provider, identityProvider = provider) => storage.reconcileCimTransmission({
    transmissionId: 'missing-transmission', payloadDigest: hex('payload'), expectedRowVersion: 1,
    outcome: 'ambiguous', provider, providerResultCode: 'multiple-sent',
    evidenceType: 'gmail-find-sent', evidenceId: 'evidence-1', evidenceDigest: hex('evidence'),
    actor: 'pursue-cim-sender', now: at,
    providerIdentities: ['18c2f0a1b2c3d4e5', '18c2f0a1b2c3d4e6'].map((providerMessageId, index) => ({
      provider: identityProvider, providerMessageId, evidenceId: `evidence-${index}`,
      evidenceDigest: hex(`evidence-${index}`) })) });
  const resolve = (provider) => storage.resolvePursueCimInboundEvidence({ replyToAddresses: [], provider,
    providerMessageIds: [], rfcMessageIds: [], taggedConversationId: '', taggedTransmissionId: '',
    taggedTouchIds: [] });

  for (const provider of ['resend', 'gmail']) {
    const finalized = await finalize(provider);
    assert.equal(finalized.conflict, true, `${provider} finalize passes validation`);
    assert.equal(finalized.applied, false);
    const reconciled = await reconcile(provider);
    assert.equal(reconciled.conflict, true, `${provider} reconcile passes validation`);
    assert.equal((await resolve(provider)).exact, false);
  }
  for (const provider of ['sendgrid', 'Gmail', '', undefined]) {
    await assert.rejects(finalize(provider), /approved Resend adapter or the approved Gmail adapter/);
    await assert.rejects(reconcile(provider), /approved Resend adapter or the approved Gmail adapter/);
    await assert.rejects(resolve(provider), /approved Resend adapter or the approved Gmail adapter/);
  }
  await assert.rejects(reconcile('gmail', 'sendgrid'), /Invalid provider identity conflict evidence/);
  await assert.rejects(reconcile('gmail', null), /Invalid provider identity conflict evidence/);
});

test('open gmail conversations list excludes terminal conversations', async (t) => {
  const { storage, database } = openStorage(t);
  seedConversation(database, 'open');
  seedConversation(database, 'ambiguous', { conversationState: 'provider-ambiguous',
    campaignState: 'provider-ambiguous' });
  seedConversation(database, 'no-thread');
  seedConversation(database, 'responded', { conversationState: 'responded', campaignState: 'responded' });
  seedConversation(database, 'stopped', { conversationState: 'stopped', campaignState: 'stopped' });
  seedConversation(database, 'closed', { conversationState: 'closed', campaignState: 'expired' });
  assert.equal(database.prepare(`SELECT gmail_thread_id FROM deal_hunter_broker_conversations
    WHERE id = 'conversation-open'`).get().gmail_thread_id, null);

  for (const suffix of ['open', 'ambiguous', 'responded', 'stopped', 'closed']) {
    const result = await storage.setCimConversationGmailThread({ conversationId: `conversation-${suffix}`,
      gmailThreadId: `thread${suffix}`, now: later });
    assert.deepEqual(result, { applied: true, replay: false, conflict: false });
  }
  assert.deepEqual(await storage.setCimConversationGmailThread({ conversationId: 'conversation-open',
    gmailThreadId: 'threadopen', now: later }), { applied: false, replay: true, conflict: false });
  assert.deepEqual(await storage.setCimConversationGmailThread({ conversationId: 'conversation-open',
    gmailThreadId: 'threadother', now: later }), { applied: false, replay: false, conflict: true });
  await assert.rejects(storage.setCimConversationGmailThread({ conversationId: 'conversation-missing',
    gmailThreadId: 'threadx', now: later }), /Unknown Pursue CIM conversation/);
  await assert.rejects(storage.setCimConversationGmailThread({ conversationId: 'conversation-no-thread',
    gmailThreadId: 'bad thread id', now: later }), /gmailThreadId/);
  const stored = database.prepare(`SELECT gmail_thread_id, updated_at, row_version
    FROM deal_hunter_broker_conversations WHERE id = 'conversation-open'`).get();
  assert.deepEqual(stored, { gmail_thread_id: 'threadopen', updated_at: later, row_version: 1 },
    'the thread write leaves the terminal-writer row version alone');

  assert.deepEqual(await storage.listOpenGmailConversations(), [
    { conversationId: 'conversation-ambiguous', gmailThreadId: 'threadambiguous',
      campaignId: 'campaign-ambiguous', recipientFingerprint: hex('recipient-ambiguous') },
    { conversationId: 'conversation-open', gmailThreadId: 'threadopen',
      campaignId: 'campaign-open', recipientFingerprint: hex('recipient-open') },
  ]);
});

test('gmail-thread evidence resolves the conversation that owns the thread, ahead of other methods', async (t) => {
  const { storage, database } = openStorage(t);
  seedConversation(database, 'a');
  seedConversation(database, 'b');
  await storage.setCimConversationGmailThread({ conversationId: 'conversation-a',
    gmailThreadId: 'gmail-thread-a', now: at });
  const resolve = (extra = {}) => storage.resolvePursueCimInboundEvidence({ replyToAddresses: [],
    provider: 'gmail', providerMessageIds: [], rfcMessageIds: [], taggedConversationId: '',
    taggedTransmissionId: '', taggedTouchIds: [], ...extra });
  const exact = await resolve({ gmailThreadIds: ['gmail-thread-a'] });
  assert.equal(exact.exact, true);
  assert.equal(exact.method, 'gmail-thread');
  assert.equal(exact.conversation.id, 'conversation-a');
  assert.deepEqual(exact.campaignIds, ['campaign-a']);
  // Gmail-thread comes first even when a protected tag names the same conversation.
  assert.equal((await resolve({ gmailThreadIds: ['gmail-thread-a'],
    taggedConversationId: 'conversation-a' })).method, 'gmail-thread');
  // Evidence for two conversations is ambiguous.
  const conflicting = await resolve({ gmailThreadIds: ['gmail-thread-a'],
    taggedConversationId: 'conversation-b' });
  assert.equal(conflicting.ambiguous, true);
  assert.deepEqual(conflicting.candidateConversations.map(({ id }) => id),
    ['conversation-a', 'conversation-b']);
  assert.equal((await resolve({ gmailThreadIds: ['unknown-thread'] })).method, 'none');
  // Commands without the key (webhook evidence) are unchanged.
  assert.equal((await resolve()).method, 'none');
  await assert.rejects(resolve({ gmailThreadIds: ['x', 'x'] }), /must not contain duplicates/);
  await assert.rejects(resolve({ gmailThreadIds: 'gmail-thread-a' }), /bounded array/);
});

test('gmail reply messages are recorded once with classification, ids and a fingerprint only', async (t) => {
  const { storage, database } = openStorage(t);
  seedConversation(database, 'a');
  const row = { gmailMessageId: '18c2f0a1b2c3d4e5', gmailThreadId: 'gmail-thread-a',
    conversationId: 'conversation-a', classification: 'reply', fromFingerprint: hex('broker'),
    messageAt: at, applied: false, now: later };
  // Recorded pending before its effect, then settled; a settled row never returns to pending.
  assert.deepEqual(await storage.recordGmailReplyMessage(row), { applied: true, replay: false });
  assert.deepEqual(await storage.recordGmailReplyMessage(row), { applied: false, replay: true });
  assert.deepEqual((await storage.listPendingGmailReplyMessages({ limit: 10 }))
    .map(({ gmailMessageId, applied }) => [gmailMessageId, applied]), [['18c2f0a1b2c3d4e5', false]]);
  assert.deepEqual(await storage.recordGmailReplyMessage({ ...row, applied: true,
    classification: 'stop' }), { applied: true, replay: false });
  assert.deepEqual(await storage.recordGmailReplyMessage({ ...row, applied: true }),
    { applied: false, replay: true });
  assert.deepEqual(await storage.recordGmailReplyMessage(row), { applied: false, replay: true });
  assert.deepEqual(await storage.listPendingGmailReplyMessages(), []);
  assert.deepEqual(await storage.listGmailReplyMessages({
    gmailMessageIds: ['18c2f0a1b2c3d4e5', 'unknown'] }), [{ gmailMessageId: '18c2f0a1b2c3d4e5',
    gmailThreadId: 'gmail-thread-a', conversationId: 'conversation-a', classification: 'reply',
    fromFingerprint: hex('broker'), messageAt: at, processedAt: later, applied: true }]);
  assert.deepEqual(await storage.listGmailReplyMessages({ gmailMessageIds: [] }), []);
  await assert.rejects(storage.recordGmailReplyMessage({ ...row, gmailMessageId: 'x',
    classification: 'body' }), /Invalid classification/);
  await assert.rejects(storage.recordGmailReplyMessage({ ...row, gmailMessageId: 'y',
    fromFingerprint: 'broker@example.test' }), /Invalid fromFingerprint/);
  await assert.rejects(storage.recordGmailReplyMessage({ ...row, gmailMessageId: 'bad id' }),
    /Invalid gmailMessageId/);
  await assert.rejects(storage.listGmailReplyMessages({ gmailMessageIds: ['a', 'a'] }),
    /Invalid gmailMessageIds/);
  await assert.rejects(storage.recordGmailReplyMessage({ ...row, gmailMessageId: 'z',
    applied: 'yes' }), /Invalid applied/);
  await assert.rejects(storage.listPendingGmailReplyMessages({ limit: 0 }), /Invalid limit/);
  assert.deepEqual(await storage.listGmailConversationSentIdentities({
    conversationIds: ['conversation-a'] }), []);
  assert.deepEqual(await storage.listGmailPendingReplyConversationIds(), []);
  await assert.rejects(storage.listGmailConversationSentIdentities({ conversationIds: 'x' }),
    /Invalid conversationIds/);
});

test('pending reply conversations are listed distinct and uncapped, beyond any page of pending rows', async (t) => {
  const { storage, database } = openStorage(t);
  for (const suffix of ['a', 'b', 'c']) seedConversation(database, suffix);
  const base = Date.parse(later);
  const record = (suffix, index, applied = false) => storage.recordGmailReplyMessage({
    gmailMessageId: `msg-${suffix}-${index}`, gmailThreadId: `gmail-thread-${suffix}`,
    conversationId: `conversation-${suffix}`, classification: 'reply', fromFingerprint: null,
    messageAt: null, applied, now: new Date(base + index * 1000).toISOString() });
  for (let index = 0; index < 201; index += 1) await record('a', index);
  await record('b', 300);
  await record('c', 301, true);
  assert.equal((await storage.listPendingGmailReplyMessages({ limit: 200 }))
    .some((row) => row.conversationId === 'conversation-b'), false);
  assert.deepEqual(await storage.listGmailPendingReplyConversationIds(),
    ['conversation-a', 'conversation-b']);
});

test('gmail signature snapshot: stored on success, kept with the code on a failed refresh', async (t) => {
  const { storage, database } = openStorage(t);
  assert.equal(await storage.getGmailSignature(), null);

  const failedFirst = await storage.recordGmailSignatureRefresh({ ok: false, errorCode: 'gmail_timeout', now: at });
  assert.deepEqual(failedFirst, { loaded: false, sendAsEmail: null, html: null, text: null, digest: null,
    fetchedAt: null, lastAttemptAt: at, lastErrorCode: 'gmail_timeout' });

  const snapshot = { sendAsEmail: 'owner@uckele.test', html: '<b>Pat Example</b>', text: 'Pat Example',
    digest: hex('<b>Pat Example</b>') };
  const stored = await storage.recordGmailSignatureRefresh({ ok: true, ...snapshot, now: at });
  assert.deepEqual(stored, { loaded: true, ...snapshot, fetchedAt: at, lastAttemptAt: at, lastErrorCode: null });

  const kept = await storage.recordGmailSignatureRefresh({ ok: false, errorCode: 'gmail_503', now: later });
  assert.deepEqual(kept, { ...stored, lastAttemptAt: later, lastErrorCode: 'gmail_503' });
  assert.deepEqual(await storage.getGmailSignature(), kept);

  const empty = await storage.recordGmailSignatureRefresh({ ok: true, sendAsEmail: 'owner@uckele.test',
    html: '', text: '', digest: hex(''), errorCode: 'gmail_signature_too_large', now: later });
  assert.equal(empty.html, '');
  assert.equal(empty.lastErrorCode, 'gmail_signature_too_large');
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM deal_hunter_gmail_signatures').get().n, 1);

  for (const bad of [{ ok: false, now: at }, { ok: false, errorCode: 'Bad Code', now: at },
    { ok: true, ...snapshot, digest: 'nope', now: at }, { ok: true, ...snapshot, html: 1, now: at },
    { ok: true, ...snapshot, sendAsEmail: ' x@y.z', now: at }, { ok: 'yes', now: at }]) {
    await assert.rejects(storage.recordGmailSignatureRefresh(bad), /Invalid/);
  }
});

/**
 * A PostgREST stand-in over the same SQLite rows: the select, filter, order and range calls the
 * Supabase adapter makes, with PostgREST's cap of 1000 rows a response.
 */
function postgrestOver(database, reads = []) {
  // A JSON path as PostgREST takes it, column->a->>b, in a select (with an alias) or a filter.
  const jsonPath = (text, alias = '') => text.replace(
    new RegExp(`${alias && '([a-z_]+):'}([a-z_]+)((?:->[A-Za-z]+)*)->>([A-Za-z_]+)`, 'g'), (...match) => {
      const [name, column, keys, last] = alias ? match.slice(1) : ['', ...match.slice(1)];
      return `CASE WHEN json_valid(${column}) THEN json_extract(${column},
        '$${keys.replaceAll('->', '.')}.${last}') END${alias && ` AS ${name}`}`;
    });
  // What pursuit_tracker_list_v1 returns, but for the parts no broker contact reads.
  const rpc = async (name, { p_command: command }) => {
    assert.equal(name, 'pursuit_tracker_list_v1');
    const rows = (sql, id) => database.prepare(sql).all(id);
    return { error: null, data: command.opportunityIds.map((id) => ({ opportunity_id: id,
      decisions: rows(`SELECT id, action, created_at FROM deal_hunter_owner_decision_events
        WHERE opportunity_id = ? ORDER BY created_at, id`, id),
      campaign: rows('SELECT * FROM deal_hunter_cim_campaigns WHERE opportunity_id = ? ORDER BY generation DESC', id)[0],
      crm: rows(`SELECT ${jsonPath(`diligence_stage:metadata->diligence->>stage,
          diligence_updated_at:metadata->diligence->>updated_at,
          pipeline_stage:metadata->acquisitionCommand->>pipelineStage,
          pipeline_updated_at:metadata->acquisitionCommand->>updatedAt`, 'alias')} FROM contact_submissions
        WHERE id = (SELECT crm_submission_id FROM deal_hunter_cim_campaigns WHERE opportunity_id = ?)`, id)[0],
      events: rows('SELECT * FROM deal_hunter_pursuit_stage_events WHERE opportunity_id = ? ORDER BY created_at, id', id),
    })) };
  };
  return { rpc, from(table) {
    const where = [];
    const values = [];
    const orders = [];
    let columns = '*';
    let limited = -1;
    const query = {
      select(list) {
        columns = jsonPath(list, 'alias');
        return query;
      },
      // A jsonb column holding every one of the items in `json`. Like PostgREST, only JSON text
      // works: an array is sent as cs.{a,b}, which a jsonb column rejects.
      contains(column, json) {
        assert.equal(typeof json, 'string', 'contains on a jsonb column takes JSON text, not an array');
        const items = JSON.parse(json);
        assert.ok(Array.isArray(items), 'contains on a JSON array column takes a JSON array');
        for (const item of items) {
          // (Postgres holds only valid JSON; text that isn't contains nothing.)
          where.push(`EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${column}) THEN ${column} ELSE '[]' END)
            WHERE json_each.value = ?)`);
          values.push(item);
        }
        return query;
      },
      in(column, items) {
        where.push(`${jsonPath(column)} IN (${items.map(() => '?').join(', ')})`);
        values.push(...items);
        return query;
      },
      ilike(column, pattern) {
        where.push(`${column} LIKE ? ESCAPE '\\'`);
        values.push(pattern);
        return query;
      },
      eq(column, value) {
        where.push(`${column} = ?`);
        values.push(value);
        return query;
      },
      neq(column, value) {
        where.push(`${column} <> ?`);
        values.push(value);
        return query;
      },
      is(column, value) {
        assert.equal(value, null);
        where.push(`${column} IS NULL`);
        return query;
      },
      order(column, { ascending = true } = {}) {
        orders.push(ascending ? column : `${column} DESC`);
        return query;
      },
      limit(count) { limited = count; return query; },
      // Awaiting the query itself reads its rows.
      then(resolve, reject) {
        try {
          resolve({ data: database.prepare(`SELECT ${columns} FROM ${table}
            ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${orders.join(', ')} LIMIT ?`)
            .all(...values, limited), error: null });
        } catch (error) { reject(error); }
      },
      async maybeSingle() {
        const { data } = await query;
        assert.ok(data.length <= 1, 'maybeSingle reads at most one row');
        return { data: data[0] ?? null, error: null };
      },
      async range(from, to) {
        assert.ok(orders.length > 0, 'a paged read is ordered');
        reads.push({ table, where: [...where] });
        const data = database.prepare(`SELECT ${columns} FROM ${table}
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${orders.join(', ')}
          LIMIT ? OFFSET ?`).all(...values, Math.min(to - from + 1, 1000), from);
        return { data, error: null };
      },
    };
    return query;
  } };
}

test('the final gate\'s latest refusal of one email reads the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.exec('PRAGMA foreign_keys = OFF');
  const event = database.prepare(`INSERT INTO deal_hunter_cim_audit_events (id, event_type, transmission_id,
    reason_code, actor, source, occurred_at, metadata) VALUES (?, ?, ?, ?, 'sender', 'test', ?, '{}')`);
  event.run('refusal-1', 'final-gate-blocked', 'transmission-a', 'outside_send_window', at);
  event.run('refusal-2', 'final-gate-blocked', 'transmission-a', 'outbox_changed', later);
  event.run('refusal-3', 'final-gate-blocked', 'transmission-b', 'payload_changed', later);
  event.run('prepared', 'transmission-prepared', 'transmission-c', null, later);
  for (const adapter of [storage, supabase]) {
    assert.deepEqual(await adapter.readLatestCimGateRefusal({ transmissionId: 'transmission-a' }),
      { reasonCode: 'outbox_changed', occurredAt: later });
    assert.equal(await adapter.readLatestCimGateRefusal({ transmissionId: 'transmission-c' }), null);
    await assert.rejects(adapter.readLatestCimGateRefusal({}));
  }
});

test('a job list can leave one job out before its limit, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  for (const [jobKey, jobName, minute] of [['backup:1', 'backup', 1], ['claim:1', 'claim', 2], ['claim:2', 'claim', 3],
    ['backup:2', 'backup', 4], ['claim:3', 'claim', 5]]) {
    await storage.claimScheduledJob({ jobKey, jobName, triggeredBy: 'test', claimToken: randomUUID(),
      nowIso: `2026-11-03T12:0${minute}:00.000Z` });
  }
  for (const adapter of [storage, supabase]) {
    const keys = async (options) => (await adapter.listScheduledJobs(options)).map((row) => row.job_key);
    assert.deepEqual(await keys({ limit: 2, excludeJobName: 'claim' }), ['backup:2', 'backup:1']);
    assert.deepEqual(await keys({ limit: 2 }), ['claim:3', 'backup:2']);
    assert.deepEqual(await keys({ limit: 2, jobName: 'claim' }), ['claim:3', 'claim:2']);
  }
});

test('broker contacts group every listing by address, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  for (const suffix of ['a', 'b', 'c', 'd', 'e']) seedConversation(database, suffix);
  const address = database.prepare(`UPDATE deal_hunter_broker_conversations SET recipient_address = ?,
    gmail_thread_id = ?, state = ? WHERE id = ?`);
  address.run('Jo_Lee@Firm.test', 'gmail-a', 'open', 'conversation-a');
  address.run('jo_lee@firm.test', null, 'provider-ambiguous', 'conversation-b');
  address.run('joXlee@firm.test', null, 'open', 'conversation-c');
  address.run('old@firm.test', 'gmail-d', 'responded', 'conversation-d');
  const campaign = database.prepare('UPDATE deal_hunter_cim_campaigns SET state = ? WHERE id = ?');
  campaign.run('provider-ambiguous', 'campaign-b');
  campaign.run('responded', 'campaign-d');
  campaign.run('stopped', 'campaign-e');
  database.exec('PRAGMA foreign_keys = OFF');
  const send = database.prepare(`INSERT INTO deal_hunter_cim_transmissions (id, conversation_id,
    member_digest, preparation_generation, payload_version, payload_digest, from_address, to_addresses,
    reply_to_address, subject, provider_idempotency_key, communication_id, outbox_id, state, release_state,
    provider_invocation_authorized_at, provider_seam_entered_at, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'v1', ?, 'owner@uckele.test', '[]', 'owner@uckele.test', 'Subject', ?, ?, ?, ?,
      'ordinary', ?, ?, ?, ?)`);
  const transmission = (id, conversation, state, seam, authorized = null) => send.run(id, conversation, hex(id),
    hex(id), `key-${id}`, `communication-${id}`, `outbox-${id}`, state, authorized, seam, at, at);
  transmission('t-accepted', 'conversation-a', 'accepted', '2026-11-03T15:30:00.000Z');
  transmission('t-ambiguous', 'conversation-b', 'ambiguous', '2026-11-03T15:10:00.000Z');
  transmission('t-pending', 'conversation-b', 'provider-pending', null, '2026-11-03T15:20:00.000Z');
  for (const state of ['prepared', 'final-gate-blocked', 'definitive-failure', 'cancelled-before-provider']) {
    transmission(`t-${state}`, 'conversation-a', state, null);
  }
  const reply = (gmailMessageId, conversationId, classification, from) => storage.recordGmailReplyMessage({
    gmailMessageId, gmailThreadId: 'gmail-x', conversationId, classification, fromFingerprint: hex(from),
    messageAt: at, applied: true, now: later });
  await reply('m-reply', 'conversation-a', 'reply', 'assistant@firm.test');
  await reply('m-auto', 'conversation-c', 'auto-reply', 'joxlee@firm.test');
  await reply('m-bounce', 'conversation-c', 'bounce', 'mailer-daemon@googlemail.com');
  // A second broker answers from an address the app has emailed about another listing.
  await reply('m-stop', 'conversation-a', 'stop', 'broker-e@example.test');

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.map((contact) => contact.address),
    ['broker-e@example.test', 'jo_lee@firm.test', 'joxlee@firm.test', 'old@firm.test']);
  const [second, jo, other, old] = all;
  assert.deepEqual(jo.conversations, [
    { conversationId: 'conversation-a', gmailThreadId: 'gmail-a', state: 'open' },
    { conversationId: 'conversation-b', gmailThreadId: null, state: 'provider-ambiguous' }]);
  assert.deepEqual(jo.openCampaigns, [
    { campaignId: 'campaign-a', conversationId: 'conversation-a', opportunityId: 'opportunity-a',
      state: 'active-follow-up', terminalRevision: 0, rowVersion: 1, closedBy: null },
    { campaignId: 'campaign-b', conversationId: 'conversation-b', opportunityId: 'opportunity-b',
      state: 'provider-ambiguous', terminalRevision: 0, rowVersion: 1, closedBy: null }]);
  // Only what the broker may have received counts, at the instant it was handed over.
  assert.deepEqual(jo.sends.map((item) => [item.transmissionId, item.at]), [
    ['t-ambiguous', '2026-11-03T15:10:00.000Z'], ['t-pending', '2026-11-03T15:20:00.000Z'],
    ['t-accepted', '2026-11-03T15:30:00.000Z']]);
  assert.deepEqual(jo.answers.map((item) => item.gmailMessageId), ['m-reply', 'm-stop']);
  assert.equal(jo.responded, false);
  // An auto-reply or a bounce is not an answer.
  assert.deepEqual([other.answers, other.responded, other.openCampaigns.length], [[], false, 1]);
  // A conversation that ended with a reply before messages were logged still counts.
  assert.deepEqual([old.answers, old.responded, old.openCampaigns], [[], true, []]);
  assert.deepEqual([second.answers.map((item) => item.gmailMessageId), second.openCampaigns], [['m-stop'], []]);

  // One address, in any case, without matching another through the underscore.
  assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: ' JO_lee@firm.test ' }), [jo]);
  assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: 'nobody@firm.test' }), []);
  await assert.rejects(storage.listPursueBrokerContacts({ recipientAddress: '' }), /Invalid recipientAddress/);
  // Someone who answered in another broker's thread is known by address before we ever email them.
  const [assistant] = await storage.listPursueBrokerContacts({ recipientAddress: 'Assistant@firm.test' });
  assert.deepEqual([assistant.address, assistant.conversations, assistant.answers.map((item) => item.gmailMessageId)],
    ['assistant@firm.test', [], ['m-reply']]);

  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'JO_lee@firm.test' }), [jo]);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'nobody@firm.test' }), []);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'assistant@firm.test' }), [assistant]);
});

test('broker contacts treat a +tag address as the same broker, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  for (const suffix of ['a', 'b', 'c', 'd']) seedConversation(database, suffix);
  const address = database.prepare('UPDATE deal_hunter_broker_conversations SET recipient_address = ? WHERE id = ?');
  address.run('Jo+Deals@Firm.test', 'conversation-a');
  address.run('jo@firm.test', 'conversation-b');
  address.run('jo.x@firm.test', 'conversation-c');
  address.run('joe+jo@firm.test', 'conversation-d');
  // An answer recorded under the exact tagged address the app wrote to still belongs to the broker.
  await storage.recordGmailReplyMessage({ gmailMessageId: 'm-tagged', gmailThreadId: 'gmail-x',
    conversationId: 'conversation-c', classification: 'reply', fromFingerprint: hex('jo+deals@firm.test'),
    messageAt: at, applied: true, now: later });

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.map((contact) => [contact.address, contact.variants,
    contact.conversations.map(({ conversationId }) => conversationId)]), [
    ['jo.x@firm.test', ['jo.x@firm.test'], ['conversation-c']],
    ['jo@firm.test', ['jo+deals@firm.test', 'jo@firm.test'], ['conversation-a', 'conversation-b']],
    ['joe@firm.test', ['joe+jo@firm.test', 'joe@firm.test'], ['conversation-d']]]);
  const jo = all[1];
  assert.deepEqual(jo.answers.map((item) => item.gmailMessageId), ['m-tagged']);
  for (const asked of ['jo@firm.test', 'JO+other@firm.test', ' jo+deals@firm.test']) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: asked }), [jo], asked);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: asked }), [jo], asked);
  }
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
});

test('one broker address: case, a name around it, a +tag, and for Gmail dots and googlemail.com aside', () => {
  for (const same of ['janedoe@gmail.com', ' Jane.Doe@Gmail.com', 'j.a.n.e.doe+deals@googlemail.com', 'janedoe@googlemail.com',
    'Jane Doe <Jane.Doe@gmail.com>', '"Doe, Jane (jane@firm.com)" <janedoe+x@gmail.com> ', '<janedoe@gmail.com>']) {
    assert.equal(normalizeBrokerAddress(same), 'janedoe@gmail.com', same);
  }
  for (const [address, key] of [['Jane.Doe+x@firm.com', 'jane.doe@firm.com'], ['jane.doe@gmail.com.test', 'jane.doe@gmail.com.test'],
    ['jane.doe@mygmail.com', 'jane.doe@mygmail.com'], ['+x@firm.com', '+x@firm.com'], ['...@gmail.com', '...@gmail.com'],
    ['no-at-sign', 'no-at-sign'], ['Jane <no address>', 'jane <no address>'], ['', ''], [null, '']]) {
    assert.equal(normalizeBrokerAddress(address), key, String(address));
  }
});

test('broker contacts treat every form of a Gmail address as the same broker, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  for (const suffix of ['a', 'b', 'c', 'd', 'e', 'f']) seedConversation(database, suffix);
  const address = database.prepare('UPDATE deal_hunter_broker_conversations SET recipient_address = ? WHERE id = ?');
  address.run('Jane.Doe@gmail.com', 'conversation-a');
  address.run('janedoe+deals@googlemail.com', 'conversation-b');
  address.run('janedoes@gmail.com', 'conversation-c');
  address.run('jane.doe@firm.test', 'conversation-d');
  address.run('janedoe@firm.test', 'conversation-e');
  // Nobody asked about this one: an unrelated Gmail broker.
  address.run('sam@gmail.com', 'conversation-f');
  await storage.recordGmailReplyMessage({ gmailMessageId: 'm-dotted', gmailThreadId: 'gmail-x',
    conversationId: 'broker-address:x', classification: 'reply', fromFingerprint: hex('janedoe@gmail.com'),
    messageAt: at, applied: true, now: later });
  // Emails sent another way: a CIM request to one form, and a CRM email to another the app uses.
  database.prepare(`INSERT INTO deal_hunter_cim_requests (id, created_at, updated_at, deal_key,
    recipient_email, status, provider_message_id, first_requested_at, first_provider_accepted_at)
    VALUES ('request-sent', ?, ?, 'deal:x', 'j.anedoe@gmail.com', 'sent', 'resend-1', ?, ?)`)
    .run('2026-10-20T08:00:00.000Z', at, '2026-10-20T08:00:00.000Z', '2026-10-20T08:00:00.000Z');

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.map((contact) => [contact.address, contact.variants,
    contact.conversations.map(({ conversationId }) => conversationId)]), [
    ['jane.doe@firm.test', ['jane.doe@firm.test'], ['conversation-d']],
    ['janedoe@firm.test', ['janedoe@firm.test'], ['conversation-e']],
    ['janedoe@gmail.com', ['jane.doe@gmail.com', 'janedoe+deals@googlemail.com', 'janedoe@gmail.com'],
      ['conversation-a', 'conversation-b']],
    ['janedoes@gmail.com', ['janedoes@gmail.com'], ['conversation-c']],
    ['sam@gmail.com', ['sam@gmail.com'], ['conversation-f']]]);
  const jane = all[2];
  assert.deepEqual(jane.answers.map((item) => item.gmailMessageId), ['m-dotted']);
  assert.equal(jane.firstContactAt, '2026-10-20T08:00:00.000Z');
  database.prepare(`INSERT INTO crm_communications (id, direction, channel, source, to_addresses, delivery_state,
    occurred_at, created_at, updated_at) VALUES ('email-1', 'outbound', 'email', 'crm',
    '["janedoe+deals@googlemail.com"]', 'delivered', '2026-10-05T12:00:00.000Z', ?, ?)`).run(at, at);
  jane.firstContactAt = '2026-10-05T12:00:00.000Z';
  for (const asked of ['janedoe@gmail.com', 'Jane.Doe@gmail.com', 'ja.nedoe+x@googlemail.com']) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: asked }), [jane], asked);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: asked }), [jane], asked);
  }
  assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: 'nobody@gmail.com' }), []);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'nobody@gmail.com' }), []);
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
});

test('a broker\'s answer recorded outside Gmail counts, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.exec('PRAGMA foreign_keys = OFF');
  const addresses = { a: 'jane.doe@gmail.com', b: 'jo@firm.test', c: 'sam@firm.test', d: 'lee@firm.test',
    e: 'kim@firm.test', f: 'quiet@firm.test' };
  for (const [suffix, address] of Object.entries(addresses)) {
    seedConversation(database, suffix);
    database.prepare('UPDATE deal_hunter_broker_conversations SET recipient_address = ? WHERE id = ?')
      .run(address, `conversation-${suffix}`);
  }
  const inbound = database.prepare(`INSERT INTO crm_communications (id, submission_id, direction, channel, source,
    from_address, occurred_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const logged = (id, from, { submission = null, direction = 'inbound', channel = 'email', source = 'manual',
    occurredAt = at } = {}) => inbound.run(id, submission, direction, channel, source, from, occurredAt, later, later);
  // Dots, +tag, case and a name aside; whoever recorded it; with or without a CRM record; years ago.
  logged('webhook', 'JaneDoe+x@googlemail.com', { source: 'resend-webhook' });
  logged('old', 'Jane Doe <j.anedoe@gmail.com>', { occurredAt: '2021-03-01T09:00:00.000Z' });
  logged('by-hand', 'Jo+CRM@Firm.test');
  // Logged without its sender: from the CRM record's broker.
  database.prepare(`INSERT INTO contact_submissions (id, created_at, updated_at, status, delivery_provider,
    delivery_status, crm_status, source, ip_hash, name, email, message, broker_email) VALUES ('submission-sam',
    ?, ?, 'new', 'none', 'none', 'none', 'test', 'x', 'Listing', 'x@firm.test', '', 'Sam <SAM@firm.test>')`).run(at, at);
  logged('no-sender', null, { submission: 'submission-sam' });
  // A CIM request already marked responded, with no communication recorded.
  const request = database.prepare(`INSERT INTO deal_hunter_cim_requests (id, created_at, updated_at, deal_key,
    recipient_email, status, request_state, responded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  request.run('request-answered', at, at, 'deal:lee', 'Lee+old@firm.test', 'responded', 'responded', later);
  request.run('request-by-state', at, at, 'deal:kim', 'kim@firm.test', 'sent', 'responded', null);
  // None of these is the broker's email.
  request.run('request-open', at, at, 'deal:quiet', 'quiet@firm.test', 'sent', 'provider_accepted', null);
  logged('call', 'quiet@firm.test', { channel: 'phone' });
  logged('ours', 'quiet@firm.test', { direction: 'outbound' });
  logged('someone-else', 'not.quiet@firm.test');
  logged('unknown', null);
  // Someone with no listing yet who wrote to us is known by address.
  logged('newcomer', 'new@firm.test');

  const all = await storage.listPursueBrokerContacts();
  const answers = Object.fromEntries(all.map((contact) => [contact.address, contact.otherAnswers]));
  assert.deepEqual(answers, {
    'janedoe@gmail.com': [{ id: 'crm-communication:old', at: '2021-03-01T09:00:00.000Z' },
      { id: 'crm-communication:webhook', at }],
    'jo@firm.test': [{ id: 'crm-communication:by-hand', at }],
    'sam@firm.test': [{ id: 'crm-communication:no-sender', at }],
    'lee@firm.test': [{ id: 'cim-request:request-answered', at: later }],
    'kim@firm.test': [{ id: 'cim-request:request-by-state', at }],
    'quiet@firm.test': [],
  });
  assert.deepEqual(all.map((contact) => [contact.address, brokerAnswered(contact)]),
    Object.entries(answers).map(([address, recorded]) => [address, recorded.length > 0]));
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  for (const contact of all) {
    const asked = { recipientAddress: contact.address.toUpperCase() };
    assert.deepEqual(await storage.listPursueBrokerContacts(asked), [contact], contact.address);
    assert.deepEqual(await supabase.listPursueBrokerContacts(asked), [contact], contact.address);
  }
  const [newcomer] = await storage.listPursueBrokerContacts({ recipientAddress: 'New@firm.test' });
  assert.deepEqual([newcomer.conversations, newcomer.otherAnswers, brokerAnswered(newcomer)],
    [[], [{ id: 'crm-communication:newcomer', at }], true]);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'New@firm.test' }), [newcomer]);
  assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: 'nobody@firm.test' }), []);
  assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: 'nobody@firm.test' }), []);
});

test('every email address in a typed sender is read, whatever is stuck to it', () => {
  for (const typed of ['jordan@firm.test', ' Jordan@Firm.test ', 'jordan@firm.test;', 'jordan@firm.test.', 'jordan@firm.test,',
    '(jordan@firm.test)', '[jordan@firm.test]', '"jordan@firm.test"', "'jordan@firm.test'", 'mailto:jordan@firm.test',
    'mailto:jordan@firm.test?subject=Hi', 'Jordan Lee <jordan@firm.test>', 'Jordan Lee <mailto:jordan@firm.test>',
    'Jordan Lee (jordan@firm.test)', 'From: jordan@firm.test (Jordan Lee)', 'Jordan jordan@firm.test!',
    'jordan@firm.test / cell 555-0100', '*jordan@firm.test*']) {
    assert.deepEqual(emailAddressesIn(typed), ['jordan@firm.test'], typed);
  }
  for (const both of ['pat@x.test, jordan@firm.test', 'pat@x.test;jordan@firm.test', 'pat@x.test jordan@firm.test',
    'pat@x.test/jordan@firm.test', 'pat@x.test|jordan@firm.test', 'Pat <pat@x.test>, Jordan <jordan@firm.test>.',
    'pat@x.test and (jordan@firm.test)']) {
    assert.deepEqual(emailAddressesIn(both), ['pat@x.test', 'jordan@firm.test'], both);
  }
  // The address a mail program puts in brackets comes first: it is the one that wrote.
  assert.deepEqual(emailAddressesIn('"pat@x.test" <jordan@firm.test>'), ['jordan@firm.test', 'pat@x.test']);
  assert.deepEqual(emailAddressesIn("jo.o'neil+x_1@mail-2.firm.co.test"), ["jo.o'neil+x_1@mail-2.firm.co.test"]);
  for (const none of ['', null, undefined, 'Pat Seller', 'jordan.lee@brokerfirm', '@firm.test', 'jordan@', 'a @ b.test']) {
    assert.deepEqual(emailAddressesIn(none), [], String(none));
  }
});

test('a sender typed by hand is read in full, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.exec('PRAGMA foreign_keys = OFF');
  database.prepare(`INSERT INTO contact_submissions (id, created_at, updated_at, status, delivery_provider,
    delivery_status, crm_status, source, ip_hash, name, email, message, broker_email) VALUES ('submission-record',
    ?, ?, 'new', 'none', 'none', 'none', 'test', 'x', 'Listing', 'x@firm.test', '', 'record@firm.test;')`).run(at, at);
  const addresses = { a: 'first@firm.test', b: 'second@firm.test', c: 'record@firm.test', d: 'quiet@firm.test' };
  for (const [suffix, address] of Object.entries(addresses)) {
    seedConversation(database, suffix);
    database.prepare('UPDATE deal_hunter_broker_conversations SET recipient_address = ? WHERE id = ?')
      .run(address, `conversation-${suffix}`);
  }
  const inbound = database.prepare(`INSERT INTO crm_communications (id, submission_id, direction, channel, source,
    from_address, metadata, occurred_at, created_at, updated_at)
    VALUES (?, 'submission-record', 'inbound', 'email', 'manual', ?, ?, ?, ?, ?)`);
  const logged = (id, stored, typed) => inbound.run(id, stored,
    typed === undefined ? 'not json' : JSON.stringify({ manualParticipants: { from: typed } }), at, at, at);
  // Rows saved before senders were read in full: the first address kept what was stuck to it, and the rest of
  // the field is only in the metadata.
  logged('two', 'first@firm.test,', 'first@firm.test, (Second+x@Firm.test).');
  logged('no-metadata', 'first@firm.test;');
  logged('name-only', null, 'Pat Seller');
  // Someone else entirely: not the record's broker.
  logged('someone-else', 'pat@seller.test', 'Pat Seller <pat@seller.test>');

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(Object.fromEntries(all.map((contact) => [contact.address, contact.otherAnswers.map(({ id }) => id)])), {
    'first@firm.test': ['crm-communication:no-metadata', 'crm-communication:two'],
    'second@firm.test': ['crm-communication:two'], 'record@firm.test': ['crm-communication:name-only'],
    'quiet@firm.test': [],
  });
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  for (const contact of all) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
  }
});

test('what the owner says in the tracker counts, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.exec('PRAGMA foreign_keys = OFF');
  for (const suffix of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) seedConversation(database, suffix);
  // Pursued deals without a campaign: one whose CRM record names broker f, one without a record, and
  // below one whose listing names its brokers too.
  const opportunity = database.prepare(`INSERT INTO deal_hunter_opportunities (opportunity_id, created_at, updated_at,
    canonical_name, identity_version, primary_submission_id) VALUES (?, ?, ?, 'No campaign', 'cim-identity-v1', ?)`);
  opportunity.run('opportunity-recorded', at, at, 'submission-f');
  opportunity.run('opportunity-unknown', at, at, null);
  database.prepare(`INSERT INTO contact_submissions (id, created_at, updated_at, status, delivery_provider,
    delivery_status, crm_status, source, ip_hash, name, email, message, broker_email) VALUES ('submission-f',
    ?, ?, 'new', 'none', 'none', 'none', 'test', 'x', 'Listing', 'x@firm.test', '', 'Broker F <broker-f@example.test>')`)
    .run(at, at);
  const minutes = (count) => new Date(Date.parse(at) + count * 60_000).toISOString();
  // What the listing says of its broker: its sources, and the owner's latest note when verified.
  const observed = database.prepare(`INSERT INTO deal_hunter_opportunity_source_observations (id, opportunity_id,
    source_id, source_name, source_record_id, field, value, observed_at, created_at, updated_at)
    VALUES (?, ?, ?, 'Sheet', 'row', ?, ?, ?, ?, ?)`);
  const noted = database.prepare(`INSERT INTO deal_hunter_opportunity_facts (id, opportunity_id, field, value, verified,
    actor, created_at, updated_at) VALUES (?, ?, 'broker_email', ?, ?, 'owner', ?, ?)`);
  opportunity.run('opportunity-listed', at, at, 'submission-f');
  observed.run('listed-1', 'opportunity-listed', 'sheet', 'broker_email', 'broker-g@example.test', at, at, at);
  observed.run('listed-2', 'opportunity-listed', 'site', 'broker_email', 'Listed@Firm.test', at, at, at);
  observed.run('listed-3', 'opportunity-listed', 'sheet', 'seller_email', 'seller@firm.test', at, at, at);
  noted.run('note-1', 'opportunity-listed', 'older@firm.test', 1, at, at);
  noted.run('note-2', 'opportunity-listed', 'noted@firm.test', 1, at, minutes(1));
  noted.run('note-3', 'opportunity-a', 'noted-a@firm.test', 1, at, at);
  opportunity.run('opportunity-unsure', at, at, null);
  noted.run('note-4', 'opportunity-unsure', 'sure@firm.test', 1, at, at);
  noted.run('note-5', 'opportunity-unsure', 'unsure@firm.test', 0, at, minutes(1));
  const insert = database.prepare(`INSERT INTO deal_hunter_pursuit_stage_events (id, idempotency_key, request_digest,
    opportunity_id, previous_event_id, kind, reply_type, from_stage, stage, acknowledged_reply_id,
    acknowledged_processed_at, actor, policy_version, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'cim-requested', ?, ?, ?, 'owner', 'pursuit-tracker-v1', ?)`);
  const previous = new Map();
  const says = (id, deal, kind, value, after) => {
    insert.run(id, `key-${id}`, hex(id), `opportunity-${deal}`, previous.get(deal) ?? 'genesis', kind,
      kind === 'reply-type' ? value : null,
      { 'reply-type': value === 'not-available' ? 'passed' : 'broker-replied', acknowledge: 'cim-requested' }[kind] ?? value,
      kind === 'acknowledge' ? value : null, kind === 'acknowledge' ? at : null, minutes(after));
    previous.set(deal, id);
  };
  // "Broker replied" is their answer for good, also once the deal is moved back.
  says('a-1', 'a', 'stage-move', 'broker-replied', 1);
  says('a-2', 'a', 'stage-move', 'cim-requested', 2);
  // Every kind of reply is an answer, "Not available" too, which also closes the deal.
  says('b-1', 'b', 'reply-type', 'not-available', 1);
  // "Passed" is about that deal alone, until it is moved back.
  says('c-1', 'c', 'stage-move', 'passed', 1);
  says('c-2', 'c', 'acknowledge', 'm-1', 2);
  says('d-1', 'd', 'stage-move', 'passed', 1);
  says('d-2', 'd', 'stage-move', 'cim-requested', 2);
  // Said before the owner pursued the deal again.
  says('e-1', 'e', 'stage-move', 'passed', -1);
  says('recorded-1', 'recorded', 'reply-type', 'question', 1);
  says('unknown-1', 'unknown', 'stage-move', 'broker-replied', 1);
  says('unsure-1', 'unsure', 'stage-move', 'broker-replied', 1);
  says('listed-1', 'listed', 'stage-move', 'broker-replied', 2);

  const all = await storage.listPursueBrokerContacts();
  const listed = { id: 'tracker-event:listed-1', at: minutes(2) };
  const written = all.filter((contact) => contact.conversations.length > 0);
  assert.deepEqual(written.map((contact) => [contact.address.slice(7, 8), contact.otherAnswers,
    contact.openCampaigns[0].closedBy]), [
    ['a', [{ id: 'tracker-event:a-1', at: minutes(1) }], null],
    ['b', [{ id: 'tracker-event:b-1', at: minutes(1) }], { id: 'tracker-event:b-1', at: minutes(1) }],
    ['c', [], { id: 'tracker-event:c-1', at: minutes(1) }],
    ['d', [], null], ['e', [], null],
    ['f', [{ id: 'tracker-event:recorded-1', at: minutes(1) }, listed], null], ['g', [listed], null]]);
  // A broker the app never wrote to is known all the same once the owner says they replied.
  assert.deepEqual(all.filter((contact) => !written.includes(contact)).map((contact) => [contact.address,
    contact.otherAnswers, contact.openCampaigns]),
  [['listed@firm.test', [listed], []], ['noted@firm.test', [listed], []]]);
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  for (const contact of all) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
  }
});

test('the stage on the CRM record counts like a tracker move, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.exec('PRAGMA foreign_keys = OFF');
  const minutes = (count) => new Date(Date.parse(at) + count * 60_000).toISOString();
  const record = database.prepare(`INSERT INTO contact_submissions (id, created_at, updated_at, status, delivery_provider,
    delivery_status, crm_status, source, ip_hash, name, email, message, broker_email, metadata) VALUES (?, ?, ?, 'new',
    'none', 'none', 'none', 'test', 'x', 'Listing', 'x@firm.test', '', ?, ?)`);
  const recorded = (suffix, metadata, broker = `broker-${suffix}@example.test`) =>
    record.run(`submission-${suffix}`, at, at, broker, typeof metadata === 'string' ? metadata : JSON.stringify(metadata));
  const diligence = (stage, after) => ({ diligence: { stage, updated_at: minutes(after) } });
  const pipeline = (stage, after) => ({ acquisitionCommand: { pipelineStage: stage, updatedAt: minutes(after) } });
  const closed = (suffix, after) => ({ id: `crm-stage:submission-${suffix}`, at: minutes(after) });
  const deals = [
    ['a', diligence('passed', 1), closed('a', 1)], ['b', diligence('nda-sent', 1), closed('b', 1)],
    ['c', pipeline('passed', 1), closed('c', 1)], ['d', diligence('cim-requested', 1), null],
    // From before the pursue.
    ['e', diligence('passed', -1), null],
    ['f', 'not json', null],
    // Moved back in the tracker since.
    ['g', diligence('passed', 1), null],
    ['h', pipeline('broker-replied', -1), null], ['i', pipeline('broker-replied', 1), closed('i', 1)],
    ['j', {}, null],
  ];
  for (const [suffix, metadata] of deals) {
    seedConversation(database, suffix);
    // A campaign's broker is who it writes to, whoever its record names now.
    recorded(suffix, metadata, suffix === 'i' ? 'broker-d@example.test' : undefined);
    database.prepare('UPDATE deal_hunter_cim_campaigns SET crm_submission_id = ? WHERE id = ?')
      .run(`submission-${suffix}`, `campaign-${suffix}`);
  }
  // A record of broker j that no campaign uses, and whose listing names broker f.
  recorded('loose', pipeline('broker-replied', 2), 'Broker J <broker-j@example.test>');
  database.prepare(`INSERT INTO deal_hunter_opportunities (opportunity_id, created_at, updated_at, canonical_name,
    identity_version, primary_submission_id) VALUES ('opportunity-loose', ?, ?, 'Loose', 'cim-identity-v1',
    'submission-loose')`).run(at, at);
  database.prepare(`INSERT INTO deal_hunter_opportunity_source_observations (id, opportunity_id, source_id, source_name,
    source_record_id, field, value, observed_at, created_at, updated_at) VALUES ('loose-1', 'opportunity-loose',
    'sheet', 'Sheet', 'row', 'broker_email', 'broker-f@example.test', ?, ?, ?)`).run(at, at, at);
  database.prepare(`INSERT INTO deal_hunter_pursuit_stage_events (id, idempotency_key, request_digest, opportunity_id,
    previous_event_id, kind, from_stage, stage, actor, policy_version, created_at) VALUES ('g-back', 'key-g', ?,
    'opportunity-g', 'genesis', 'stage-move', 'passed', 'cim-requested', 'owner', 'pursuit-tracker-v1', ?)`)
    .run(hex('g-back'), minutes(2));

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.map((contact) => [contact.address.slice(7, 8), contact.openCampaigns[0].closedBy]),
    deals.map(([suffix, , closedBy]) => [suffix, closedBy]));
  const answered = (suffix, after) => [{ id: `crm-stage:submission-${suffix}`, at: minutes(after) }];
  assert.deepEqual(all.filter(brokerAnswered).map((contact) => [contact.address.slice(7, 8), contact.otherAnswers]),
    [['f', answered('loose', 2)], ['h', answered('h', -1)], ['i', answered('i', 1)], ['j', answered('loose', 2)]]);
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  for (const contact of all) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
  }
});

test('a campaign stopped because its broker wrote is their answer on its own, the same from both adapters', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  const ended = [['a', 'stopped', 'broker_replied_elsewhere', true], ['b', 'responded', 'reply_received', true],
    ['c', 'stopped', 'campaign_stopped', false], ['d', 'stopped', 'owner_replied', false]];
  for (const [suffix, state, reason] of ended) {
    seedConversation(database, suffix);
    database.prepare('UPDATE deal_hunter_cim_campaigns SET state = ?, reason_code = ? WHERE id = ?')
      .run(state, reason, `campaign-${suffix}`);
  }
  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.map((contact) => [contact.address, brokerAnswered(contact)]),
    ended.map(([suffix, , , answered]) => [`broker-${suffix}@example.test`, answered]));
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  for (const contact of all) {
    assert.deepEqual(await storage.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
    assert.deepEqual(await supabase.listPursueBrokerContacts({ recipientAddress: contact.address }), [contact]);
  }
});

test('a broker\'s mail counts from the listing\'s enrollment or the app\'s first email to them, whichever came first', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  for (const suffix of ['a', 'b', 'c']) seedConversation(database, suffix);
  database.prepare(`UPDATE deal_hunter_broker_conversations SET recipient_address = 'jo@firm.test'
    WHERE id IN ('conversation-a', 'conversation-b')`).run();
  const created = database.prepare('UPDATE deal_hunter_cim_campaigns SET created_at = ?, state = ? WHERE id = ?');
  created.run('2026-11-02T10:00:00.000Z', 'initial-pending', 'campaign-a');
  // A closed campaign's own start does not count; its emails would.
  created.run('2026-10-01T10:00:00.000Z', 'stopped', 'campaign-b');
  database.prepare(`UPDATE deal_hunter_pursuit_enrollments SET created_at = '2026-11-01T09:00:00.000Z'
    WHERE id = 'enrollment-a'`).run();
  const contactOf = async (adapter, address) => (await adapter.listPursueBrokerContacts({ recipientAddress: address }))[0];
  assert.equal((await contactOf(storage, 'jo@firm.test')).firstContactAt, '2026-11-01T09:00:00.000Z');
  assert.equal((await contactOf(storage, 'broker-c@example.test')).firstContactAt, at);

  // A Stage 1 CIM request the provider accepted, to a +tag form of the address, case aside.
  const request = database.prepare(`INSERT INTO deal_hunter_cim_requests (id, created_at, updated_at, deal_key,
    recipient_email, status, provider_message_id, first_requested_at, first_provider_accepted_at)
    VALUES (?, ?, ?, 'deal:x', ?, ?, ?, ?, ?)`);
  request.run('request-sent', '2026-10-20T08:00:00.000Z', at, 'Jo+Listings@Firm.test', 'sent', 'resend-1',
    '2026-10-20T08:00:00.000Z', '2026-10-20T08:01:00.000Z');
  // One that never reached the provider does not count.
  request.run('request-failed', '2026-09-01T08:00:00.000Z', at, 'jo@firm.test', 'failed', null, null, null);
  assert.equal((await contactOf(storage, 'jo@firm.test')).firstContactAt, '2026-10-20T08:01:00.000Z');

  // An earlier outbound CRM email the provider accepted; a draft or a failed one does not count.
  const email = database.prepare(`INSERT INTO crm_communications (id, direction, channel, source, to_addresses,
    delivery_state, occurred_at, created_at, updated_at) VALUES (?, ?, 'email', 'crm', ?, ?, ?, ?, ?)`);
  email.run('email-delivered', 'outbound', '["sam@else.test","jo@firm.test"]', 'delivered', '2026-10-05T12:00:00.000Z', at, at);
  email.run('email-failed', 'outbound', '["jo@firm.test"]', 'failed', '2026-09-02T12:00:00.000Z', at, at);
  email.run('email-draft', 'outbound', '["jo@firm.test"]', 'not-attempted', '2026-09-03T12:00:00.000Z', at, at);
  email.run('email-inbound', 'inbound', '["jo@firm.test"]', 'delivered', '2026-09-04T12:00:00.000Z', at, at);
  email.run('email-unparsable', 'outbound', 'not json', 'delivered', '2026-09-05T12:00:00.000Z', at, at);
  const jo = await contactOf(storage, 'jo@firm.test');
  assert.equal(jo.firstContactAt, '2026-10-05T12:00:00.000Z');
  assert.equal((await contactOf(storage, 'broker-c@example.test')).firstContactAt, at);

  const all = await storage.listPursueBrokerContacts();
  assert.deepEqual(all.find((contact) => contact.address === 'jo@firm.test'), jo);
  assert.deepEqual(await supabase.listPursueBrokerContacts(), all);
  assert.deepEqual(await contactOf(supabase, 'JO+x@firm.test'), jo);

  // A CRM email counts when it went to a form of the address the app knows for this broker: one
  // a listing or a CIM request used. Another +tag form, never used for them, does not.
  email.run('email-other-form', 'outbound', '["jo+crm@firm.test"]', 'delivered', '2026-09-10T12:00:00.000Z', at, at);
  assert.deepEqual(await contactOf(storage, 'jo@firm.test'), jo);
  email.run('email-request-form', 'outbound', '["jo+listings@firm.test"]', 'delivered', '2026-09-15T12:00:00.000Z', at, at);
  const earlier = await contactOf(storage, 'jo@firm.test');
  assert.equal(earlier.firstContactAt, '2026-09-15T12:00:00.000Z');
  assert.deepEqual(await storage.listPursueBrokerContacts(), await supabase.listPursueBrokerContacts());
  assert.deepEqual((await storage.listPursueBrokerContacts()).find((contact) => contact.address === 'jo@firm.test'),
    earlier);
  // Supabase reads only the sent CRM emails to those forms for one broker.
  const reads = [];
  const scoped = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database, reads) });
  assert.deepEqual(await contactOf(scoped, 'jo@firm.test'), earlier);
  const crmReads = reads.filter((read) => read.table === 'crm_communications'
    && !read.where.some((clause) => /^(from_address|source) /.test(clause)));
  assert.ok(crmReads.length > 0);
  assert.ok(crmReads.every((read) => read.where.some((clause) => clause.startsWith('EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(to_addresses)'))),
    JSON.stringify(crmReads));
});

test('the Supabase broker contact read pages past 1000 rows', async (t) => {
  const { storage, database } = openStorage(t);
  const supabase = createSupabaseStorage({ storage: { supabaseUrl: 'https://example.test',
    supabaseServiceRoleKey: 'synthetic' } }, { client: postgrestOver(database) });
  database.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1205)
    INSERT INTO deal_hunter_broker_conversations (id, recipient_authority_id, recipient_fingerprint,
      recipient_address, sender_policy_version, reply_policy_version, reply_alias_token_digest,
      rfc_thread_key, state, batching_policy_version, created_at, updated_at)
    SELECT 'conversation-' || i, 'authority', ?, 'broker-' || i || '@example.test', 'v1', 'v1',
      printf('%064d', i), 'thread-' || i, 'open', 'batching-off-v1', ?, ? FROM n`).run(hex('r'), at, at);
  const contacts = await supabase.listPursueBrokerContacts();
  assert.equal(contacts.length, 1205);
  assert.deepEqual(contacts, await storage.listPursueBrokerContacts());
});
