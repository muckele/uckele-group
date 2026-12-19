// Input validation and row shapes shared by the SQLite and Supabase adapters for the
// Gmail connection, the Pursue send controls and the conversation Gmail thread.
// Validation messages name the field only, never its value, so a refresh token can
// never reach an error message.
import { ownerClosedDeal } from '../services/pursuitTracker.js';
import { sha256 } from '../utils/security.js';

export const PURSUE_SEND_CONTROL_KEYS = Object.freeze({
  live_sending: 'liveSending',
  contact_rule: 'contactRule',
  wording_approval: 'wordingApproval',
});

// Codes a provider-pending transmission may be released under (Ruling D): Gmail refused it
// before acceptance (quota) or nothing reached Gmail (a not-attempted outcome, Ruling E).
export const CIM_PROVIDER_RELEASE_CODES = Object.freeze(['provider_quota', 'gmail_token_invalid',
  'gmail_token_refresh_failed', 'gmail_not_connected', 'gmail_access_denied',
  'provider_seam_not_entered']);
// Ruling M: a provider-pending transmission whose provider seam was never entered cannot have
// reached the provider (the seam is durable before any provider call). It is released under
// this code once its authorization was consumed at least this long ago.
export const CIM_PROVIDER_SEAM_NOT_ENTERED = 'provider_seam_not_entered';
export const CIM_PROVIDER_SEAM_NOT_ENTERED_GRACE_MS = 10 * 60 * 1000;
// The membership cancellation reason a release records; it is the only cancelled membership
// that does not block the touch from being claimed again.
export const CIM_PROVIDER_RELEASE_CANCELLATION = 'provider-unsent-release';

export const SEND_CONTROL_AUDIT_EVENT = 'send-control-changed';
export const SEND_CONTROL_AUDIT_SOURCE = 'pursue-send-controls';

// The Task 2 token format: v1.<iv b64>.<tag b64>.<ciphertext b64>.
const ciphertextPattern = /^v1\.[A-Za-z0-9+/_=-]+\.[A-Za-z0-9+/_=-]+\.[A-Za-z0-9+/_=-]+$/;
const checkpointPattern = /^[0-9]{1,30}$/;
const errorCodePattern = /^[a-z0-9_]{1,80}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const threadIdPattern = /^[A-Za-z0-9_-]{1,240}$/;

function invalid(name) {
  return new Error(`Invalid ${name}`);
}

function text(value, name, maximum, minimum = 1) {
  if (typeof value !== 'string' || value.length < minimum || value.length > maximum
    || value.trim() !== value) throw invalid(name);
  return value;
}

function instant(value, name = 'now') {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw invalid(name);
  return new Date(value).toISOString();
}

function checkpoint(value, name = 'historyCheckpoint') {
  if (value === null || value === undefined) return null;
  const normalized = Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  if (typeof normalized !== 'string' || !checkpointPattern.test(normalized)) throw invalid(name);
  return normalized;
}

function optionalInstant(value) {
  return value === null || value === undefined ? null : new Date(value).toISOString();
}

export function sendControlConflictError() {
  const error = new Error('send_control_conflict');
  error.code = 'send_control_conflict';
  return error;
}

export function validateSaveGmailConnection(command = {}) {
  const { grantedScopes } = command;
  if (!Array.isArray(grantedScopes) || grantedScopes.length > 20
    || grantedScopes.some((scope) => typeof scope !== 'string' || scope.length < 1
      || scope.length > 200 || /\s/.test(scope))) throw invalid('grantedScopes');
  const refreshTokenCiphertext = command.refreshTokenCiphertext;
  if (typeof refreshTokenCiphertext !== 'string' || refreshTokenCiphertext.length > 8192
    || !ciphertextPattern.test(refreshTokenCiphertext)) throw invalid('refreshTokenCiphertext');
  return {
    emailAddress: text(command.emailAddress, 'emailAddress', 320, 3),
    refreshTokenCiphertext,
    grantedScopes: [...grantedScopes],
    historyCheckpoint: checkpoint(command.historyCheckpoint),
    connectedBy: text(command.connectedBy, 'connectedBy', 200),
    now: instant(command.now),
  };
}

