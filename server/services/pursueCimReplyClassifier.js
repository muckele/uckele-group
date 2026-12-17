// Classifies one message of a Pursue CIM Gmail thread (spec 2026-11-03 §6, step 4). The rules
// apply in this exact order and the first match wins:
//   ours        its Message-ID is one of our transmissions (or its Gmail id is a stored send)
//   owner       From is the connected mailbox, and it is not a transmission
//   bounce      a mailer-daemon sender, or multipart/report; report-type=delivery-status
//   auto-reply  an out-of-office or vacation reply, or a read receipt (isOutOfOffice; a subject
//               alone is never enough): never a broker's reply; and, unless it comes from a
//               broker's own address, any other automatic mail: Auto-Submitted other than "no",
//               Precedence bulk / junk
//   reply       automatic mail from a broker's own address (an NDA their system sends, their
//               newsletter), never read for stop words: the broker wrote
//   stop        a stop word as a whole word in the first 4096 characters of the text part
//   reply       anything else from someone else (the match is on the thread, not the sender)
// The body prefix is read here and nowhere else; it is never returned or stored.
import { CIM_BODY_PREFIX_CHARS } from './cimMailProvider.js';

export const PURSUE_CIM_REPLY_CLASSES = Object.freeze(['ours', 'owner', 'bounce', 'auto-reply',
  'stop', 'reply']);

const AUTO_PRECEDENCE = new Set(['auto_reply', 'bulk', 'junk']);
// Whole words: a letter, digit, underscore or hyphen on either side breaks the match, so
// "non-stop", "stopped" and "unsubscribed" are not stop words.
const STOP_WORDS = /(?<![\p{L}\p{N}_-])(?:stop|unsubscribe|remove\s+me|do\s+not\s+contact)(?![\p{L}\p{N}_-])/iu;
// Where quoted history starts: Gmail/Apple "On ... wrote:", Outlook's original-message markers.
const QUOTE_START = /^\s*(?:On\s[^\n]{0,300}wrote:|-{2,}\s*Original Message\s*-{2,}|_{10,}|From:\s.*|Sent from my\s.*)\s*$/im;
// The footer Pursue emails ended with before pursue-cim-initial-v4 / pursue-cim-follow-up-v3
// (they now end with the owner's Gmail signature). Threads already sent still quote it, and a
// reply that carries it unquoted (some clients inline the original) is not asking us to stop.
const OUR_FOOTER = /If you would rather I not reach out about future listings,\s*just reply\s*["“”]?stop["“”]?\.?/giu;

