// The scheduled Pursue sender (spec 2026-11-03 §5). One run, in a fixed order:
//   0. the owner's Gmail signature is refreshed from Gmail (a failure keeps the stored one);
//   1. readiness: not ready sends nothing;
//   2. the day-28 expiry sweep;
//   3. sends whose provider seam was entered but never recorded an outcome are reconciled
//      through Gmail's own Sent mail (findSent), never sent again (Review Focus 3);
//   3b. Gmail replies recorded by the reply poller but not yet applied are applied, so a
//      conversation reopened by step 3 stops before its next follow-up;
//   3c. when something is due, a full reply poll of its own (pursueCimReplyPoller.js): new mail
//      from any broker we have emailed stops everything to that broker before anything is sent.
//      If it fails, nothing is sent in this run, initial emails included. A broker whose own mail
//      alone could not be searched gets nothing in this run (broker_mail_unchecked), and an
//      address the search cannot take is never emailed at all (broker_address_unsearchable).
//      With nothing due, the run ends here;
//   4. initial emails inside their campaign's weekday 08:00-17:00 local window;
//   5. due follow-ups, only while reply checking is on and has completed a run in the last
//      30 minutes (otherwise each is held with reply_poller_off or reply_poller_stale).
// One broker address gets at most one email per local calendar day, initials and follow-ups
// together, across every listing (pursueBrokerContact.js). The one due first goes; the others are
// skipped with recipient_daily_limit, stay scheduled, and go out on a later day. The broker's day
// is claimed right before the last check, so runs that overlap never email one broker twice. A
// broker who has emailed the owner gets nothing at all (broker_already_replied).
// Sends go one at a time: prepare, check the prepared email's wording is still the current
// wording, ask Gmail about this broker's new mail once more and read their records again (a
// failed check holds only this broker: broker_mail_unchecked), issue the one-time authorization
// (only while Live sending is on), the final gate, then Gmail, then finalize or reconcile. A touch whose claim
// lapsed is picked up again (Ruling L); nothing that may have reached Gmail is ever prepared or
// sent again.
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { cimProviderUsesGmail, getConfig } from '../config.js';
import { sha256, stableCanonicalJson } from '../utils/security.js';
import { cimSearchableAddress } from './cimMailProvider.js';
import { loadBrokerMaterialsAuthority } from './dealHunterBrokerMaterials.js';
import { ownerBusinessDate } from './dealHunterFreshInboxPolicy.js';
import { createGmailCimProvider } from './gmailCimProvider.js';
import { normalizeBrokerAddress } from '../storage/gmailSendStorageContract.js';
import {
  BROKER_ADDRESS_UNSEARCHABLE,
  BROKER_DAILY_LIMIT,
  claimBrokerSendDay,
  readBrokerSendHold,
} from './pursueBrokerContact.js';
import { orchestratePursuitEnrollment } from './pursueCimEnrollment.js';
import { authorizePreparedCimTransmission } from './pursueCimFinalGate.js';
import { buildPursueFollowUpPayload, loadPursueFollowUpAuthority } from './pursueCimFollowUpHooks.js';
import { runCimFollowUpPreparation } from './pursueCimFollowUpPreparation.js';
import { prepareDueCimInitialTouch } from './pursueCimInitialPreparation.js';
import {
  createCimGmailReconciliationLookup,
  finalizeAuthorizedCimTransmission,
  reconcileCimProviderTransmission,
} from './pursueCimProvider.js';
import { readPursueCimProviderReadiness } from './pursueCimReadiness.js';
import {
  applyPendingPursueCimReplies,
  checkPursueBrokerMail,
  readPursueReplyPollerHold,
  runPursueCimReplyPoll,
} from './pursueCimReplyPoller.js';
import { pursueCimWordingDigest, pursueCimWordingTagValue } from './pursueCimTemplates.js';
import { refreshPursueEmailSignature, usablePursueSignature } from './pursueEmailSignature.js';

export const PURSUE_CIM_SENDER_ACTOR = 'pursue-cim-sender';
export const PURSUE_CIM_SENDER_QUOTA_JOB_NAME = 'pursue-cim-sender-quota';
const CLAIM_LEASE_MS = 4 * 60 * 1000;
const AUTHORIZATION_TTL_MS = 10 * 60 * 1000;
// A seam entered this recently may belong to a send still in flight in another process.
const RECONCILE_GRACE_MS = 10 * 60 * 1000;
const LIST_LIMIT = 100;
// Due emails are listed a page (LIST_LIMIT) at a time, up to this many pages a run, so one
// broker's many held emails never hide another broker's behind them.
const LIST_PAGES = 20;
const WINDOW_START_MINUTE = 8 * 60;
const WINDOW_END_MINUTE = 17 * 60;
// A follow-up picked up after its local due date goes out only in a weekday's 08:00 window.
const LATE_FOLLOW_UP_WINDOW_END_MINUTE = 9 * 60;
// Gate refusals that mean nothing else can be sent this run either.
const RUN_STOPPING_GATE_REFUSALS = new Set(['provider_readiness_unavailable', 'central_pause',
  'contact_rule_off', 'capability_inactive', 'profile_mismatch']);