export function validateRevokeGmailConnection(command = {}) {
  return { revokedBy: text(command.revokedBy, 'revokedBy', 200), now: instant(command.now) };
}

export function validateGmailTokenCheck(command = {}) {
  if (typeof command.ok !== 'boolean') throw invalid('ok');
  if (command.ok) return { ok: true, errorCode: null, now: instant(command.now) };
  if (typeof command.errorCode !== 'string' || !errorCodePattern.test(command.errorCode)) {
    throw invalid('errorCode');
  }
  return { ok: false, errorCode: command.errorCode, now: instant(command.now) };
}

export function validateGmailCheckpointUpdate(command = {}) {
  const next = checkpoint(command.next);
  if (next === null) throw invalid('historyCheckpoint');
  return { expected: checkpoint(command.expected), next, now: instant(command.now) };
}

export function validateSetPursueSendControl(command = {}) {
  const controlKey = command.controlKey;
  if (!Object.hasOwn(PURSUE_SEND_CONTROL_KEYS, controlKey)) throw invalid('controlKey');
  if (typeof command.enabled !== 'boolean') throw invalid('enabled');
  const valueDigest = command.valueDigest ?? null;
  if (valueDigest !== null && (typeof valueDigest !== 'string' || !digestPattern.test(valueDigest))) {
    throw invalid('valueDigest');
  }
  // Approving wording records the approved digest; readiness compares against it.
  if (controlKey === 'wording_approval' && command.enabled && valueDigest === null) {
    throw invalid('valueDigest');
  }
  const policyVersion = command.policyVersion ?? null;
  if (policyVersion !== null) text(policyVersion, 'policyVersion', 120);
  if (!Number.isSafeInteger(command.expectedRevision) || command.expectedRevision < 0) {
    throw invalid('expectedRevision');
  }
  const reason = command.reason ?? '';
  if (typeof reason !== 'string' || reason.length > 500) throw invalid('reason');
  return { controlKey, enabled: command.enabled, valueDigest, policyVersion,
    expectedRevision: command.expectedRevision, actor: text(command.actor, 'actor', 200),
    reason, now: instant(command.now) };
}

export function validateConversationGmailThread(command = {}) {
  const gmailThreadId = command.gmailThreadId;
  if (typeof gmailThreadId !== 'string' || !threadIdPattern.test(gmailThreadId)) {
    throw invalid('gmailThreadId');
  }
  return { conversationId: text(command.conversationId, 'conversationId', 240), gmailThreadId,
    now: instant(command.now) };
}

// An RFC 5322 Message-ID as rfc5322.js accepts it.
const rfcMessageIdPattern = /^<[!-;=?-~]+@[!-;=?-~]+>$/;

/** The Message-ID Gmail actually gave an accepted transmission's sent message. */
export function validateCimCommunicationMessageId(command = {}) {
  const messageId = command.messageId;
  if (typeof messageId !== 'string' || messageId.length > 998 || !rfcMessageIdPattern.test(messageId)) {
    throw invalid('messageId');
  }
  return { transmissionId: text(command.transmissionId, 'transmissionId', 240), messageId,
    now: instant(command.now) };
}

// The owner's Gmail signature snapshot (one row). The HTML is already sanitized by
// emailSignatureHtml.js; the text is derived from it and the digest is its sha256.
export const GMAIL_SIGNATURE_MAX_HTML_CHARS = 256 * 1024;
export const GMAIL_SIGNATURE_MAX_TEXT_CHARS = 128 * 1024;

function signatureBody(value, name, maximum) {
  if (typeof value !== 'string' || value.length > maximum) throw invalid(name);
  return value;
}

/**
 * A refresh attempt. `ok: true` stores the snapshot (and may carry a code, e.g. the signature
 * was too large and is stored empty); `ok: false` records only the attempt and its code, so
 * the previous snapshot is kept.
 */