function headerText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The lowercased mailbox address in a From header, or ''. */
export function replyFromAddress(value) {
  const raw = headerText(value);
  if (!raw) return '';
  const bracketed = raw.match(/<\s*([^<>\s]+@[^<>\s]+)\s*>/);
  const bare = bracketed ? null : raw.match(/[^\s<>"',;:()]+@[^\s<>"',;:()]+/);
  return (bracketed?.[1] || bare?.[0] || '').toLowerCase();
}

/** `<id@domain>`, trimmed, with angle brackets added when missing; '' when empty. */
export function normalizeRfcMessageId(value) {
  const raw = headerText(value);
  if (!raw) return '';
  const inner = raw.replace(/^<\s*/, '').replace(/\s*>$/, '');
  return inner ? `<${inner}>` : '';
}

/** The report-type of a multipart/report, or ''. */
function reportType(contentType) {
  const type = headerText(contentType).toLowerCase();
  if (!/^multipart\/report\s*(?:;|$)/.test(type)) return '';
  return type.match(/(?:^|;)\s*report-type\s*=\s*"?([^";\s]+)"?/)?.[1] ?? '';
}

function isBounce(from, contentType) {
  if (from.split('@')[0] === 'mailer-daemon') return true;
  return reportType(contentType) === 'delivery-status';
}

// The start of an out-of-office reply's or a read receipt's subject, as Outlook, Exchange, Gmail
// and common vacation responders write it.
const OUT_OF_OFFICE_SUBJECT = /^\s*(?:automatic\s+reply\s*:|auto\s*:|auto[-\s]?reply|away\s*:|out\s+of\s+(?:the\s+)?office|ooo(?![\p{L}\p{N}])|read\s*:)/iu;

/**
 * An out-of-office or vacation reply, or a read receipt. Some marks say so alone: RFC 3834
 * auto-replied, X-Autoreply, X-Autorespond, Precedence auto_reply, a disposition-notification
 * report. Exchange's X-MS-Exchange-Organization-AutoResponse* headers are only an automatic
 * marker: the family includes AutoResponseSuppress, which Exchange may put on any message. A subject
 * that says so counts only on mail that is also marked automatic (hasAutomaticMarker): a person
 * may type "OOO until Monday" above a real answer, and a missed reply is worse than a false stop.
 * Exchange marks its out-of-office auto-generated, so these are read before other automatic mail.
 */
function isOutOfOffice(headers) {
  const autoSubmitted = headerText(headers.autoSubmitted).toLowerCase();
  if (/^auto-replied\s*(?:;|$)/.test(autoSubmitted)) return true;
  if (['xAutoreply', 'xAutorespond'].some((key) => headerText(headers[key]))) return true;
  if (headerText(headers.precedence).toLowerCase() === 'auto_reply') return true;
  if (reportType(headers.contentType) === 'disposition-notification') return true;
  return OUT_OF_OFFICE_SUBJECT.test(headerText(headers.subject)) && hasAutomaticMarker(headers);
}

/**
 * Marked as sent by a system, not typed: Auto-Submitted other than "no", Outlook's
 * X-Auto-Response-Suppress, Exchange's X-MS-Exchange-Inbox-Rules-Loop, Precedence bulk / junk /
 * list. Only an out-of-office subject reads it (isOutOfOffice); on its own it makes nothing an
 * auto-reply.
 */
function hasAutomaticMarker(headers) {
  const autoSubmitted = headerText(headers.autoSubmitted).toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  if (['xAutoResponseSuppress', 'xMsExchangeInboxRulesLoop', 'xMsExchangeAutoResponse']
    .some((key) => headerText(headers[key]))) return true;
  return ['bulk', 'junk', 'list'].includes(headerText(headers.precedence).toLowerCase());
}

/** Any other automatic mail: generated or notified by a system, or bulk. */
function isAutomatic(headers) {
  const autoSubmitted = headerText(headers.autoSubmitted).toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  return AUTO_PRECEDENCE.has(headerText(headers.precedence).toLowerCase());
}

function comparableLine(line) {
  return String(line).replace(/[\s\u00a0]+/g, ' ').trim().toLowerCase();
}

/**
 * The reply without our Gmail signature, removed only as a whole block: every line of the
 * signature text (whitespace-collapsed, case-insensitive, blank lines ignored) in order, as one
 * run of the reply's lines. A single line is never removed on its own, so a broker who writes a
 * line that happens to equal one signature line ("Reply STOP to opt out") still counts; a
 * signature of fewer than two lines is never removed.
 */
function withoutSignatureBlock(lines, signatureText) {
  const signature = (typeof signatureText === 'string' ? signatureText : '')
    .split(/\r?\n/).map(comparableLine).filter(Boolean);
  if (signature.length < 2) return lines;
  const nonBlank = lines.map((line, index) => ({ line: comparableLine(line), index }))
    .filter(({ line }) => line !== '');
  const removed = new Set();
  for (let start = 0; start + signature.length <= nonBlank.length; start += 1) {
    if (!signature.every((line, offset) => nonBlank[start + offset].line === line)) continue;
    const first = nonBlank[start].index;
    const last = nonBlank[start + signature.length - 1].index;
    for (let index = first; index <= last; index += 1) removed.add(index);
    start += signature.length - 1;
  }
  return lines.filter((_, index) => !removed.has(index));
}

/**
 * The reply's own words: the first 4096 chars, cut at quoted history, quote lines dropped, our
 * old footer removed, and our Gmail signature removed when it appears whole. Our emails end
 * with that signature, so a reply that inlines the original without quote markers is not asking
 * us to stop because the signature happens to say "unsubscribe" or "do not contact".
 */
function ownWords(bodyPrefix, signatureText) {
  if (typeof bodyPrefix !== 'string' || !bodyPrefix) return '';
  let text = bodyPrefix.slice(0, CIM_BODY_PREFIX_CHARS);
  const quote = QUOTE_START.exec(text);
  if (quote) text = text.slice(0, quote.index);
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*>/.test(line));
  return withoutSignatureBlock(lines, signatureText).join('\n').replace(OUR_FOOTER, ' ');
}

/**
 * @param {object} input
 * @param {import('./cimMailProvider.js').CimThreadMessage} input.message
 * @param {string} input.connectedAddress the connected Gmail mailbox
 * @param {Iterable<string>} [input.knownMessageIds] RFC Message-IDs of our transmissions
 * @param {Iterable<string>} [input.knownProviderMessageIds] Gmail ids of our accepted sends
 * @param {string} [input.signatureText] the plain text of our stored Gmail signature
 * @param {boolean} [input.fromBroker] From is the address of a broker the app emails
 * @returns {'ours'|'owner'|'bounce'|'auto-reply'|'stop'|'reply'}
 */
export function classifyPursueCimReply({ message, connectedAddress, knownMessageIds = [],
  knownProviderMessageIds = [], signatureText = '', fromBroker = false } = {}) {
  const headers = message?.headers && typeof message.headers === 'object' ? message.headers : {};
  const known = new Set(Array.from(knownMessageIds, normalizeRfcMessageId).filter(Boolean));
  const messageId = normalizeRfcMessageId(headers.messageId);
  if (messageId && known.has(messageId)) return 'ours';
  if (typeof message?.id === 'string' && new Set(knownProviderMessageIds).has(message.id)) return 'ours';

  const from = replyFromAddress(headers.from);
  const connected = headerText(connectedAddress).toLowerCase();
  if (from && connected && from === connected) return 'owner';
  if (isBounce(from, headers.contentType)) return 'bounce';
  if (isOutOfOffice(headers)) return 'auto-reply';
  if (isAutomatic(headers)) return fromBroker ? 'reply' : 'auto-reply';
  if (STOP_WORDS.test(ownWords(message?.bodyPrefix, signatureText))) return 'stop';
  return 'reply';
}