const CODE = /^[a-z][a-z0-9_]{0,79}$/;
// Why a run sent nothing: it could not check the owner's mailbox for new broker mail first.
export const BROKER_MAIL_CHECK_FAILED = 'broker_mail_check_failed';
// Why one broker's email waits: their new mail could not be searched in this run.
export const BROKER_MAIL_UNCHECKED = 'broker_mail_unchecked';
// The release reason when prepared emails are re-prepared because the wording changed.
export const PURSUE_WORDING_CHANGED_RELEASE = 'pursue_wording_changed';

const digest = (value) => sha256(stableCanonicalJson(value));

function errorCode(error, fallback) {
  const candidate = typeof error?.code === 'string' ? error.code : String(error?.message ?? '');
  return CODE.test(candidate) ? candidate : fallback;
}

function isoInstant(value) {
  const at = new Date(value ?? Number.NaN);
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid Pursue sender instant');
  return at;
}

/** The campaign-local weekday send window (spec §5.2), the same rule the final gate applies. */
export function pursueSendWindow(at, timezone) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
    const minute = Number(parts.hour) * 60 + Number(parts.minute);
    return !['Sat', 'Sun'].includes(parts.weekday)
      && minute >= WINDOW_START_MINUTE && minute < WINDOW_END_MINUTE;
  } catch {
    return false;
  }
}

function localParts(at, timezone) {
  return Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
}

/**
 * The §5.2 follow-up rule. On its local due date (`dueLocal`, `YYYY-MM-DDTHH:MM:SS` local wall
 * time) a follow-up may go out anywhere in the weekday 08:00-17:00 window. After that date it
 * may go out only in a weekday's 08:00 window (08:00-08:59 local), never later in a day.
 */
export function pursueFollowUpSendable(at, timezone, dueLocal) {
  if (!pursueSendWindow(at, timezone)) return false;
  const dueDate = /^\d{4}-\d{2}-\d{2}/.exec(String(dueLocal ?? ''))?.[0];
  if (!dueDate) return false;
  try {
    const parts = localParts(at, timezone);
    const localDate = `${parts.year}-${parts.month}-${parts.day}`;
    if (localDate <= dueDate) return true;
    return Number(parts.hour) * 60 + Number(parts.minute) < LATE_FOLLOW_UP_WINDOW_END_MINUTE;
  } catch {
    return false;
  }
}

/**
 * Ruling M: a provider-pending transmission whose provider seam was never entered cannot have
 * reached Gmail (the seam is durable before any provider call). Ten minutes after its
 * authorization it is released back to scheduled, with no terminal event or campaign change.
 * A transmission whose seam was entered is never touched here.
 */
export async function releaseUnenteredPursueSends({ storage, providerProfile, now, clock,
  actor = PURSUE_CIM_SENDER_ACTOR, graceMs = RECONCILE_GRACE_MS, limit = 50 } = {}) {
  const outcome = { released: 0, skipped: {} };
  const skip = (reason) => { outcome.skipped[reason] = (outcome.skipped[reason] || 0) + 1; };
  if (typeof storage?.listCimUnenteredProviderPendingTransmissions !== 'function') return outcome;
  const instant = () => isoInstant(clock ? clock() : now ?? new Date());
  const authorizedBefore = new Date(instant().getTime() - graceMs).toISOString();
  for (const transmission of await storage.listCimUnenteredProviderPendingTransmissions({
    authorizedBefore, limit })) {
    if (!providerProfile || transmission.authorization_provider_profile !== providerProfile) continue;
    try {
      const result = await storage.releaseCimProviderPendingUnsent({
        transmissionId: transmission.id, payloadDigest: transmission.payload_digest,
        expectedRowVersion: Number(transmission.row_version), provider: 'gmail',
        providerResultCode: 'provider_seam_not_entered', actor,
        now: instant().toISOString() });
      if (result?.applied) outcome.released += 1;
      else if (!result?.replay) skip('release_conflict');
    } catch (error) {
      skip(errorCode(error, 'release_failed'));
    }
  }
  return outcome;
}

function quotaJobKey(businessDate) {
  return `pursue-cim-sender:provider-quota:${businessDate}`;
}

async function quotaMarked(storage, at) {
  if (typeof storage?.getScheduledJob !== 'function') return false;
  const job = await storage.getScheduledJob(quotaJobKey(ownerBusinessDate(at)));
  return Boolean(job);
}

// Gmail refused before acceptance for quota: no more sends this owner business day (§5.6).
async function markQuota(storage, at, actor) {
  const businessDate = ownerBusinessDate(at);
  const jobKey = quotaJobKey(businessDate);
  const claimToken = randomUUID();
  const nowIso = at.toISOString();
  const claim = await storage.claimScheduledJob({ jobKey, jobName: PURSUE_CIM_SENDER_QUOTA_JOB_NAME,
    triggeredBy: actor, claimToken, nowIso, metadata: { businessDate, reason: 'provider_quota' } });
  if (!(claim.applied ?? claim.claimed)) return;
  await storage.transitionScheduledJob({ jobKey, claimToken, expectedStatuses: ['pending'],
    status: 'completed', nowIso, completedAt: nowIso, metadataPatch: { stoppedFor: 'provider_quota' } });
}

