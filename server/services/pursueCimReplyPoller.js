// The Gmail reply poller (spec 2026-11-03 §6). One poll:
//   1. needs an active Gmail connection (otherwise it skips with gmail_not_connected);
//   2. first applies every recorded reply whose effect is still pending (see below);
//   3. reads the thread changes of the open Pursue conversations since the stored history
//      checkpoint, and of the closed conversations of any broker who still has an open campaign
//      (a reply there from anyone but the owner stops that broker's other listings). An expired or missing checkpoint comes back as every message of those threads,
//      so messages are deduplicated by Gmail id and skipped when already recorded. Drafts are
//      skipped without a record (once sent, a draft arrives as a new message id);
//   4. only then lists every transmission of those conversations, so our own sends are recognized
//      by their Message-ID (or stored Gmail id) even when the sender sent one while the history
//      was being read (transmission rows exist from preparation, before any send);
//   5. classifies each new message (pursueCimReplyClassifier.js), records it, and applies it
//      through the verified inbound path with evidence method gmail-thread: a reply or stop word
//      responds (a stop word also suppresses the recipient through the existing suppression
//      write), an owner message stops the campaign with owner_replied, a bounce sends it to
//      action-required with recipient_bounced, and an auto-reply is only logged;
//   6. only when every new message was recorded, advances the checkpoint by compare-and-set;
//   7. asks Gmail for new messages from each broker with an open campaign who has not answered
//      yet, in any thread (the provider's listMessagesFrom), from when the listing was pursued or
//      the app first emailed them by any path, whichever came first. No other mail is listed or
//      read. They are classified, recorded and applied the same way. One in a new thread answers
//      the listing its References name, if any;
//   8. stops every other open campaign of each broker who has answered, on every listing, with
//      broker_replied_elsewhere (pursueBrokerContact.js). This runs even when step 7 failed.
//
// Nothing is sent to an answered broker again: the sender and enrollment both read these records.
// The sender also runs this poll itself before it sends anything.
//
// The record is an intent log. A message with an effect is recorded pending (applied = false)
// before the effect and settled after it. A crash in between, an effect that fails, or a reply
// on a provider-ambiguous conversation (where it cannot apply yet) leaves the row pending, and
// pending rows are applied again at the start of every poll and by the sender before any send
// (applyPendingPursueCimReplies), so a broker who answered is never sent another follow-up.
// Terminal events are idempotent per Gmail message id (their id derives from it) and suppression
// is skipped when one is active, so applying again never duplicates anything.
// Message bodies are read for classification only and never stored or logged.
import { randomUUID } from 'node:crypto';

import { getConfig } from '../config.js';
import { BROKER_ANSWER_CLASSIFICATIONS, normalizeBrokerAddress } from '../storage/gmailSendStorageContract.js';
import { sha256 } from '../utils/security.js';
import { cimRfcMessageId } from './cimMailProvider.js';
import { createGmailCimProvider } from './gmailCimProvider.js';
import { brokerAnswered, stopAnsweredBrokerCampaigns } from './pursueBrokerContact.js';
import { applyVerifiedPursueCimInbound } from './pursueCimInbound.js';
import {
  classifyPursueCimReply, normalizeRfcMessageId, replyFromAddress,
} from './pursueCimReplyClassifier.js';
import { readPursueEmailSignature } from './pursueEmailSignature.js';

export const PURSUE_CIM_REPLY_POLLER_ACTOR = 'pursue-cim-reply-poller';
export const PURSUE_CIM_REPLY_POLLER_JOB_NAME = 'pursue-cim-reply-poller';
// Follow-ups wait while reply checking has no completed run this recent (Ruling U).
export const PURSUE_REPLY_POLLER_FRESH_MS = 30 * 60 * 1000;
const RECENT_RUNS = 25;
const LOOKUP_CHUNK = 500;
const PENDING_LIMIT = 200;
const GMAIL_ID = /^[A-Za-z0-9_-]{1,240}$/;

const INBOUND_OUTCOME = Object.freeze({ reply: 'reply', stop: 'reply', owner: 'owner_replied',
  bounce: 'recipient_bounced' });