export function validateGmailSignatureRefresh(command = {}) {
  if (typeof command.ok !== 'boolean') throw invalid('ok');
  const errorCode = command.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== 'string' || !errorCodePattern.test(errorCode))) {
    throw invalid('errorCode');
  }
  const now = instant(command.now);
  if (!command.ok) {
    if (errorCode === null) throw invalid('errorCode');
    return { ok: false, errorCode, now };
  }
  const digest = command.digest;
  if (typeof digest !== 'string' || !digestPattern.test(digest)) throw invalid('digest');
  return {
    ok: true,
    sendAsEmail: text(command.sendAsEmail, 'sendAsEmail', 320, 3),
    html: signatureBody(command.html, 'html', GMAIL_SIGNATURE_MAX_HTML_CHARS),
    text: signatureBody(command.text, 'text', GMAIL_SIGNATURE_MAX_TEXT_CHARS),
    digest,
    errorCode,
    now,
  };
}

/** The signature row in the same shape from both adapters, or null when never refreshed. */
export function normalizeGmailSignatureRow(row) {
  if (!row) return null;
  const loaded = typeof row.signature_digest === 'string' && row.signature_digest !== '';
  return {
    loaded,
    sendAsEmail: loaded ? row.send_as_address : null,
    html: loaded ? row.signature_html ?? '' : null,
    text: loaded ? row.signature_text ?? '' : null,
    digest: loaded ? row.signature_digest : null,
    fetchedAt: loaded ? optionalInstant(row.fetched_at) : null,
    lastAttemptAt: optionalInstant(row.last_attempt_at),
    lastErrorCode: row.last_error_code ?? null,
  };
}

/** One connection row in the same shape from both adapters; scopes are an array. */
export function normalizeGmailConnectionRow(row) {
  if (!row) return null;
  const scopes = typeof row.granted_scopes === 'string'
    ? JSON.parse(row.granted_scopes) : row.granted_scopes;
  return {
    id: row.id,
    email_address: row.email_address,
    refresh_token_ciphertext: row.refresh_token_ciphertext,
    granted_scopes: Array.isArray(scopes) ? scopes : [],
    connected_at: optionalInstant(row.connected_at),
    connected_by: row.connected_by,
    revoked_at: optionalInstant(row.revoked_at),
    revoked_by: row.revoked_by ?? null,
    history_checkpoint: row.history_checkpoint ?? null,
    last_token_ok_at: optionalInstant(row.last_token_ok_at),
    last_error_code: row.last_error_code ?? null,
  };
}

export function normalizeSendControlRow(row) {
  if (!row) {
    return { enabled: false, valueDigest: null, policyVersion: null, changedAt: null,
      changedBy: null, revision: 0 };
  }
  return {
    enabled: row.enabled === true || row.enabled === 1,
    valueDigest: row.value_digest ?? null,
    policyVersion: row.policy_version ?? null,
    changedAt: optionalInstant(row.changed_at),
    changedBy: row.changed_by ?? null,
    revision: Number(row.revision),
  };
}

/** Every control, defaulting to off at revision 0 when it was never set. */
export function normalizeSendControlRows(rows = []) {
  const byKey = new Map(rows.map((row) => [row.control_key, row]));
  return Object.fromEntries(Object.entries(PURSUE_SEND_CONTROL_KEYS)
    .map(([key, name]) => [name, normalizeSendControlRow(byKey.get(key))]));
}

export function normalizeOpenGmailConversationRow(row) {
  return { conversationId: row.conversation_id, gmailThreadId: row.gmail_thread_id,
    campaignId: row.campaign_id ?? null, recipientFingerprint: row.recipient_fingerprint };
}

export function validateCimProviderRelease(command = {}) {
  const payloadDigest = command.payloadDigest;
  if (typeof payloadDigest !== 'string' || !digestPattern.test(payloadDigest)) {
    throw invalid('payloadDigest');
  }
  if (!Number.isSafeInteger(command.expectedRowVersion) || command.expectedRowVersion < 0) {
    throw invalid('expectedRowVersion');
  }
  if (command.provider !== 'gmail') throw invalid('provider');
  if (!CIM_PROVIDER_RELEASE_CODES.includes(command.providerResultCode)) {
    throw invalid('providerResultCode');
  }
  return {
    transmissionId: text(command.transmissionId, 'transmissionId', 240),
    payloadDigest,
    expectedRowVersion: command.expectedRowVersion,
    provider: 'gmail',
    providerResultCode: command.providerResultCode,
    actor: text(command.actor, 'actor', 200),
    now: instant(command.now),
  };
}