/**
 * Moves every campaign past its day-28 local expiry to `expired` through the terminal-event
 * path, which cancels its scheduled touches and prepared transmissions (spec §5.4). Returns
 * how many campaigns it expired.
 */
export async function sweepExpiredPursueCampaigns({ storage, now = new Date(),
  actor = PURSUE_CIM_SENDER_ACTOR, limit = 100 } = {}) {
  if (typeof storage?.listExpiredCimCampaigns !== 'function'
    || typeof storage?.appendCimTerminalEvent !== 'function') {
    throw new Error('CIM expiry storage is unavailable');
  }
  const at = isoInstant(now).toISOString();
  let expired = 0;
  for (const campaign of await storage.listExpiredCimCampaigns({ now: at, limit })) {
    const localExpiryAt = new Date(campaign.local_expiry_at).toISOString();
    const evidence = { type: 'pursue-cim-campaign-expiry-v1', campaignId: campaign.id,
      localExpiryAt };
    try {
      const result = await storage.appendCimTerminalEvent({
        eventId: digest(evidence), scope: 'campaign', scopeId: campaign.id,
        expectedRevision: Number(campaign.terminal_revision),
        expectedRowVersion: Number(campaign.row_version),
        nextState: 'expired', reasonCode: 'campaign_expired', evidenceType: 'campaign-expiry',
        evidenceId: `campaign-expiry:${campaign.id}`.slice(0, 240),
        metadataDigest: digest(evidence), actor, source: PURSUE_CIM_SENDER_ACTOR,
        observedAt: localExpiryAt, now: at,
      });
      if (result?.applied) expired += 1;
    } catch {
      // One campaign's conflict never stops the sweep; the next run tries it again.
    }
  }
  return expired;
}

/**
 * Step 3 of a run (Review Focus 3): a transmission whose provider seam was entered more than
 * ten minutes ago and that never recorded an outcome may or may not be in Gmail. It is looked up
 * by its own Message-ID in the owner's Sent mail: found is reconciled as accepted; not found is
 * finalized ambiguous, which moves the campaign to provider-ambiguous for the owner. It is never
 * sent again. A failed lookup leaves it for the next run.
 */
export async function reconcileUnrecordedPursueSends({ storage, mailProvider, providerProfile,
  now, clock, actor = PURSUE_CIM_SENDER_ACTOR, config, graceMs = RECONCILE_GRACE_MS,
  limit = 50 } = {}) {
  const outcome = { reconciled: 0, ambiguous: 0, skipped: {} };
  const skip = (reason) => { outcome.skipped[reason] = (outcome.skipped[reason] || 0) + 1; };
  if (typeof storage?.listCimProviderPendingTransmissions !== 'function') return outcome;
  const instant = () => isoInstant(clock ? clock() : now ?? new Date());
  const enteredBefore = new Date(instant().getTime() - graceMs).toISOString();
  for (const transmission of await storage.listCimProviderPendingTransmissions({
    enteredBefore, limit })) {
    try {
      const authorization = await storage.getPursueCimLiveProviderAuthorization(transmission.id);
      if (!providerProfile || authorization?.provider_profile !== providerProfile) continue;
      const at = instant();
      const reconciled = await reconcileCimProviderTransmission({ storage, transmission,
        readProviderEvidence: createCimGmailReconciliationLookup({ mailProvider, storage,
          clock: () => at }),
        providerProfile, actor, now: at, configOverride: config });
      if (reconciled.resolved && reconciled.outcome === 'accepted') {
        outcome.reconciled += 1;
        continue;
      }
      if (reconciled.durableResult) {
        if (reconciled.outcome === 'ambiguous') outcome.ambiguous += 1;
        else skip('reconcile_conflict');
        continue;
      }
      // Not in the owner's Sent mail: the owner decides (spec §5.7); nothing is retried.
      const finalAt = instant().toISOString();
      const result = await storage.finalizeCimTransmission({
        transmissionId: transmission.id, payloadDigest: transmission.payload_digest,
        expectedRowVersion: Number(transmission.row_version), outcome: 'ambiguous',
        provider: 'gmail', providerMessageId: null,
        providerResultCode: 'gmail_send_unrecorded', observedAt: finalAt,
        actor, now: finalAt, cadence: null });
      if (result?.applied || result?.existing) outcome.ambiguous += 1;
      else skip('reconcile_conflict');
    } catch (error) {
      skip(errorCode(error, 'reconcile_failed'));
    }
  }
  return outcome;
}

/**
 * Re-evaluates enrollments waiting on eligibility under the current contact rule and contact
 * options, after a successful Sheet sync (spec §5.5). An enrollment whose owner picked a
 * specific contact keeps waiting: only the owner's own click carries that choice.
 */
