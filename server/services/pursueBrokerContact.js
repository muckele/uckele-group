// The owner's two per-broker rules, across every listing the broker has with us:
//   - no more than one automated email to one broker address per local calendar day, initial
//     emails and follow-ups together;
//   - once a broker has emailed the owner, nothing automated is sent to that address again.
// Both are read from durable records at the moment they matter (storage.listPursueBrokerContacts),
// so a restart, a replay or an email sent from another listing never gets past them.
import { createHash, randomUUID } from 'node:crypto';

import {
  BROKER_REPLIED_ELSEWHERE, normalizeBrokerAddress, trackerSaysBrokerReplied,
} from '../storage/gmailSendStorageContract.js';

// The sender's skip code for an email that waits for another day.
export const BROKER_DAILY_LIMIT = 'recipient_daily_limit';
export const BROKER_SEND_DAY_JOB_NAME = 'pursue-cim-sender-broker-day';
// The job table's wait before a released claim may be taken again: a broker's day skips it.
const JOB_RETRY_DELAY_MS = 30 * 60 * 1000;
// Nothing automated goes to a broker who has emailed the owner: the sender's skip code, and the
// reason a new listing's enrollment is refused.
export const BROKER_ALREADY_REPLIED = 'broker_already_replied';
export const BROKER_ALREADY_REPLIED_MESSAGE = 'This broker has already emailed you, so the app '
  + "won't email them. Write to them yourself.";
// An address the mailbox search cannot take (cimSearchableAddress): the app could never see that
// broker's answer, so it never emails them. The enrollment reason and the sender's skip code.
export const BROKER_ADDRESS_UNSEARCHABLE = 'broker_address_unsearchable';
export const BROKER_ADDRESS_UNSEARCHABLE_MESSAGE = "The app can't check your inbox for mail from "
  + "this broker's address, so it won't email them. Write to them yourself.";