const COUNTER = Object.freeze({ reply: 'responded', stop: 'stopped', owner: 'ownerReplied',
  bounce: 'bounced', 'auto-reply': 'autoReplies' });

function instantOf(now) {
  const value = typeof now === 'function' ? now() : (now ?? new Date());
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) throw new Error('Invalid reply poller instant');
  return at.toISOString();
}

function messageInstant(message) {
  const at = Date.parse(message?.internalDate ?? '');
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function oldestFirst(left, right) {
  return (Date.parse(left.internalDate ?? '') || 0) - (Date.parse(right.internalDate ?? '') || 0)
    || left.id.localeCompare(right.id);
}

function chunks(items, size) {
  const result = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

/**
 * Our own Message-IDs and Gmail ids for the polled conversations, and which conversation sent
 * each Message-ID (`owners`).
 */
async function knownIdentities(storage, conversationIds, connectedAddress) {
  const messageIds = new Set();
  const providerMessageIds = new Set();
  const owners = new Map();
  for (const ids of chunks(conversationIds, LOOKUP_CHUNK)) {
    for (const identity of await storage.listGmailConversationSentIdentities({ conversationIds: ids })) {
      for (const candidate of [cimRfcMessageId(identity.transmissionId, identity.fromAddress),
        cimRfcMessageId(identity.transmissionId, connectedAddress), identity.rfcMessageId]) {
        if (!candidate) continue;
        messageIds.add(candidate);
        const key = normalizeRfcMessageId(candidate);
        owners.set(key, new Set([...(owners.get(key) ?? []), identity.conversationId]));
      }
      if (identity.providerMessageId) providerMessageIds.add(identity.providerMessageId);
    }
  }
  return { messageIds, providerMessageIds, owners };
}

/**
 * The key a broker's message is recorded under when no listing can claim it: a new thread whose
 * In-Reply-To and References name none of our emails, or emails of more than one listing. It is
 * not a conversation, so the message is credited to no listing; it still answers for the broker
 * (its sender's fingerprint), so every listing of theirs stops with broker_replied_elsewhere.
 */
export function brokerAddressConversationKey(address) {
  return `broker-address:${sha256(normalizeBrokerAddress(address))}`;
}

/** The one conversation whose emails a message's In-Reply-To and References name, or null. */
function namedConversation(message, owners) {
  const named = new Set();
  for (const value of [message.headers?.inReplyTo, message.headers?.references]) {
    for (const token of String(value ?? '').match(/<[^<>]+>/g) ?? []) {
      for (const conversationId of owners.get(normalizeRfcMessageId(token)) ?? []) named.add(conversationId);
    }
  }
  return named.size === 1 ? [...named][0] : null;
}

async function recordedIds(storage, gmailMessageIds) {
  const recorded = new Set();
  for (const ids of chunks(gmailMessageIds, LOOKUP_CHUNK)) {
    for (const row of await storage.listGmailReplyMessages({ gmailMessageIds: ids })) {
      recorded.add(row.gmailMessageId);
    }
  }
  return recorded;
}

/**
 * The inbound event a recorded message becomes: its Gmail ids and, for a message read in this
 * poll, its In-Reply-To and References headers. Never the body.
 */
function inboundEvent(record, observedAt) {
  return {
    id: `gmail-message:${record.gmailMessageId}`,
    event_type: 'replied',
    provider: 'gmail',
    provider_event_id: `gmail-message:${record.gmailMessageId}`,
    created_at: observedAt,
    metadata: {
      rawType: 'email.received',
      gmailThreadId: record.gmailThreadId,
      inReplyTo: record.inReplyTo ?? '',
      references: record.references ?? '',
    },
  };
}

/**
 * A stop word suppresses the conversation's recipient for every future listing. A stop that no
 * listing can claim suppresses every address the app wrote to for that broker.
 */
async function suppressRecipient(storage, { record, at, conversation }) {
  let addresses = [String(conversation?.recipient_address || '').trim().toLowerCase()];
  if (!conversation) {
    const contact = (await storage.listPursueBrokerContacts()).find((candidate) =>
      candidate.variants.some((variant) => sha256(variant) === record.fromFingerprint));
    addresses = contact?.variants ?? [];
  }
  addresses = addresses.filter(Boolean);
  if (addresses.length === 0) throw new Error('Pursue CIM stop reply has no recipient to suppress');
  for (const address of addresses) {
    // An active suppression is left as it is (its first evidence stays the evidence).
    if (await storage.getActiveEmailSuppression(address)) continue;
    await storage.upsertEmailSuppression({
      id: randomUUID(),
      normalized_email: address,
      reason: 'explicit-opt-out',
      source: 'gmail-reply',
      source_event_id: `gmail-message:${record.gmailMessageId}`,
      source_communication_id: null,
      created_at: at,
      created_by: PURSUE_CIM_REPLY_POLLER_ACTOR,
      metadata: { gmailMessageId: record.gmailMessageId, gmailThreadId: record.gmailThreadId,
        conversationId: record.conversationId },
    });
  }
}

/**
 * Applies a recorded reply, stop, owner or bounce message and settles its record. Returns true
 * when settled, false when it stays pending (its conversation is provider-ambiguous). A broker's
 * message in a thread that is not the conversation's answers a listing only when its In-Reply-To
 * or References names one of our emails; either way stopAnsweredBrokerCampaigns stops the rest.
 */
async function applyRecorded({ storage, record, now }) {
  const at = instantOf(now);
  const conversation = await storage.getPursueCimBrokerConversation(record.conversationId);
  const inThread = Boolean(conversation) && conversation.gmail_thread_id === record.gmailThreadId;
  let result = null;
  try {
    // A message no listing claims (brokerAddressConversationKey) answers none of them.
    if (conversation && (inThread || record.inReplyTo || record.references)) {
      result = await applyVerifiedPursueCimInbound(inboundEvent(record, record.messageAt ?? at), {
        storage, now: at, outcome: INBOUND_OUTCOME[record.classification],
        actor: PURSUE_CIM_REPLY_POLLER_ACTOR });
    }
  } finally {
    // An opt-out is honored even while the conversation cannot take the terminal yet, or the
    // terminal write keeps failing. The record settles only once both have succeeded.
    if (record.classification === 'stop') await suppressRecipient(storage, { record, at, conversation });
  }
  if (result?.deferred && inThread) return false;
  await storage.recordGmailReplyMessage({ gmailMessageId: record.gmailMessageId,
    gmailThreadId: record.gmailThreadId, conversationId: record.conversationId,
    classification: record.classification, fromFingerprint: record.fromFingerprint ?? null,
    messageAt: record.messageAt ?? null, applied: true, now: instantOf(now) });
  return true;
}

/**
 * Why follow-ups must wait for reply checking, or null when they need not: `reply_poller_off`
 * when DEAL_HUNTER_PURSUE_REPLY_POLLER_ENABLED is not true, `reply_poller_stale` when the
 * reply poller's Job history has no completed run (one that finished without a run-level
 * error) in the last 30 minutes, or when that history cannot be read. Without a working reply
 * poller a broker's answer would never stop the campaign, so a follow-up is not sent.
 */
export async function readPursueReplyPollerHold({ storage, config, now } = {}) {
  if (config?.dealHunter?.replyPoller?.enabled !== true) return 'reply_poller_off';
  const at = Date.parse(instantOf(now));
  try {
    const runs = await storage.listScheduledJobs({ jobName: PURSUE_CIM_REPLY_POLLER_JOB_NAME,
      limit: RECENT_RUNS });
    const fresh = (Array.isArray(runs) ? runs : []).some((run) => {
      const completedAt = Date.parse(run?.completed_at ?? '');
      return run?.job_name === PURSUE_CIM_REPLY_POLLER_JOB_NAME && run.status === 'completed'
        && Number.isFinite(completedAt) && at - completedAt <= PURSUE_REPLY_POLLER_FRESH_MS;
    });
    return fresh ? null : 'reply_poller_stale';
  } catch {
    return 'reply_poller_stale';
  }
}

/**
 * Applies every recorded Gmail reply whose effect is still pending. The poller runs it first in
 * every poll and the sender runs it after reconciliation and before any send, so a reply held
 * while its conversation was provider-ambiguous is applied before a follow-up can go out once
 * the conversation is reopened. Returns the settled counts and every conversation that still
 * has a pending reply, read uncapped after the apply (the sender sends nothing to them in that
 * run).
 */
export async function applyPendingPursueCimReplies({ storage, now } = {}) {
  const outcome = { settled: 0, pending: 0, counts: {}, pendingConversationIds: new Set() };
  if (typeof storage?.listPendingGmailReplyMessages !== 'function') return outcome;
  for (const record of await storage.listPendingGmailReplyMessages({ limit: PENDING_LIMIT })) {
    if (!INBOUND_OUTCOME[record.classification]) continue;
    let settled = false;
    try {
      settled = await applyRecorded({ storage, record, now });
    } catch {
      settled = false;
    }
    if (settled) {
      outcome.settled += 1;
      const counter = COUNTER[record.classification];
      outcome.counts[counter] = (outcome.counts[counter] || 0) + 1;
    } else {
      outcome.pending += 1;
      outcome.pendingConversationIds.add(record.conversationId);
    }
  }
  // Every conversation still holding a pending reply, not only those in this page: the sender
  // sends nothing to any of them, however many pending rows come first.
  if (typeof storage.listGmailPendingReplyConversationIds === 'function') {
    for (const conversationId of await storage.listGmailPendingReplyConversationIds()) {
      outcome.pendingConversationIds.add(conversationId);
    }
  }
  return outcome;
}

/**
 * One reply poll. `now` is an instant or a clock function. Returns counts only:
 * `{ processed, responded, ownerReplied, bounced, autoReplies, stopped, stoppedElsewhere,
 *    pending, failed, brokersUnchecked, checkpointExpired, checkpointAdvanced }`, plus
 * `stoppedFor: 'gmail_not_connected'` when there is no active connection. `responded`,
 * `stopped`, `ownerReplied` and `bounced` count effects applied in this poll (new or previously
 * pending); `pending` counts recorded replies still waiting to apply; `stoppedElsewhere` counts
 * campaigns stopped because their broker answered about another listing or in a new email;
 * `failed` counts new messages that could not be recorded, which holds the checkpoint;
 * `brokersUnchecked` counts brokers whose new mail could not be searched, whose normalized
 * addresses are added to `uncheckedBrokers` when the caller passes a Set. Throws when the poll
 * could not read everything else it had to; what it did read is applied.
 */
export async function runPursueCimReplyPoll({ storage, mailProvider, now, config,
  uncheckedBrokers = new Set() } = {}) {
  if (!storage) throw new Error('Pursue reply poller storage is unavailable');
  const summary = emptySummary();
  const connection = await storage.getGmailConnection();
  if (!connection) return { ...summary, stoppedFor: 'gmail_not_connected' };
  const provider = mailProvider || createGmailCimProvider({ storage, config: config || getConfig() });
  const recorder = messageRecorder({ storage, connection, now, summary });

  const earlier = await applyPendingPursueCimReplies({ storage, now });
  for (const [counter, value] of Object.entries(earlier.counts)) summary[counter] += value;
  summary.pending = earlier.pending;

  // Open conversations, and the closed ones of every broker who still has an open campaign
  // (after the owner took one over, say): a reply there from anyone else stops the broker too.
  const open = await storage.listOpenGmailConversations();
  const listed = new Set(open.map(({ conversationId }) => conversationId));
  const closed = (await storage.listPursueBrokerContacts())
    .filter((contact) => contact.openCampaigns.length > 0)
    .flatMap((contact) => contact.conversations)
    .filter(({ conversationId }) => !listed.has(conversationId))
    .map(({ conversationId, gmailThreadId }) => ({ conversationId, gmailThreadId }));
  const conversations = [...open, ...closed]
    .filter((conversation) => GMAIL_ID.test(conversation.gmailThreadId || ''));
  const byThread = new Map(conversations.map((conversation) => [conversation.gmailThreadId,
    conversation]));
  const checkpoint = connection.history_checkpoint ?? null;
  const changes = await provider.listThreadChanges({ checkpoint, threadIds: [...byThread.keys()],
    withBodyPrefix: true });
  summary.checkpointExpired = Boolean(changes?.checkpointExpired);

  const unique = new Map();
  for (const message of Array.isArray(changes?.messages) ? changes.messages : []) {
    if (typeof message?.id !== 'string' || !GMAIL_ID.test(message.id)) continue;
    if (!byThread.has(message.threadId) || unique.has(message.id)) continue;
    if (Array.isArray(message.labelIds) && message.labelIds.includes('DRAFT')) continue;
    unique.set(message.id, message);
  }
  const messages = [...unique.values()].sort(oldestFirst);
  const recorded = await recordedIds(storage, messages.map(({ id }) => id));
  // After the history read: every send that can appear in it was prepared before it.
  const known = messages.some(({ id }) => !recorded.has(id))
    ? await knownIdentities(storage, conversations.map(({ conversationId }) => conversationId),
      connection.email_address)
    : { messageIds: new Set(), providerMessageIds: new Set() };

  for (const message of messages) {
    if (recorded.has(message.id)) continue;
    if (await recorder.recordAndApply(message, byThread.get(message.threadId).conversationId, known)) {
      recorded.add(message.id);
    }
  }

  const next = changes?.nextCheckpoint === undefined || changes?.nextCheckpoint === null
    ? null : String(changes.nextCheckpoint);
  if (summary.failed === 0 && next && next !== checkpoint) {
    summary.checkpointAdvanced = await storage.updateGmailHistoryCheckpoint({ expected: checkpoint,
      next, now: instantOf(now) });
  }

  try {
    await recorder.readBrokerMail({ provider, contacts: await storage.listPursueBrokerContacts(),
      uncheckedBrokers });
    summary.brokersUnchecked = uncheckedBrokers.size;
  } finally {
    // Also after a failed read: what is already recorded stops the broker's other listings now.
    summary.stoppedElsewhere = await stopAnsweredBrokerCampaigns({ storage, now: instantOf(now),
      actor: PURSUE_CIM_REPLY_POLLER_ACTOR });
  }
  return summary;
}

/**
 * One broker's new mail, checked right before an email to them is authorized (the sender): the
 * mailbox is asked about that broker alone, from firstContactAt, what it finds is recorded and
 * applied, and every listing of a broker who has answered stops. Returns true when the broker's
 * mail was read completely and every new message recorded, false otherwise (the caller then holds
 * the email). Also false while a deal of theirs the owner closed in the tracker could not be
 * stopped. Also false when the records show no listing of theirs being emailed: then nobody's
 * mail was asked for. Throws when the records or the mailbox cannot be read.
 */
export async function checkPursueBrokerMail({ storage, mailProvider, now, config, address } = {}) {
  if (!storage) throw new Error('Pursue reply poller storage is unavailable');
  const connection = await storage.getGmailConnection();
  if (!connection) return false;
  const provider = mailProvider || createGmailCimProvider({ storage, config: config || getConfig() });
  const contacts = await storage.listPursueBrokerContacts({ recipientAddress: address });
  // (A broker who has answered is not asked about again; their records refuse them every email.)
  if (!contacts.some((contact) => brokerAnswered(contact) || contact.openCampaigns.length > 0)) return false;
  const summary = emptySummary();
  const unchecked = new Set();
  await messageRecorder({ storage, connection, now, summary }).readBrokerMail({ provider, contacts,
    uncheckedBrokers: unchecked });
  await stopAnsweredBrokerCampaigns({ storage, now: instantOf(now), actor: PURSUE_CIM_REPLY_POLLER_ACTOR });
  const closedStillRunning = (await storage.listPursueBrokerContacts({ recipientAddress: address }))
    .some((contact) => contact.openCampaigns.some((campaign) => campaign.closedBy));
  return unchecked.size === 0 && summary.failed === 0 && !closedStillRunning;
}

function emptySummary() {
  return { processed: 0, responded: 0, ownerReplied: 0, bounced: 0, autoReplies: 0, stopped: 0,
    stoppedElsewhere: 0, pending: 0, failed: 0, brokersUnchecked: 0, checkpointExpired: false,
    checkpointAdvanced: false };
}

/**
 * Records and applies new messages for one poll or one broker check, counting into `summary`.
 */
function messageRecorder({ storage, connection, now, summary }) {
  let signatureText;
  let brokerAddresses;
  const count = (classification) => {
    if (COUNTER[classification]) summary[COUNTER[classification]] += 1;
  };
  return { readBrokerMail, recordAndApply };

  /**
   * Step 7: what each of `contacts` with an open campaign wrote, in any thread, since the listing
   * was pursued or the app first emailed them, whichever came first (firstContactAt). A broker
   * whose mail could not be searched or read completely is added to `uncheckedBrokers`.
   */
  async function readBrokerMail({ provider, contacts, uncheckedBrokers }) {
    const senders = contacts.filter((contact) => contact.openCampaigns.length > 0
      && !brokerAnswered(contact))
      .map((contact) => ({ address: contact.address, after: contact.firstContactAt,
        variants: contact.variants }));
    if (senders.length === 0) return;
    const found = await provider.listMessagesFrom({ senders, withBodyPrefix: true,
      recordedIds: (ids) => recordedIds(storage, ids) });
    // Not called checked: the sender holds that broker's email; everyone else's answer is complete.
    for (const address of Array.isArray(found?.failed) ? found.failed : []) uncheckedBrokers.add(address);
    const ofThread = new Map(contacts.flatMap((contact) => contact.conversations)
      .filter((conversation) => conversation.gmailThreadId)
      .map((conversation) => [conversation.gmailThreadId, conversation.conversationId]));
    // A message in a new thread is tied to a listing only when its headers name that listing's
    // email; otherwise it is recorded for the broker, under no listing.
    const { owners } = found.messages.some((message) => !ofThread.has(message.threadId))
      ? await knownIdentities(storage, contacts.flatMap((contact) => contact.conversations)
        .map(({ conversationId }) => conversationId), connection.email_address)
      : { owners: new Map() };
    for (const message of [...found.messages].sort(oldestFirst)) {
      const conversationId = ofThread.get(message.threadId) ?? namedConversation(message, owners)
        ?? brokerAddressConversationKey(replyFromAddress(message.headers?.from));
      await recordAndApply(message, conversationId, { messageIds: [], providerMessageIds: [] },
        ofThread.has(message.threadId));
    }
  }

  /**
   * Classifies one new message, records it, and applies what it means. Outside the
   * conversation's own thread only a broker's own words (reply, stop) mean anything. Returns
   * false when it could not be recorded.
   */
  async function recordAndApply(message, conversationId, known, inThread = true) {
    // Lines of our own Gmail signature in a reply are not the broker's words.
    signatureText ??= (await readPursueEmailSignature(storage))?.text ?? '';
    // The sender as one broker, in any form of their address (normalizeBrokerAddress). Automatic mail
    // from a broker's own address is the broker writing (classifyPursueCimReply).
    const from = normalizeBrokerAddress(replyFromAddress(message.headers?.from));
    brokerAddresses ??= new Set((await storage.listPursueBrokerContacts())
      .filter((contact) => contact.conversations.length > 0).map((contact) => contact.address));
    const classification = classifyPursueCimReply({ message,
      connectedAddress: connection.email_address, knownMessageIds: known.messageIds,
      knownProviderMessageIds: known.providerMessageIds, signatureText,
      fromBroker: brokerAddresses.has(from) });
    const record = { gmailMessageId: message.id, gmailThreadId: message.threadId, conversationId,
      classification, fromFingerprint: from ? sha256(from) : null, messageAt: messageInstant(message) };
    const effectful = inThread ? Boolean(INBOUND_OUTCOME[classification])
      : BROKER_ANSWER_CLASSIFICATIONS.includes(classification);
    try {
      await storage.recordGmailReplyMessage({ ...record, applied: !effectful, now: instantOf(now) });
    } catch {
      // Not recorded: the checkpoint does not advance past it, so the next poll reads it again.
      summary.failed += 1;
      return false;
    }
    summary.processed += 1;
    if (!effectful) {
      count(classification);
      return true;
    }
    let settled = false;
    try {
      settled = await applyRecorded({ storage, now, record: { ...record,
        inReplyTo: message.headers?.inReplyTo ?? '', references: message.headers?.references ?? '' } });
    } catch {
      settled = false;
    }
    if (settled) count(classification);
    else summary.pending += 1;
    return true;
  }
}