// The reply poller's processed-message log (spec §6): only the classification, the Gmail ids,
// a fingerprint of the From address, timestamps and whether its effect has been applied. It is
// written before the effect (applied = false) and settled after it, so a crash in between leaves
// a pending row that the next poll (or the sender, before any send) applies again. Never a body,
// subject or snippet.
export const GMAIL_REPLY_CLASSIFICATIONS = Object.freeze(['ours', 'owner', 'bounce', 'auto-reply',
  'stop', 'reply']);
const gmailIdPattern = /^[A-Za-z0-9_-]{1,240}$/;
const MAX_REPLY_LOOKUP = 500;
const MAX_CONVERSATION_LOOKUP = 500;

function gmailId(value, name) {
  if (typeof value !== 'string' || !gmailIdPattern.test(value)) throw invalid(name);
  return value;
}

function uniqueList(value, name, maximum, item) {
  if (!Array.isArray(value) || value.length > maximum) throw invalid(name);
  const items = value.map((entry) => item(entry, name));
  if (new Set(items).size !== items.length) throw invalid(name);
  return items;
}

export function validateGmailReplyMessage(command = {}) {
  if (!GMAIL_REPLY_CLASSIFICATIONS.includes(command.classification)) throw invalid('classification');
  const fromFingerprint = command.fromFingerprint ?? null;
  if (fromFingerprint !== null && (typeof fromFingerprint !== 'string'
    || !digestPattern.test(fromFingerprint))) throw invalid('fromFingerprint');
  const messageAt = command.messageAt === null || command.messageAt === undefined
    ? null : instant(command.messageAt, 'messageAt');
  if (typeof command.applied !== 'boolean') throw invalid('applied');
  return {
    gmailMessageId: gmailId(command.gmailMessageId, 'gmailMessageId'),
    gmailThreadId: gmailId(command.gmailThreadId, 'gmailThreadId'),
    conversationId: text(command.conversationId, 'conversationId', 240),
    classification: command.classification,
    fromFingerprint,
    messageAt,
    applied: command.applied,
    now: instant(command.now),
  };
}

export function validateGmailPendingReplyLookup(command = {}) {
  const limit = command.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw invalid('limit');
  return { limit };
}

export function validateGmailReplyMessageLookup(command = {}) {
  return { gmailMessageIds: uniqueList(command.gmailMessageIds, 'gmailMessageIds',
    MAX_REPLY_LOOKUP, gmailId) };
}

export function validateGmailSentIdentityLookup(command = {}) {
  return { conversationIds: uniqueList(command.conversationIds, 'conversationIds',
    MAX_CONVERSATION_LOOKUP, (value, name) => text(value, name, 240)) };
}

export function normalizeGmailReplyMessageRow(row) {
  return {
    gmailMessageId: row.gmail_message_id,
    gmailThreadId: row.gmail_thread_id,
    conversationId: row.conversation_id,
    classification: row.classification,
    fromFingerprint: row.from_fingerprint ?? null,
    messageAt: optionalInstant(row.message_at),
    processedAt: optionalInstant(row.processed_at),
    applied: row.applied === true || row.applied === 1,
  };
}

/** One transmission of a polled conversation: what makes a thread message "ours". */
export function normalizeGmailSentIdentityRow(row) {
  return {
    conversationId: row.conversation_id,
    transmissionId: row.transmission_id,
    fromAddress: row.from_address ?? null,
    providerMessageId: row.provider === 'gmail' ? row.provider_message_id ?? null : null,
    rfcMessageId: row.rfc_message_id ?? null,
  };
}

// What the app has sent to a broker and heard back, by address, across every listing. One read
// answers three questions: has anything gone to this address today, has this broker answered,
// and which campaigns must stop when they do. Addresses are compared by normalizeBrokerAddress.
const OPEN_CAMPAIGN_STATES = new Set(['queued', 'waiting-on-eligibility', 'initial-pending',
  'active-follow-up', 'action-required', 'provider-ambiguous']);