/** YYYY-MM-DD of an instant in an IANA timezone. */
function localDate(at, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** True when an email the broker may have received was handed over on `at`'s local date. */
function emailedOnDateOf(contact, at, timezone) {
  const today = localDate(at, timezone);
  return (contact?.sends ?? []).some((send) => localDate(send.at, timezone) === today);
}

/**
 * True once the broker has emailed the owner: a recorded reply or stop, an answered listing, or an
 * answer that came another way (through Resend, logged in the CRM, or to a CIM request).
 */
export function brokerAnswered(contact) {
  return Boolean(contact) && (contact.answers.length > 0 || contact.responded === true
    || contact.otherAnswers?.length > 0);
}

/** The contact for one address, or null when the app knows nothing about it. */
export async function readBrokerContact(storage, address) {
  const recipientAddress = normalizeBrokerAddress(address);
  if (!recipientAddress || typeof storage?.listPursueBrokerContacts !== 'function') {
    const error = new Error('broker_contact_unavailable');
    error.code = 'broker_contact_unavailable';
    throw error;
  }
  const [contact] = await storage.listPursueBrokerContacts({ recipientAddress });
  return contact ?? null;
}

/**
 * Why nothing automated may go to `address` right now, or null. Throws when the records cannot
 * be read, so the caller never sends on a guess.
 */
export async function readBrokerSendHold({ storage, address, at, timezone } = {}) {
  const contact = await readBrokerContact(storage, address);
  if (brokerAnswered(contact)) return BROKER_ALREADY_REPLIED;
  // Without a timezone the day is unknown, so the email waits.
  return !timezone || emailedOnDateOf(contact, at, timezone) ? BROKER_DAILY_LIMIT : null;
}

/**
 * Claims the broker's email of `at`'s local date while one run makes its last check and records
 * the send (the final gate), so two runs at the same time never both email them: reading the
 * day's sends cannot see an email another run is about to record. Returns null when another run
 * holds the claim, else a function that gives it back. Give it back once the send is recorded or
 * refused: from then on the records decide. It is one scheduled_job_runs row per broker and date,
 * and it is never taken over: if a run dies holding it, the broker gets nothing more that day.
 */
export async function claimBrokerSendDay({ storage, address, at, timezone, actor } = {}) {
  const broker = createHash('sha256').update(normalizeBrokerAddress(address)).digest('hex');
  const jobKey = `${BROKER_SEND_DAY_JOB_NAME}:${broker}:${localDate(at, timezone)}`;
  const claimToken = randomUUID();
  const claim = await storage.claimScheduledJob({ jobKey, jobName: BROKER_SEND_DAY_JOB_NAME,
    triggeredBy: actor, claimToken, nowIso: at.toISOString(),
    retryDueAt: new Date(at.getTime() + JOB_RETRY_DELAY_MS).toISOString() });
  if (!(claim.applied ?? claim.claimed)) return null;
  // 'failed' is the one state a job row can be claimed again from.
  return (now) => storage.transitionScheduledJob({ jobKey, claimToken, expectedStatuses: ['pending'],
    status: 'failed', lastError: 'claim_released', nowIso: now.toISOString() });
}

/**
 * Stops every open campaign of every broker who has emailed the owner, except a listing they
 * answered in its own thread: that one becomes `responded` through the inbound path, at once or
 * as soon as its ambiguous email is settled. Also stops the one campaign of a deal the owner has
 * closed, in the tracker or on its CRM record (`closedBy`). Each stop goes through the ordinary terminal event,
 * which cancels scheduled touches and emails prepared but never authorized. The event id derives
 * from the campaign and the evidence, so running this again changes nothing; a campaign that
 * moved meanwhile is stopped by the next run. Returns how many campaigns it stopped.
 */
export async function stopAnsweredBrokerCampaigns({ storage, now, actor } = {}) {
  let stopped = 0;
  const stop = async (campaign, { key, evidenceId, observedAt, ...command }) => {
    const digest = createHash('sha256').update(JSON.stringify([key, campaign.campaignId, evidenceId])).digest('hex');
    try {
      const result = await storage.appendCimTerminalEvent({
        eventId: digest, scope: 'campaign', scopeId: campaign.campaignId,
        expectedRevision: campaign.terminalRevision, expectedRowVersion: campaign.rowVersion,
        nextState: 'stopped', evidenceId: evidenceId.slice(0, 240), metadataDigest: digest, actor,
        source: 'pursue-broker-contact', observedAt: observedAt ?? now, now, ...command });
      if (result?.applied) stopped += 1;
    } catch {
      // One campaign never keeps the others running, and the sender refuses this broker anyway.
    }
  };
  for (const contact of await storage.listPursueBrokerContacts()) {
    if (!brokerAnswered(contact)) {
      for (const campaign of contact.openCampaigns.filter(({ closedBy }) => closedBy)) {
        await stop(campaign, { key: 'pursue-tracker-closed-v1', reasonCode: 'campaign_stopped',
          evidenceType: campaign.closedBy.id.startsWith('crm-stage:') ? 'crm-stage' : 'pursuit-stage-event',
          evidenceId: campaign.closedBy.id, observedAt: campaign.closedBy.at });
      }
      continue;
    }
    const threads = new Map(contact.conversations
      .map((conversation) => [conversation.conversationId, conversation.gmailThreadId]));
    const answeredInThread = new Set(contact.answers
      .filter((answer) => threads.has(answer.conversationId)
        && threads.get(answer.conversationId) === answer.gmailThreadId)
      .map((answer) => answer.conversationId));
    const answer = contact.answers[0] ?? null;
    const other = answer ? null : contact.otherAnswers?.[0] ?? null;
    const evidenceId = answer ? `gmail-message:${answer.gmailMessageId}`
      : other?.id ?? `conversation:${contact.conversations.find(({ state }) => state === 'responded')
        ?.conversationId ?? contact.conversations[0].conversationId}`;
    for (const campaign of contact.openCampaigns) {
      if (answeredInThread.has(campaign.conversationId)) continue;
      await stop(campaign, { key: 'pursue-broker-replied-elsewhere-v1', reasonCode: BROKER_REPLIED_ELSEWHERE,
        evidenceType: other ? 'recorded-broker-answer' : 'gmail-broker-answer', evidenceId,
        observedAt: answer?.messageAt ?? other?.at });
    }
  }
  return stopped;
}

/**
 * Acts at once on what the owner just said about a deal in the tracker (`event`), and returns what
 * became of the emails: 'broker' (every one to this broker stopped, for good), 'unmatched' (the
 * broker replied, but the app knows no address of theirs), 'deal' (this deal's stopped),
 * 'failed' (still running; the next reply check tries again), or null when nothing was running.
 */
export async function stopEmailsAfterTrackerEvent({ storage, event, now, actor } = {}) {
  const campaignsOfDeal = (contacts) => contacts.flatMap((contact) => contact.openCampaigns)
    .filter((campaign) => campaign.opportunityId === event.opportunityId);
  try {
    const before = campaignsOfDeal(await storage.listPursueBrokerContacts());
    await stopAnsweredBrokerCampaigns({ storage, now, actor });
    const contacts = await storage.listPursueBrokerContacts();
    if (trackerSaysBrokerReplied(event)) {
      const brokers = contacts.filter((contact) => contact.otherAnswers
        .some((answer) => answer.id === `tracker-event:${event.id}`));
      if (brokers.length === 0) return 'unmatched';
      return brokers.some((broker) => broker.openCampaigns.length > 0) ? 'failed' : 'broker';
    }
    const after = campaignsOfDeal(contacts);
    if (after.some((campaign) => campaign.closedBy)) return 'failed';
    return before.length > after.length ? 'deal' : null;
  } catch {
    return 'failed';
  }
}