export async function reevaluateWaitingPursuitEnrollments({ storage, now = new Date(),
  actor = 'pursue-cim-enrollment-reevaluation', readSourceHealth, limit = 100 } = {}) {
  const counts = { enrolled: 0, stillWaiting: 0, actionRequired: 0 };
  if (typeof storage?.listWaitingPursuitEnrollments !== 'function') return counts;
  const at = isoInstant(now);
  for (const { enrollment, decision } of await storage.listWaitingPursuitEnrollments({ limit })) {
    if (!decision || decision.selected_contact_reference_digest) {
      counts.stillWaiting += 1;
      continue;
    }
    let state = enrollment.state;
    try {
      const result = await orchestratePursuitEnrollment({ storage,
        opportunityId: enrollment.opportunity_id, enrollment, decision, actor, now: at,
        ...(readSourceHealth ? { readSourceHealth } : {}) });
      state = result.enrollment?.state ?? state;
    } catch {
      state = enrollment.state;
    }
    if (state === 'campaign-created') counts.enrolled += 1;
    else if (state === 'action-required') counts.actionRequired += 1;
    else counts.stillWaiting += 1;
  }
  return counts;
}

/**
 * One sender run. Returns `{ sentInitial, sentFollowUps, expired, reconciled, skipped, failed,
 * ambiguous, stoppedFor? }`; `stoppedFor` is 'provider_quota', 'not_ready' or
 * 'broker_mail_check_failed'.
 *
 * `clock` returns the current instant on every call; each gate attempt reads its own instant.
 * The authority readers are injectable for tests and default to the production readers.
 */