// Accepted, still at the provider, or with an unknown outcome: the broker may have this email.
export const POSSIBLY_SENT_TRANSMISSION_STATES = Object.freeze(['accepted', 'provider-pending', 'ambiguous']);
export const BROKER_ANSWER_CLASSIFICATIONS = Object.freeze(['reply', 'stop']);
// Why a campaign stopped when its broker answered about another listing, or in a new email.
export const BROKER_REPLIED_ELSEWHERE = 'broker_replied_elsewhere';
// An outbound CRM email in one of these states was accepted by the provider: the app sent it.
export const SENT_COMMUNICATION_STATES = Object.freeze(['accepted', 'delivered', 'delayed', 'bounced',
  'complained', 'replied']);

/**
 * Emails the app sent a broker outside Pursue, as `{ address, at, kind }`: a Stage 1 CIM request
 * with a durable sent record (a provider acceptance or a provider message id; kind
 * `cim-request`), and an outbound CRM email the provider accepted (kind `crm`).
 * `communications[].to_addresses` is an array or its JSON text.
 */
export function brokerPriorEmails({ cimRequests = [], communications = [] } = {}) {
  const emails = [];
  for (const row of cimRequests) {
    if (!row.first_provider_accepted_at && !row.provider_message_id) continue;
    const at = row.first_provider_accepted_at ?? row.first_requested_at ?? row.created_at;
    if (at && Number.isFinite(Date.parse(at))) {
      emails.push({ address: row.recipient_email, at: optionalInstant(at), kind: 'cim-request' });
    }
  }
  for (const row of communications) {
    if (row.direction !== 'outbound' || row.channel !== 'email'
      || !SENT_COMMUNICATION_STATES.includes(row.delivery_state)
      || !Number.isFinite(Date.parse(row.occurred_at ?? ''))) continue;
    let addresses = row.to_addresses;
    if (typeof addresses === 'string') {
      try {
        addresses = JSON.parse(addresses);
      } catch {
        addresses = [];
      }
    }
    for (const address of Array.isArray(addresses) ? addresses : []) {
      if (typeof address === 'string') emails.push({ address, at: optionalInstant(row.occurred_at), kind: 'crm' });
    }
  }
  return emails;
}

// An address as people type or paste one: letters of any script, no quotes, brackets or separators
// in the name, and a domain that ends in a letter or digit.
const ADDRESS_LABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}_-]*[\\p{L}\\p{N}])?';
const TYPED_ADDRESS = new RegExp(`[^\\s<>()[\\],;:"“”‘’«»*|@\\\\]+@${ADDRESS_LABEL}(?:\\.${ADDRESS_LABEL})+`, 'gu');

/**
 * Every email address in a typed text, lowercased: several of them, a name around one, `mailto:`,
 * brackets or punctuation stuck to it. The ones in <angle brackets>, where a mail program puts
 * the sender, come first.
 */
