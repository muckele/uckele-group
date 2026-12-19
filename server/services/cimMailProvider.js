// The mail provider seam for Pursue CIM campaigns (spec §4.3). Two implementations exist:
// gmailCimProvider.js (Gmail REST) and fakeCimProvider.js (tests). Callers depend only on
// the shape documented here.
import { brokerAddressSearchForms, normalizeBrokerAddress } from '../storage/gmailSendStorageContract.js';

/**
 * @typedef {'accepted'|'definitive-failure'|'ambiguous'|'quota'|'not-attempted'} CimSendOutcome
 * - accepted: the provider returned an id; the message is sent.
 * - definitive-failure: rejected for good (a non-quota 4xx, or an invalid message caught locally).
 * - ambiguous: timeout, 5xx or lost response; reconcile with findSent before anything else.
 * - quota: rejected before acceptance by a rate or daily limit; nothing was sent.
 * - not-attempted: nothing was sent and the message is not at fault (no connection, revoked or
 *   failed token refresh, or the provider rejected our access: Gmail 401 or 403 access reasons).
 */

/**
 * @typedef {object} CimSendResult
 * @property {CimSendOutcome} outcome
 * @property {string|null} messageId provider message id, only when accepted
 * @property {string|null} threadId provider thread id, only when accepted
 * @property {string|null} rfcMessageId our `<{transmissionId}@{sender domain}>`, null if invalid input
 * @property {string} code `accepted`, `gmail_<status>`, `gmail_403_<quota reason>`, `gmail_timeout`,
 *   `gmail_network_error`, `gmail_response_invalid`, `invalid_message`, or a token code
 *   (`gmail_not_connected`, `gmail_token_invalid`, `gmail_token_refresh_failed`, `gmail_access_denied`).
 */

/**
 * The normalized message returned by listThreadChanges. Header values are strings or null.
 * @typedef {object} CimThreadMessage
 * @property {string} id provider message id
 * @property {string} threadId provider thread id
 * @property {string|null} historyId
 * @property {string|null} internalDate ISO-8601 instant the provider received the message
 * @property {string[]} labelIds e.g. `SENT`, `INBOX`
 * @property {{ from: string|null, messageId: string|null, inReplyTo: string|null,
 *   references: string|null, autoSubmitted: string|null, xAutoreply: string|null,
 *   xAutorespond: string|null, precedence: string|null, contentType: string|null,
 *   subject: string|null, xAutoResponseSuppress: string|null,
 *   xMsExchangeInboxRulesLoop: string|null, xMsExchangeAutoResponse: string|null }} headers
 * @property {string|null} [bodyPrefix] first 4096 chars of the text/plain part (null when there is
 *   none); present only when the caller passed `withBodyPrefix: true`. For classification only:
 *   never store it.
 */

/**
 * Provider interface:
 *   name: string
 *   readiness() -> { ready: boolean, reasons: string[] }
 *   send({ transmissionId, to, from, subject, text, html?, threadId?, inReplyTo?, references? })
 *     -> CimSendResult (never throws for provider outcomes)
 *   findSent({ rfcMessageId }) -> { found: true, messageId, threadId } | { found: false }
 *     (throws a code-only error when the search itself fails, so "not found" is never a guess)
 *   listThreadChanges({ checkpoint, threadIds, withBodyPrefix? })
 *     -> { messages: CimThreadMessage[], nextCheckpoint: string|null, checkpointExpired: boolean }
 *     When the checkpoint is missing or expired, `checkpointExpired` is true and `messages` holds
 *     every message of the requested threads; process idempotently by message id.
 *     Throws a code-only error on failure, so the caller never advances its checkpoint.
 *   listMessagesFrom({ senders: [{ address, after, variants? }], recordedIds?, withBodyPrefix? })
 *     -> { messages: Array<CimThreadMessage & { listMail: boolean }>, failed: string[] }
 *     Every message from one of `senders`, received at or after that sender's `after` instant, in
 *     any thread or folder. A sender is one broker: its From matches when it is the same address
 *     as `address` under normalizeBrokerAddress (case, a +tag and Gmail's dots aside); `variants`
 *     are the exact forms to ask for besides `address`. Searches the mailbox for each sender on
 *     its own, from its own `after`, never for anyone else and never for its own address.
 *     `recordedIds(ids)` names the messages already handled, which are not read. `listMail` marks a mailing-list
 *     message (List-Id or List-Unsubscribe); its body is never read, so `bodyPrefix` is null.
 *     `failed` lists the senders (as normalized addresses) whose mail could not be searched or
 *     read completely, so "nothing new" is never a guess for them; the others are complete.
 *     Throws a code-only error only when the mailbox cannot be reached at all (the connection).
 *   readMessageId({ messageId }) -> string (optional) the Message-ID header the provider gave
 *     an accepted message, which may differ from ours; throws a code-only error when unread.
 *   readSignature() -> { ok: true, sendAsEmail, html } | { ok: false, code } (optional) the
 *     owner's signature HTML for the configured send-as address, unsanitized ('' when there is
 *     none); never throws. Pursue emails end with it after emailSignatureHtml.js sanitizes it.
 */
export const CIM_MAIL_PROVIDER_METHODS = Object.freeze(['readiness', 'send', 'findSent', 'listThreadChanges',
  'listMessagesFrom']);
