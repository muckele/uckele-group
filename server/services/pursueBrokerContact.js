// The owner's two per-broker rules, across every listing the broker has with us:
//   - no more than one automated email to one broker address per local calendar day, initial
//     emails and follow-ups together;
//   - once a broker has emailed the owner, nothing automated is sent to that address again.
// Both are read from durable records at the moment they matter (storage.listPursueBrokerContacts),
// so a restart, a replay or an email sent from another listing never gets past them.
import { normalizeBrokerAddress } from '../storage/gmailSendStorageContract.js';

// The sender's skip code for an email that waits for another day.
export const BROKER_DAILY_LIMIT = 'recipient_daily_limit';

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
 * Why nothing automated may go to `address` right now, or null. Throws when the records cannot
 * be read, so the caller never sends on a guess.
 */
export async function readBrokerSendHold({ storage, address, at, timezone } = {}) {
  const recipientAddress = normalizeBrokerAddress(address);
  if (!recipientAddress || !timezone || typeof storage?.listPursueBrokerContacts !== 'function') {
    const error = new Error('broker_contact_unavailable');
    error.code = 'broker_contact_unavailable';
    throw error;
  }
  const [contact] = await storage.listPursueBrokerContacts({ recipientAddress });
  return emailedOnDateOf(contact, at, timezone) ? BROKER_DAILY_LIMIT : null;
}