export function emailAddressesIn(value) {
  // (Invisible formatting characters come along with a pasted address.)
  const written = String(value ?? '').replace(/\p{Cf}/gu, '').toLowerCase();
  const bracketed = written.match(/<[^<>]*>/g) ?? [];
  return [...new Set([...bracketed, written].flatMap((part) => part.match(TYPED_ADDRESS) ?? [])
    .map((address) => address.replace(/^['./]+/, '')).filter((address) => !address.startsWith('@')))];
}

/**
 * Whether a tracker event (`stage-move` or `reply-type`) is the owner saying this broker answered:
 * the deal moved to "Broker replied", or any kind of reply ("Not available" is one too).
 */
export function trackerSaysBrokerReplied(event) {
  return event.kind === 'reply-type' || (event.kind === 'stage-move' && event.stage === 'broker-replied');
}

/**
 * What brokers wrote outside the owner's Gmail, as `{ id, address, at }`, with `said` when the owner
 * told the app so:
 * - every inbound CRM email, whoever recorded it (the Resend webhook, which can't tell an
 *   out-of-office from an answer, or the owner by hand). It counts for every address in its
 *   sender, the saved one and what the owner typed (`typed_sender`). With no address there at all,
 *   only a name or nothing, it counts for its CRM record's broker (`broker_email`). A phone call
 *   is not an email;
 * - every CIM request marked responded, unless by the owner's own message;
 * - the owner saying in the tracker that the broker replied (trackerSaysBrokerReplied), for the
 *   deal's broker, also once the deal is moved to another stage. `broker_address` holds the
 *   address the deal's campaign writes to or, without a campaign, every one its CRM record and its
 *   listing name;
 * - a CRM record whose pipeline stage says so now (`crmRecords`), for its deal's broker.
 */
export function brokerOtherAnswers({ communications = [], cimRequests = [], stageEvents = [], crmRecords = [] } = {}) {
  // (CRM metadata is free-form: an instant there may not be one.)
  const saidOf = (row, id, instant) => emailAddressesIn(row.broker_address)
    .map((address) => ({ id, address, at: earliestInstant([instant]), said: true }));
  return [
    ...stageEvents.filter(trackerSaysBrokerReplied)
      .flatMap((row) => saidOf(row, `tracker-event:${row.id}`, row.created_at)),
    ...crmRecords.flatMap((row) => saidOf(row, `crm-stage:${row.id}`, row.updated_at)),
    ...communications.filter((row) => row.direction === 'inbound' && row.channel === 'email').flatMap((row) => {
      const senders = emailAddressesIn(`${row.from_address ?? ''} ${row.typed_sender ?? ''}`);
      const addresses = senders.length > 0 ? senders : emailAddressesIn(row.broker_email);
      return [...new Set(addresses.map(normalizeBrokerAddress))].map((address) => (
        { id: `crm-communication:${row.id}`, address, at: optionalInstant(row.occurred_at) }));
    }),
    ...cimRequests.filter((row) => !row.responded_from_own_mailbox
      && (row.status === 'responded' || row.request_state === 'responded' || row.responded_at))
      .map((row) => ({ id: `cim-request:${row.id}`, address: row.recipient_email,
        at: optionalInstant(row.responded_at ?? row.updated_at) })),
  ];
}

// One service under two names, where dots in the name mean nothing: jane.doe@gmail.com,
// janedoe@gmail.com and janedoe@googlemail.com are one mailbox. Dots count at every other domain.
const GMAIL_DOMAINS = Object.freeze(['gmail.com', 'googlemail.com']);

/**
 * The key one broker is compared by, never an address to send to: trimmed and lowercased, without
 * a name around it (`Bob <bob@firm.com>`) or any +tag (bob+deals@firm.com and bob@firm.com are
 * one broker) and, for Gmail, without dots and at gmail.com.
 */
export function normalizeBrokerAddress(value) {
  const written = String(value ?? '').trim().toLowerCase();
  const address = /<\s*([^<>\s]+@[^<>\s]+)\s*>[^<>]*$/.exec(written)?.[1] ?? written;
  const at = address.lastIndexOf('@');
  const plus = address.indexOf('+');
  const name = address.slice(0, plus > 0 && plus < at ? plus : Math.max(at, 0));
  const undotted = name.replaceAll('.', '');
  if (undotted && GMAIL_DOMAINS.includes(address.slice(at + 1))) return `${undotted}@${GMAIL_DOMAINS[0]}`;
  return `${name}${address.slice(Math.max(at, 0))}`;
}

/**
 * The addresses to search a mailbox for to find mail from a normalized broker address. For Gmail
 * also every form with one dot, and googlemail.com: a search may take dots literally.
 */
export function brokerAddressSearchForms(address) {
  const at = address.lastIndexOf('@');
  if (address.slice(at + 1) !== GMAIL_DOMAINS[0]) return [address];
  const name = address.slice(0, at);
  const names = [name, ...Array.from({ length: name.length - 1 },
    (_, index) => `${name.slice(0, index + 1)}.${name.slice(index + 1)}`)];
  return names.flatMap((form) => GMAIL_DOMAINS.map((domain) => `${form}@${domain}`));
}

/** The domains, with their @, an address with this normalized form can have. */
export function brokerAddressDomains(address) {
  const domain = address.slice(address.lastIndexOf('@') + 1);
  return (domain === GMAIL_DOMAINS[0] ? GMAIL_DOMAINS : [domain]).map((name) => `@${name}`);
}

/**
 * SQL LIKE patterns (backslash escapes) that match every form of a normalized broker address, and
 * more: `bob@firm.com` gives `%bob%@firm.com%`. For Gmail, whose dots can be anywhere, every Gmail
 * address. The caller keeps the rows whose normalized address is this one.
 */
export function brokerAddressPatterns(address) {
  const escape = (text) => text.replace(/[\\%_]/g, '\\$&');
  const at = address.lastIndexOf('@');
  if (at < 1) return [escape(address)];
  const domains = brokerAddressDomains(address);
  const name = domains.length > 1 ? '' : escape(address.slice(0, at));
  return domains.map((domain) => `%${name}%${escape(domain)}%`);
}

/** The deals that have a campaign still running. */
export function dealsWithOpenCampaign(campaigns) {
  return [...new Set(campaigns.filter((row) => OPEN_CAMPAIGN_STATES.has(row.state)).map((row) => row.opportunity_id))];
}

/** `{ recipientAddress }` for one broker, or nothing for every broker the app has a conversation with. */
export function validateBrokerContactLookup(command = {}) {
  if (command.recipientAddress === undefined || command.recipientAddress === null) {
    return { recipientAddress: null };
  }
  const recipientAddress = normalizeBrokerAddress(command.recipientAddress);
  if (recipientAddress.length < 3 || recipientAddress.length > 320) throw invalid('recipientAddress');
  return { recipientAddress };
}

/** The earliest of the instants given, as an ISO string, or null when none is one. */
function earliestInstant(values) {
  const times = values.map((value) => Date.parse(value ?? '')).filter(Number.isFinite);
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

function byInstant(left, right, instantKey, idKey) {
  return (Date.parse(left[instantKey] ?? '') || 0) - (Date.parse(right[instantKey] ?? '') || 0)
    || String(left[idKey]).localeCompare(String(right[idKey]));
}

/**
 * Groups raw rows into one contact per normalized address, in address order:
 * `{ address, conversations, openCampaigns, sends, answers, otherAnswers, responded }`.
 * - `sends`: emails the broker may have, oldest first, each with the instant it was handed over;
 * - `answers`: recorded broker messages (reply or stop), oldest first. A message answers for the
 *   conversation it was recorded on and for the address it came from, so a broker who writes from
 *   a second address the app has also emailed has answered for both;
 * - `openCampaigns`: the campaigns still running, with `closedBy`: the tracker event or CRM stage,
 *   as `{ id, at }`, by which the owner moved the deal past "SIM requested" since pursuing it
 *   (ownerClosedDeal, from the deal's bundle in `pursuits`), or null;
 * - `otherAnswers`: what the broker wrote outside the owner's Gmail (brokerOtherAnswers), as
 *   `{ id, at }`, oldest first;
 * - `responded`: a conversation or campaign to the address already ended because the broker
 *   answered, on any listing. That alone counts for good, whatever later happens to the message or
 *   the CRM record it came from;
 * - `variants`: every exact form of the address the app wrote to, lowercased, with the address
 *   itself, so a mailbox search can ask for each;
 * - `firstContactAt`: from when the broker's mail counts: the earliest of the enrollment and
 *   creation of each open campaign to the address, the first Pursue email that may have reached
 *   it, and the first email the app sent it any other way (`priorEmails`, brokerPriorEmails): a
 *   CIM request to any form of the address, a CRM email to a form a listing or CIM request used.
 *   Null when there is none of these.
 * `replies` may hold rows of any classification. An address without any conversation still gets a
 * contact when the owner said its broker replied, and with `address` set when a recorded answer came
 * from it.
 */
export function groupBrokerContacts({ conversations = [], campaigns = [], transmissions = [],
  replies = [], otherAnswers = [], pursuits = [], priorEmails = [], address: askedAddress = null }) {
  const closed = new Map(pursuits.map((bundle) => [bundle.opportunityId, ownerClosedDeal(bundle)]));
  const closedBy = (campaign) => {
    const by = closed.get(campaign.opportunity_id);
    return by ? { id: by.id, at: by.at } : null;
  };
  const contacts = new Map();
  const ofConversation = new Map();
  const ofFingerprint = new Map();
  const contactFor = (address) => {
    if (!contacts.has(address)) {
      const contact = { address, variants: new Set([address]), conversations: [], openCampaigns: [],
        sends: [], answers: [], otherAnswers: [], responded: false, starts: [] };
      contacts.set(address, contact);
      ofFingerprint.set(sha256(address), contact);
    }
    return contacts.get(address);
  };
  if (askedAddress !== null) contactFor(askedAddress);
  for (const row of conversations) {
    const contact = contactFor(normalizeBrokerAddress(row.recipient_address));
    // A message recorded with the exact address the app wrote to is from this broker too.
    const exact = String(row.recipient_address ?? '').trim().toLowerCase();
    contact.variants.add(exact);
    ofFingerprint.set(sha256(exact), contact);
    contact.conversations.push({ conversationId: row.id, gmailThreadId: row.gmail_thread_id ?? null,
      state: row.state });
    if (row.state === 'responded') contact.responded = true;
    ofConversation.set(row.id, contact);
  }
  for (const row of campaigns) {
    const contact = ofConversation.get(row.conversation_id);
    if (!contact) continue;
    if (row.state === 'responded' || row.reason_code === BROKER_REPLIED_ELSEWHERE) contact.responded = true;
    if (!OPEN_CAMPAIGN_STATES.has(row.state)) continue;
    contact.starts.push(row.created_at, row.enrollment_created_at);
    contact.openCampaigns.push({ campaignId: row.id, conversationId: row.conversation_id,
      opportunityId: row.opportunity_id, state: row.state,
      terminalRevision: Number(row.terminal_revision), rowVersion: Number(row.row_version),
      closedBy: closedBy(row) });
  }
  for (const row of transmissions) {
    const contact = ofConversation.get(row.conversation_id);
    if (!contact || !POSSIBLY_SENT_TRANSMISSION_STATES.includes(row.state)) continue;
    contact.sends.push({ transmissionId: row.id, conversationId: row.conversation_id,
      state: row.state, at: optionalInstant(row.provider_seam_entered_at
        ?? row.provider_invocation_authorized_at ?? row.created_at) });
  }
  // A CIM request counts for the broker under any form of the address. A CRM email counts when
  // it went to a form the app knows for them (`forms`: a listing's or a CIM request's), so a
  // single-broker read can ask for exactly those.
  const forms = new Map([...contacts.values()].map((contact) => [contact, new Set(contact.variants)]));
  for (const email of priorEmails.filter(({ kind }) => kind !== 'crm')) {
    const contact = contacts.get(normalizeBrokerAddress(email.address));
    if (!contact) continue;
    contact.starts.push(email.at);
    forms.get(contact).add(String(email.address ?? '').trim().toLowerCase());
  }
  for (const email of priorEmails.filter(({ kind }) => kind === 'crm')) {
    const contact = contacts.get(normalizeBrokerAddress(email.address));
    if (contact && forms.get(contact).has(String(email.address).trim().toLowerCase())) contact.starts.push(email.at);
  }
  for (const raw of replies) {
    if (!BROKER_ANSWER_CLASSIFICATIONS.includes(raw.classification)) continue;
    const answer = normalizeGmailReplyMessageRow(raw);
    for (const contact of new Set([ofConversation.get(answer.conversationId),
      ofFingerprint.get(answer.fromFingerprint)])) {
      if (contact) contact.answers.push(answer);
    }
  }
  for (const { address, said, ...answer } of otherAnswers) {
    const key = normalizeBrokerAddress(address);
    const contact = said && askedAddress === null ? contactFor(key) : contacts.get(key);
    contact?.otherAnswers.push(answer);
  }
  const known = [...contacts.values()].filter((contact) => contact.conversations.length > 0
    || contact.answers.length > 0 || contact.otherAnswers.length > 0);
  return known.map(({ starts, ...contact }) => ({
    ...contact,
    firstContactAt: earliestInstant([...starts, ...contact.sends.map((send) => send.at)]),
    variants: [...contact.variants].sort(),
    conversations: contact.conversations.sort((left, right) =>
      left.conversationId.localeCompare(right.conversationId)),
    openCampaigns: contact.openCampaigns.sort((left, right) =>
      left.campaignId.localeCompare(right.campaignId)),
    sends: contact.sends.sort((left, right) => byInstant(left, right, 'at', 'transmissionId')),
    answers: contact.answers.sort((left, right) => byInstant(left, right, 'messageAt', 'gmailMessageId')),
    otherAnswers: contact.otherAnswers.sort((left, right) => byInstant(left, right, 'at', 'id')),
  })).sort((left, right) => left.address.localeCompare(right.address));
}
