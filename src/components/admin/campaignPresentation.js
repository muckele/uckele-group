// How a listing's Pursue campaign reads to the owner. Any campaign, running or finished, means
// Request SIM has nothing to start, so it is hidden wherever this applies, except where pressing it
// again is what lets a held campaign go on.
import { requestSimClears } from '../../../shared/campaignHold.js';

function label(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

/**
 * True when every run skips the running campaign, or when that couldn't be read: the `hold` the
 * server puts on the release report and on a row's campaign summary alike.
 */
export function campaignOnHold(held) {
  return Boolean(held?.hold?.length);
}

/** What a campaign on hold shows instead of its state; '' for any other campaign. */
export function campaignHoldLabel(held) {
  if (!campaignOnHold(held)) return '';
  return held.hold.includes('unreadable') ? 'Not Checked' : 'On Hold';
}

/**
 * The campaign the listing shows, with any `hold`: the release report when it has loaded (it
 * carries the expiry projection), else the summary the queue row or detail carried.
 */
export function listingCampaign({ cimRelease = null, opportunity = null } = {}) {
  const reported = cimRelease?.campaign;
  const campaign = reported
    ? { state: cimRelease.status?.code === 'expired' ? 'expired' : reported.state,
      reasonCode: reported.reasonCode || '', hold: cimRelease.hold ?? [] }
    : opportunity?.campaign;
  if (!campaign) return null;
  return campaignOnHold(campaign) && campaign.state !== 'expired'
    ? { ...campaign, state: campaignHoldLabel(campaign).toLowerCase().replace(' ', '-') } : campaign;
}

/** True when the listing offers Request SIM: it has no campaign, or one that only waits for it. */
export function offersRequestSim(campaign) {
  return !campaign || requestSimClears(campaign.hold);
}

export function campaignWorkflowLabel(campaign) {
  return `Campaign ${label(campaign.state)}`;
}

const runningStates = new Set(['initial-pending', 'active-follow-up']);

/** True while the campaign's next email is still ahead: not ended, expired or held for the owner. */
function campaignRunning(cimRelease) {
  return runningStates.has(cimRelease?.campaign?.state) && cimRelease.status?.code !== 'expired';
}

/** For a running campaign that got automatic replies: how many, and that they stop nothing. */
export function automaticRepliesNote(cimRelease) {
  const count = Number(cimRelease?.automaticReplies) || 0;
  if (count < 1 || !campaignRunning(cimRelease) || cimRelease.recipientAuthority?.searchable === false) return '';
  const arrived = count === 1 ? "1 automatic reply arrived, like an out-of-office. It doesn't stop this campaign"
    : `${count} automatic replies arrived, like an out-of-office. They don't stop this campaign`;
  return `${arrived}${cimRelease.pause?.paused || cimRelease.lateSince || campaignOnHold(cimRelease) ? '' : ', so emails continue'}.`;
}

const CANNOT_RESTART = "This campaign can't start again. Press Stop CIM campaign, then write to the broker yourself if you're still interested.";
// Title and advice for each hold nothing on the card clears (FOR_GOOD in pursueCimHold.js). None
// of them may say that emails go out again.
const HELD_FOR_GOOD = {
  'contact-logged': ['A call or message is logged for this deal',
    "The app doesn't email a broker about a deal once someone has been in touch about it. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
  passed: ['You passed on this deal', 'Press Stop CIM campaign to end the campaign.'],
  'materials-in': ['This deal already has materials, or is past asking for them',
    'Press Stop CIM campaign to end the campaign.'],
  'address-suppressed': ["The broker's address can't be emailed",
    'An email to it bounced, or they asked not to be emailed. Press Stop CIM campaign, then reach the broker another way.'],
  'listing-changed': ['The listing changed after this campaign started', CANNOT_RESTART],
  'timezone-changed': ["The deal's time zone changed after this campaign started", CANNOT_RESTART],
  'marked-for-removal': ['The deal scores too low, or is marked for removal',
    "The app doesn't email about these deals, and Mark reviewed doesn't change that. Press Stop CIM campaign, then write to the broker yourself if you're still interested."],
  'broker-changed': ["The broker's contact details changed after this campaign started",
    "The app won't email the old contact or the new one for this campaign. Press Stop CIM campaign, then write to the broker yourself."],
  'older-request': ['This deal already has an older CIM request',
    "The app doesn't ask twice for the same deal. Press Stop CIM campaign, then follow up on that request yourself."],
  'identity-unclear': ["The app can't tell which deal this listing belongs to",
    'It may be the same business as another deal. Press Stop CIM campaign, then write to the broker yourself.'],
};
export const UNSEARCHABLE_BROKER = Object.freeze({ kind: 'Next action', title: "The app can't check this broker's mail",
  detail: "Their address can't be searched in your inbox, so the app couldn't tell when they answer and won't email them. Write to them yourself." });
const HELD_FOR_ANOTHER_REASON = ["The app can't send this right now",
  "A check it makes before every email doesn't pass. It tries again in every run, but this may not clear. Press Stop CIM campaign to end the campaign, or write to the broker yourself."];
// Holds the owner can clear, and the title for each combination of them.
const CLEARABLE_HOLDS = ['contact-rule-off', 'review-out-of-date', 'priority-not-high'];
const CLEARABLE_TITLES = {
  'contact-rule-off': 'The contact rule is off',
  'review-out-of-date': 'The deal changed since you last reviewed it',
  'priority-not-high': "The deal's priority is no longer high",
  'contact-rule-off review-out-of-date': 'The contact rule is off, and the deal changed since you last reviewed it',
  'contact-rule-off priority-not-high': "The contact rule is off, and the deal's priority is no longer high",
  'review-out-of-date priority-not-high': 'The deal changed, and its priority is no longer high',
  'contact-rule-off review-out-of-date priority-not-high':
    'The contact rule is off, the deal changed, and its priority is no longer high',
};

/**
 * The next-action card for a held campaign: why nothing goes out and what the owner can do. It
 * says how to send again only when doing that is enough: every reason is one the owner can clear.
 */
export function heldCampaignPresentation({ hold }) {
  if (hold.includes('unreadable')) {
    return { kind: 'Campaign not checked', title: "This campaign can't be checked right now",
      detail: "The app couldn't read whether its next email can go out. Open this deal again in a few minutes. Nothing is sent without that check." };
  }
  if (hold.includes('address-unsearchable')) return UNSEARCHABLE_BROKER;
  const card = (title, action) => ({ kind: 'Campaign on hold', title,
    detail: `Nothing is being sent to the broker. ${action}` });
  const forGood = hold.find((reason) => !CLEARABLE_HOLDS.includes(reason));
  if (forGood) return card(...(HELD_FOR_GOOD[forGood] ?? HELD_FOR_ANOTHER_REASON));
  if (requestSimClears(hold)) {
    return card(CLEARABLE_TITLES['review-out-of-date'], 'To send again, check the deal and press Request SIM again.');
  }
  const [ruleOff, review, priority] = CLEARABLE_HOLDS.map((reason) => hold.includes(reason));
  const steps = [
    'open Operations',
    ...(ruleOff ? ['turn on the contact rule under Email sending'] : []),
    ...(review || priority ? ['find the deal in Opportunity triage'] : []),
    ...(review ? ['press Mark reviewed'] : []),
    ...(priority ? ['set its priority to high'] : []),
  ];
  return card(CLEARABLE_TITLES[CLEARABLE_HOLDS.filter((reason) => hold.includes(reason)).join(' ')],
    `To send again, ${steps.slice(0, -1).join(', ')} and ${steps.at(-1)}.`);
}

/** The answer to a Request SIM click (the server's notice), in the card's words when the campaign stays held. */
export function requestSimAnswer(notice) {
  if (!notice?.hold) return notice?.message ?? '';
  const { title } = heldCampaignPresentation(notice);
  const approved = notice.approved ? 'You approved this deal as it reads now' : '';
  if (notice.hold.includes('unreadable')) {
    return `${approved && `${approved}. `}${title}. Nothing is sent without that check.`;
  }
  return `${approved ? `${approved}, but its` : 'Its'} emails stay on hold. ${title}. The deal's card says what you can do.`;
}

const ownerStopReasons = new Set(['campaign_stopped', 'watch-selected', 'pass-selected']);
const notYetSentTouchStates = new Set(['scheduled', 'claimed', 'cancelled-before-provider']);

/** The next-action card for a stopped campaign: why it stopped and what the owner can do. */
export function stoppedCampaignPresentation(cimRelease) {
  const reason = cimRelease?.campaign?.reasonCode || cimRelease?.status?.reason || '';
  const touchState = cimRelease?.initialTouch?.state || '';
  if (ownerStopReasons.has(reason)) {
    if (!touchState || notYetSentTouchStates.has(touchState)) {
      return { kind: 'Campaign stopped', title: 'Stopped before any email went out',
        detail: 'The broker was never emailed about this listing. Request SIM does not restart a stopped campaign.' };
    }
    if (touchState === 'accepted') {
      return { kind: 'Campaign stopped', title: 'Stopped after the first email',
        detail: 'The broker already has the first email, and follow-ups will not resume. Continue in Gmail if you want to follow up.' };
    }
    return { kind: 'Campaign stopped', title: 'Stopped before the first email was confirmed',
      detail: 'Check Gmail Sent before contacting the broker again; the first email may have gone out.' };
  }
  if (reason === 'owner_replied') {
    return { kind: 'Campaign stopped', title: 'You replied in the Gmail thread',
      detail: 'The campaign stopped because you took over the conversation. Continue in Gmail.' };
  }
  if (reason === 'broker_replied_elsewhere') {
    return { kind: 'Campaign stopped', title: 'This broker emailed you, so emails stopped',
      detail: 'Once a broker writes to you, the app stops emailing them about every listing. Answer them yourself, in Gmail or from the CRM record.' };
  }
  if (reason === 'recipient_suppressed') {
    return { kind: 'Campaign stopped', title: 'The broker address is suppressed',
      detail: 'No more email goes to this address from here.' };
  }
  if (reason === 'advanced_beyond_broker_outreach') {
    return { kind: 'Campaign stopped', title: 'The deal moved past broker outreach',
      detail: 'The campaign stopped because the deal is already in later diligence. Continue from the linked CRM record.' };
  }
  if (reason === 'materials_received') {
    return { kind: 'Campaign stopped', title: 'Materials arrived before the first email',
      detail: 'The campaign stopped because materials are already on file. Review them in the linked CRM record.' };
  }
  if (reason === 'unsafe_delivery') {
    return { kind: 'Campaign stopped', title: 'Delivery to this address was unsafe',
      detail: 'A bounce or delivery problem stopped the campaign. Check the CRM record before contacting the broker another way.' };
  }
  if (reason === 'crm_archived' || reason === 'crm_superseded') {
    return { kind: 'Campaign stopped', title: 'The CRM record was archived or replaced',
      detail: 'The campaign stopped with it. No more email goes out about this listing from here.' };
  }
  return { kind: 'Campaign stopped', title: 'The campaign was stopped',
    detail: `Reason: ${label(reason) || 'not recorded'}. No more email goes out about this listing from here.` };
}