export async function runPursueCimSender({ storage, mailProvider, now, clock, config,
  actor = PURSUE_CIM_SENDER_ACTOR,
  loadMemberAuthority,
  readCurrentAuthority,
  loadInitialAuthority = loadBrokerMaterialsAuthority,
  buildFollowUpPayload = buildPursueFollowUpPayload } = {}) {
  if (!storage) throw new Error('Pursue sender storage is unavailable');
  const resolvedConfig = config || getConfig();
  const instant = () => isoInstant(clock ? clock() : now ?? new Date());
  // brokersUnchecked: how many brokers got nothing in this run because their mail couldn't be
  // checked (broker_mail_unchecked) or can't be searched at all (broker_address_unsearchable).
  const summary = { sentInitial: 0, sentFollowUps: 0, expired: 0, reconciled: 0, released: 0,
    skipped: {}, failed: 0, ambiguous: 0, brokersUnchecked: 0 };
  const skip = (reason) => { summary.skipped[reason] = (summary.skipped[reason] || 0) + 1; };
  // Set once this run released prepared emails for a wording change: the lapsed rows listed
  // before that release are skipped under their own code (they are prepared again below).
  let wordingReleased = false;
  const stop = (stoppedFor, reason) => {
    if (reason) skip(reason);
    summary.stoppedFor = stoppedFor;
    return summary;
  };

  const profile = resolvedConfig?.dealHunter?.cimProvider;
  if (!cimProviderUsesGmail(resolvedConfig) || profile?.enabled !== true || !profile.profile) {
    return stop('not_ready', 'provider_not_gmail');
  }
  const providerProfile = profile.profile;
  const provider = mailProvider || createGmailCimProvider({ storage, config: resolvedConfig });
  const readProviderReadiness = ({ storage: gateStorage, now: gateNow }) =>
    readPursueCimProviderReadiness({ storage: gateStorage, providerProfile, now: gateNow,
      mailProvider: provider, config: resolvedConfig });

  // 0. The owner's Gmail signature, once per slot, before anything is prepared or sent. A
  // changed signature changes the wording digest, so readiness then reports
  // wording_not_approved. A failure keeps the stored signature and the run goes on. Without a
  // Gmail connection there is nothing to read (and readiness stops the run anyway).
  if (await gmailConnected()) {
    const signatureRefresh = await refreshPursueEmailSignature({ storage, config: resolvedConfig,
      now: instant(), mailProvider: provider, source: PURSUE_CIM_SENDER_ACTOR });
    if (!signatureRefresh.ok) skip('signature_refresh_failed');
  }

  // 1. Readiness.
  const readiness = await readProviderReadiness({ storage, now: instant() });
  if (!readiness.ready) {
    summary.notReadyReasons = [...readiness.reasons];
    return stop('not_ready');
  }

  // 2. Day-28 expiry.
  try {
    summary.expired = await sweepExpiredPursueCampaigns({ storage, now: instant(), actor });
  } catch (error) {
    skip(errorCode(error, 'expiry_sweep_failed'));
  }

  // 3. Sends that entered the provider seam and never recorded an outcome, then sends that
  // never entered it (Ruling M).
  try {
    await reconcileUnrecordedSends();
  } catch (error) {
    skip(errorCode(error, 'reconcile_failed'));
  }
  try {
    const released = await releaseUnenteredPursueSends({ storage, providerProfile,
      clock: instant, actor });
    summary.released = released.released;
    for (const [reason, value] of Object.entries(released.skipped)) {
      summary.skipped[reason] = (summary.skipped[reason] || 0) + value;
    }
  } catch (error) {
    skip(errorCode(error, 'release_failed'));
  }

  // 3b. Gmail replies the reply poller recorded but could not apply yet (for example while
  // their conversation was provider-ambiguous, which step 3 may just have reopened) are applied
  // before anything is sent. A conversation whose reply still cannot be applied gets nothing
  // this run; if the pending replies cannot be read at all, nothing is sent.
  let replyHeldConversationIds;
  // Brokers whose new mail this run could not search: nothing goes to them in this run.
  const uncheckedBrokers = new Set();
  // Why each broker (address and timezone) was held in this run (brokerHeld).
  const heldBrokers = new Map();
  const notCheckedBrokers = new Set();
  const notChecked = (address) => {
    notCheckedBrokers.add(normalizeBrokerAddress(address));
    summary.brokersUnchecked = notCheckedBrokers.size;
  };
  try {
    replyHeldConversationIds = (await applyPendingPursueCimReplies({ storage, now: instant }))
      .pendingConversationIds;
  } catch (error) {
    skip(errorCode(error, 'gmail_reply_pending_failed'));
    return summary;
  }

  if (await quotaMarked(storage, instant())) {
    skip('provider_quota_wait');
    return summary;
  }

  // 3c. A broker who has emailed since the last reply poll stops before anything is sent. The
  // check reads the mailbox only when something is due. A run that skips it sends nothing, even
  // if an email falls due while it goes on: the next run checks first.
  const somethingDue = (await lapsedPreparations()).length > 0
    || (await dueInitialTouches()).length > 0 || (await dueFollowUpTouches()).length > 0;
  if (!somethingDue) return summary;
  if (!(await brokerMailChecked())) return stop(BROKER_MAIL_CHECK_FAILED, BROKER_MAIL_CHECK_FAILED);

  const chain = await currentChain();
  // Follow-ups (never initial emails) wait while reply checking is off or not running, so a
  // broker's reply always stops the campaign before the next follow-up (Ruling U).
  const followUpHold = await readPursueReplyPollerHold({ storage, config: resolvedConfig,
    now: instant() });
  // Each touch is isolated: anything one touch throws is recorded by code and the run goes on
  // to the next. A touch left claimed by it is recovered once its claim lapses (Ruling L).
  const each = async (rows, handle, fallback) => {
    for (const row of rows) {
      if (row?.conversation_id && replyHeldConversationIds.has(row.conversation_id)) {
        skip('gmail_reply_pending');
        continue;
      }
      let outcome;
      try {
        outcome = await handle(row);
      } catch (error) {
        skip(errorCode(error, fallback));
        continue;
      }
      if (outcome) return outcome;
    }
    return null;
  };
  // A touch whose claim lapsed while it held a prepared transmission (Ruling L).
  const recovered = await each(await lapsedPreparations(), recoverLapsedPreparation, 'recovery_failed');
  if (recovered) return recovered;
  // 4. Initial emails, oldest due first. A broker gets one email a day, so an initial waits
  // for a follow-up to the same broker that has been due longer, and is tried after it.
  const dueInitials = await dueInitialTouches();
  const dueSince = new Map();
  for (const row of dueInitials.length > 0 ? await dueFollowUpTouches() : []) {
    const address = normalizeBrokerAddress(row.recipient_address);
    dueSince.set(address, Math.min(Date.parse(row.due_at), dueSince.get(address) ?? Infinity));
  }
  const waitsForFollowUp = (row) =>
    dueSince.get(normalizeBrokerAddress(row.recipient_address)) < Date.parse(row.due_at);
  const initials = await each(dueInitials.filter((row) => !waitsForFollowUp(row)),
    sendDueInitial, 'initial_failed');
  if (initials) return initials;
  // 5. Follow-ups, oldest due first, then the initial emails that waited for one.
  const followUps = await each(await dueFollowUpTouches(), sendDueFollowUp, 'follow_up_failed');
  if (followUps) return followUps;
  const waited = await each(dueInitials.filter(waitsForFollowUp), sendDueInitial, 'initial_failed');
  if (waited) return waited;
  return summary;

  /**
   * True when every new broker message was read and recorded, except from the brokers whose mail
   * could not be searched: those are held in this run (uncheckedBrokers).
   */
  async function brokerMailChecked() {
    try {
      const poll = await runPursueCimReplyPoll({ storage, mailProvider: provider, now: instant,
        config: resolvedConfig, uncheckedBrokers });
      if (poll.stoppedFor || poll.failed > 0) return false;
      for (const conversationId of await storage.listGmailPendingReplyConversationIds()) {
        replyHeldConversationIds.add(conversationId);
      }
      return true;
    } catch (error) {
      const code = errorCode(error, '');
      if (code) skip(code);
      return false;
    }
  }

  function lapsedPreparations() {
    return storage.listLapsedCimPreparedTouches({ now: instant().toISOString(), limit: LIST_LIMIT });
  }

  function dueInitialTouches() {
    return everyPage((page) => storage.listDueCimInitialTouches(page));
  }

  function dueFollowUpTouches() {
    return everyPage((page) => storage.listDueCimFollowUpTouches(page));
  }

  /** Every row of a due list, oldest due first: each page starts after the last row before. */
  async function everyPage(list) {
    const now = instant().toISOString();
    const rows = [];
    let after = null;
    for (let page = 0; page < LIST_PAGES; page += 1) {
      const batch = await list({ now, limit: LIST_LIMIT, ...(after ? { after } : {}) });
      rows.push(...batch);
      if (batch.length < LIST_LIMIT) break;
      after = { dueAt: batch.at(-1).due_at, touchId: batch.at(-1).touch_id };
    }
    return rows;
  }

  async function gmailConnected() {
    try {
      return Boolean(await storage.getGmailConnection());
    } catch {
      return false;
    }
  }

  async function currentChain() {
    const rows = typeof storage.listCurrentCimCapabilityActivations === 'function'
      ? await storage.listCurrentCimCapabilityActivations() : [];
    const byCapability = new Map(rows.map((row) => [row.capability, row]));
    const usable = (capability) => {
      const row = byCapability.get(capability);
      return row?.provider_profile === providerProfile ? row : null;
    };
    return { initial: usable('fl04b-initial'), followUp: usable('fl04c-followup') };
  }

  async function timezoneOf(touchId) {
    const authority = await storage.readCimFollowUpAuthority({ touchId,
      now: instant().toISOString() });
    return authority?.timezone?.iana_timezone || '';
  }

  // Inside the campaign's weekday 08:00-17:00 local window (spec §5.2). A follow-up (given its
  // `dueLocal`) goes out any time in the window on its own local due date; once that date has
  // passed it waits for a weekday's 08:00 window, so a missed follow-up goes out the next
  // weekday morning, once (the next touch is scheduled from its acceptance).
  function inWindow(timezone, dueLocal) {
    if (!timezone) return false;
    const at = instant();
    return dueLocal === undefined ? pursueSendWindow(at, timezone)
      : pursueFollowUpSendable(at, timezone, dueLocal);
  }

  /**
   * Skips this email when its broker may not be emailed now: an address the mailbox search
   * cannot take, a broker whose mail this run could not check, or the durable records.
   */
  async function brokerHeld({ address, timezone }) {
    // A broker held once stays held for the rest of the run (nothing is sent to them in it), so
    // their other due emails are skipped without reading their records again.
    const key = `${normalizeBrokerAddress(address)}\n${timezone}`;
    const hold = heldBrokers.get(key) ?? (!cimSearchableAddress(address) ? BROKER_ADDRESS_UNSEARCHABLE
      : uncheckedBrokers.has(normalizeBrokerAddress(address)) ? BROKER_MAIL_UNCHECKED
        : await readBrokerSendHold({ storage, address, at: instant(), timezone }));
    if (hold) {
      heldBrokers.set(key, hold);
      skip(hold);
      if (hold === BROKER_ADDRESS_UNSEARCHABLE || hold === BROKER_MAIL_UNCHECKED) notChecked(address);
    }
    return Boolean(hold);
  }

  /**
   * True when this broker's new mail was just checked in full (checkPursueBrokerMail). Otherwise
   * the broker gets nothing more in this run: skipped with broker_mail_unchecked.
   */
  async function brokerMailCheckedFor(address) {
    const key = normalizeBrokerAddress(address);
    let checked = false;
    if (!uncheckedBrokers.has(key)) {
      try {
        checked = await checkPursueBrokerMail({ storage, mailProvider: provider, now: instant,
          config: resolvedConfig, address });
      } catch {
        checked = false;
      }
    }
    if (!checked) {
      uncheckedBrokers.add(key);
      skip(BROKER_MAIL_UNCHECKED);
      notChecked(address);
    }
    return checked;
  }

  async function liveSendingOn() {
    const controls = await storage.getPursueSendControls();
    return controls?.liveSending?.enabled === true;
  }

  async function reconcileUnrecordedSends() {
    const outcome = await reconcileUnrecordedPursueSends({ storage, mailProvider: provider,
      providerProfile, clock: instant, actor, config: resolvedConfig });
    summary.reconciled += outcome.reconciled;
    summary.ambiguous += outcome.ambiguous;
    for (const [reason, value] of Object.entries(outcome.skipped)) {
      summary.skipped[reason] = (summary.skipped[reason] || 0) + value;
    }
  }

  async function issueAuthorization({ transmission, capability, writerPath, activation,
    recipientFingerprint }) {
    const at = instant();
    const issued = await storage.issueCimLiveProviderAuthorization({
      id: `pursue-cim-sender-${digest({ transmissionId: transmission.id,
        at: at.toISOString() }).slice(0, 40)}`,
      activationId: activation.id, capability, writerPath, transmissionId: transmission.id,
      payloadDigest: transmission.payload_digest, recipientAuthorityDigest: recipientFingerprint,
      providerProfile, expiresAt: new Date(at.getTime() + AUTHORIZATION_TTL_MS).toISOString(),
      actor, reason: 'Pursue sender: one send while Live sending is on', now: at.toISOString(),
    });
    if (issued.issued) return { authorization: issued.authorization };
    const existing = issued.authorization;
    if (issued.blockedReason === 'authorization_exists' && existing
      && existing.activation_id === activation.id && existing.capability === capability
      && existing.provider_profile === providerProfile
      && existing.payload_digest === transmission.payload_digest
      && Date.parse(existing.expires_at) > instant().getTime() + 60_000) {
      return { authorization: existing };
    }
    return { reason: issued.blockedReason || 'authorization_unavailable' };
  }

  /**
   * Whether the prepared email was rendered under the current wording digest (templates,
   * sender name and the stored Gmail signature): 'current', 'changed' or 'unavailable'.
   * - 'changed' (the tag is missing, malformed or another digest): the email is never sent.
   *   Every prepared, never-authorized email is released to be prepared again (the
   *   Live-sending-off release, Ruling N), and this touch is skipped.
   * - 'unavailable' (the stored signature cannot be read or is not usable right now): this
   *   touch is skipped and nothing is released, so a passing storage error causes no churn.
   * The final gate refuses a mismatch too (wording_changed); this is the recovery.
   */
  async function preparedWordingState(transmission) {
    const communication = await storage.getCrmCommunication(transmission.communication_id);
    const prepared = pursueCimWordingTagValue(communication?.metadata?.tags);
    let signature;
    try {
      signature = usablePursueSignature(await storage.getGmailSignature(), resolvedConfig);
    } catch {
      return 'unavailable';
    }
    if (!signature) return 'unavailable';
    if (prepared === pursueCimWordingDigest(resolvedConfig?.dealHunter?.sender, signature)) return 'current';
    await storage.releasePreparedCimTransmissions({ reasonCode: PURSUE_WORDING_CHANGED_RELEASE,
      actor, now: instant().toISOString() });
    wordingReleased = true;
    return 'changed';
  }

  /** Authorizes, gates and sends one prepared transmission. Returns a stop summary or null. */
  async function sendPrepared({ transmission, kind, activation, recipientFingerprint, broker }) {
    const followUp = kind !== 'initial';
    const capability = followUp ? 'fl04c-followup' : 'fl04b-initial';
    const writerPath = followUp ? 'pursue-cim-follow-up' : 'pursue-cim-initial';
    if (!(await liveSendingOn())) return stop('not_ready', 'live_sending_off');
    const wording = await preparedWordingState(transmission);
    if (wording !== 'current') {
      skip(wording === 'changed' ? 'wording_changed' : 'signature_unavailable');
      return null;
    }
    // At the last moment: the broker's records, this broker's own new mail, then their records
    // again. An email refused here keeps its prepared transmission and is picked up again once
    // its claim lapses.
    if (await brokerHeld(broker)) return null;
    if (!(await brokerMailCheckedFor(broker.address))) return null;
    const releaseDay = await claimBrokerSendDay({ storage, ...broker, at: instant(), actor });
    if (!releaseDay) {
      skip(BROKER_DAILY_LIMIT);
      return null;
    }
    let authorization;
    let gate;
    try {
      if (await brokerHeld(broker)) return null;
      const issued = await issueAuthorization({ transmission, capability, writerPath, activation,
        recipientFingerprint });
      if (!issued.authorization) {
        skip(issued.reason);
        return issued.reason === 'capability_inactive' ? stop('not_ready') : null;
      }
      authorization = issued.authorization;
      gate = await authorizePreparedCimTransmission({ storage,
        transmissionId: transmission.id, authorizationId: authorization.id, writerPath,
        providerProfile, actor, now: instant().toISOString(), loadMemberAuthority,
        readCurrentAuthority, readProviderReadiness, configOverride: resolvedConfig });
    } finally {
      // When it is unknown whether the gate recorded the send, the claim stays: nothing more to
      // this broker today. The same when giving it back fails.
      if (gate?.blockedReason !== 'authorization_outcome_unknown') {
        await releaseDay(instant()).catch(() => {});
      }
    }
    if (!gate.authorized) {
      skip(gate.blockedReason || 'final_gate_refused');
      return RUN_STOPPING_GATE_REFUSALS.has(gate.blockedReason) ? stop('not_ready') : null;
    }
    let result;
    try {
      result = await finalizeAuthorizedCimTransmission({ storage, finalGateResult: gate,
        authorizationId: authorization.id, writerPath, providerProfile, actor,
        now: instant(), configOverride: resolvedConfig, mailProvider: provider,
        // The provider outcome is observed on the sender's own clock (its acceptance instant
        // schedules the next follow-up).
        testHooks: { providerOutcomeObservedAt: () => instant() } });
    } catch (error) {
      // The send may have reached Gmail; step 3 of a later run reconciles it through findSent.
      skip(errorCode(error, 'send_outcome_unrecorded'));
      return null;
    }
    const { category, providerResultCode } = result.outcome ?? {};
    if (category === 'accepted') {
      if (followUp) summary.sentFollowUps += 1;
      else summary.sentInitial += 1;
      return null;
    }
    if (category === 'definitive-failure') {
      summary.failed += 1;
      return null;
    }
    if (category === 'ambiguous') {
      summary.ambiguous += 1;
      return null;
    }
    if (category === 'unsent') {
      if (providerResultCode === 'provider_quota') {
        await markQuota(storage, instant(), actor);
        return stop('provider_quota', 'provider_quota');
      }
      return stop('not_ready', providerResultCode || 'provider_not_attempted');
    }
    skip('provider_pending');
    return null;
  }

  async function recoverLapsedPreparation(row) {
    if (wordingReleased) {
      skip('wording_changed_released');
      return null;
    }
    const followUp = row.kind !== 'initial';
    if (followUp && followUpHold) {
      skip(followUpHold);
      return null;
    }
    const activation = followUp ? chain.followUp : chain.initial;
    if (!activation) return stop('not_ready', 'capability_inactive');
    const timezone = await timezoneOf(row.touch_id);
    if (!inWindow(timezone, followUp ? String(row.due_local ?? '') : undefined)) {
      skip('outside_send_window');
      return null;
    }
    const conversation = await storage.getPursueCimBrokerConversation(row.conversation_id);
    const broker = { address: conversation?.recipient_address, timezone };
    if (await brokerHeld(broker)) return null;
    if (!(await liveSendingOn())) return stop('not_ready', 'live_sending_off');
    const claimTokenDigest = randomClaimDigest();
    const claimAt = instant();
    const claimExpiresAt = new Date(claimAt.getTime() + CLAIM_LEASE_MS).toISOString();
    const renewal = followUp
      ? await storage.renewReservedCimFollowUp({ transmissionId: row.transmission_id,
        touchId: row.touch_id, activationId: activation.id,
        recipientFingerprint: row.recipient_fingerprint, claimTokenDigest, claimOwner: actor,
        claimExpiresAt, expectedRowVersion: Number(row.row_version), actor })
      : await storage.renewLapsedCimInitialClaim({ touchId: row.touch_id,
        transmissionId: row.transmission_id, expectedRowVersion: Number(row.row_version),
        claimTokenDigest, claimOwner: actor, claimExpiresAt, actor,
        now: claimAt.toISOString() });
    if (!(renewal.renewed || renewal.existing) || !renewal.transmission) {
      skip(renewal.blockedReason || 'renewal_refused');
      return null;
    }
    return sendPrepared({ transmission: renewal.transmission, kind: row.kind, activation,
      recipientFingerprint: row.recipient_fingerprint, broker });
  }

  async function sendDueInitial(candidate) {
    if (!chain.initial) return stop('not_ready', 'capability_inactive');
    const broker = { address: candidate.recipient_address,
      timezone: await timezoneOf(candidate.touch_id) };
    if (!inWindow(broker.timezone)) {
      skip('outside_send_window');
      return null;
    }
    if (await brokerHeld(broker)) return null;
    if (!(await liveSendingOn())) return stop('not_ready', 'live_sending_off');
    let prepared;
    try {
      prepared = await prepareDueCimInitialTouch({ storage, candidate, clock: instant,
        actor, loadAuthority: loadInitialAuthority, configOverride: resolvedConfig });
    } catch (error) {
      skip(errorCode(error, 'preparation_failed'));
      return null;
    }
    if (!prepared.transmission || prepared.transmission.state !== 'prepared') {
      skip(preparationSkip(prepared));
      return null;
    }
    return sendPrepared({ transmission: prepared.transmission, kind: 'initial',
      activation: chain.initial, recipientFingerprint: candidate.campaign_recipient_fingerprint,
      broker });
  }

  async function sendDueFollowUp(candidate) {
    if (followUpHold) {
      skip(followUpHold);
      return null;
    }
    if (!chain.followUp || chain.followUp.id !== candidate.activation_id) {
      return stop('not_ready', 'capability_inactive');
    }
    const broker = { address: candidate.recipient_address,
      timezone: await timezoneOf(candidate.touch_id) };
    if (!inWindow(broker.timezone, String(candidate.dueLocal ?? ''))) {
      skip('outside_send_window');
      return null;
    }
    if (await brokerHeld(broker)) return null;
    if (!(await liveSendingOn())) return stop('not_ready', 'live_sending_off');
    let prepared;
    try {
      prepared = await runCimFollowUpPreparation({ storage, candidate, clock: instant, actor,
        claimTokenDigest: randomClaimDigest(),
        loadAuthority: (input) => loadPursueFollowUpAuthority({ ...input, config: resolvedConfig,
          ...(loadMemberAuthority ? { loadMemberAuthority } : {}) }),
        buildPayload: (input) => buildFollowUpPayload({ ...input, config: resolvedConfig }) });
    } catch (error) {
      // A touch left claimed here is picked up again once its claim lapses (Ruling L).
      skip(errorCode(error, 'preparation_failed'));
      return null;
    }
    if (!(prepared.prepared || prepared.existing) || prepared.transmission?.state !== 'prepared') {
      skip(prepared.blockedReason || (prepared.capacityDeferred ? 'capacity_deferred'
        : 'preparation_refused'));
      return null;
    }
    return sendPrepared({ transmission: prepared.transmission, kind: candidate.kind,
      activation: chain.followUp, recipientFingerprint: candidate.recipient_fingerprint, broker });
  }
}

function randomClaimDigest() {
  return createHash('sha256').update(randomBytes(32).toString('hex')).digest('hex');
}

function preparationSkip(prepared) {
  if (prepared.signatureIncomplete) return 'signature_incomplete';
  if (prepared.constructionFailed) return 'preparation_failed';
  if (prepared.staleAuthority) return 'authority_changed';
  if (prepared.terminal) return 'terminal_authority_changed';
  if (prepared.payloadConflict) return 'payload_conflict';
  if (prepared.claimed === false) return 'claim_refused';
  return 'preparation_refused';
}