export const CIM_SEND_OUTCOMES = Object.freeze(['accepted', 'definitive-failure', 'ambiguous', 'quota',
  'not-attempted']);
export const CIM_THREAD_MESSAGE_HEADERS = Object.freeze({
  from: 'From',
  messageId: 'Message-ID',
  inReplyTo: 'In-Reply-To',
  references: 'References',
  autoSubmitted: 'Auto-Submitted',
  xAutoreply: 'X-Autoreply',
  xAutorespond: 'X-Autorespond',
  precedence: 'Precedence',
  contentType: 'Content-Type',
  subject: 'Subject',
  xAutoResponseSuppress: 'X-Auto-Response-Suppress',
  xMsExchangeInboxRulesLoop: 'X-MS-Exchange-Inbox-Rules-Loop',
});
// Headers known only by the start of their name (Exchange's X-MS-Exchange-Organization-AutoResponse*
// family). The first one present gives the value; a provider reads them from the full message,
// so they are present only with `withBodyPrefix`.
export const CIM_THREAD_MESSAGE_HEADER_PREFIXES = Object.freeze({
  xMsExchangeAutoResponse: 'X-MS-Exchange-Organization-AutoResponse',
});
export const CIM_BODY_PREFIX_CHARS = 4096;

const TRANSMISSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Throws when `provider` lacks a name or any interface method; returns it otherwise. */
export function assertCimMailProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new Error('cim_mail_provider_invalid');
  if (typeof provider.name !== 'string' || !provider.name) throw new Error('cim_mail_provider_invalid: name');
  for (const method of CIM_MAIL_PROVIDER_METHODS) {
    if (typeof provider[method] !== 'function') throw new Error(`cim_mail_provider_invalid: ${method}`);
  }
  return provider;
}

/** The lowercased domain of the sender address, or null when it is not a plain hostname. */
export function senderDomain(senderAddress) {
  const address = String(senderAddress ?? '').trim();
  const at = address.lastIndexOf('@');
  if (at < 1) return null;
  const domain = address.slice(at + 1).toLowerCase();
  return DOMAIN.test(domain) ? domain : null;
}

// No space, quote, bracket, colon or comma, and no leading "-": nothing that could widen or
// change a mailbox search. Real broker addresses have none of these. The app never emails an
// address it cannot search for (enrollment and the sender refuse it), because a broker whose mail
// it cannot check could not stop it.
const SEARCHABLE_ADDRESS = /^[^\s"(){}[\]<>:;,\\@-][^\s"(){}[\]<>:;,\\@]*@[^\s"(){}[\]<>:;,\\@]+$/;

/** True when `value`, trimmed and lowercased, can be asked for in a Gmail search. */
export function cimSearchableAddress(value) {
  const address = String(value ?? '').trim().toLowerCase();
  return address.length <= 320 && SEARCHABLE_ADDRESS.test(address);
}

/**
 * The searches of listMessagesFrom, one per broker: `{ searches, failed }`. `searches` maps the
 * broker's address (normalizeBrokerAddress) to `{ after, terms }`: the earliest instant (ms) that
 * counts and the addresses to ask for (the broker's address in its brokerAddressSearchForms and
 * every exact form the app wrote to, such as a +tag), earliest first. The mailbox's own address is
 * left out. A broker with an address unsafe in a search, or without a date bound, is never asked
 * for: it is in `failed`.
 */
export function cimMessageSenders(senders, ownAddress) {
  const own = normalizeBrokerAddress(ownAddress);
  const searches = new Map();
  const failed = new Set();
  for (const sender of Array.isArray(senders) ? senders : []) {
    const address = normalizeBrokerAddress(sender?.address);
    if (!address || address === own) continue;
    const terms = [...new Set([...brokerAddressSearchForms(address),
      ...(Array.isArray(sender?.variants) ? sender.variants : [])
        .map((variant) => String(variant ?? '').trim().toLowerCase())])].filter(Boolean);
    const after = Date.parse(sender?.after ?? '');
    if (!terms.every(cimSearchableAddress) || !Number.isFinite(after)) {
      failed.add(address);
      continue;
    }
    const known = searches.get(address);
    searches.set(address, { after: Math.min(after, known?.after ?? Infinity),
      terms: [...new Set([...(known?.terms ?? []), ...terms])] });
  }
  for (const address of failed) searches.delete(address);
  return {
    searches: new Map([...searches].sort(([leftAddress, left], [rightAddress, right]) =>
      left.after - right.after || (leftAddress < rightAddress ? -1 : 1))),
    failed: [...failed].sort(),
  };
}

/** `<{transmissionId}@{sender domain}>`, or null when either part is unsafe in a header. */
export function cimRfcMessageId(transmissionId, senderAddress) {
  const domain = senderDomain(senderAddress);
  if (!domain || typeof transmissionId !== 'string' || !TRANSMISSION_ID.test(transmissionId)) return null;
  return `<${transmissionId}@${domain}>`;
}

/** A send result with the fixed key set; ids are only ever present on `accepted`. */
export function cimSendResult(outcome, { rfcMessageId = null, code, messageId = null, threadId = null }) {
  const accepted = outcome === 'accepted';
  return {
    outcome,
    messageId: accepted ? messageId : null,
    threadId: accepted ? threadId : null,
    rfcMessageId,
    code,
  };
}
