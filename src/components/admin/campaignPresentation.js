// How a listing's Pursue campaign reads to the owner. Any campaign, running or finished,
// means Request SIM has nothing to start, so it is hidden wherever this applies.

function label(value) {
  return String(value || '').replace(/[-_]/g, ' ').replace(/\b\w/g, (character) => character.toUpperCase());
}

/** True when every run skips the running campaign until the owner acts (the report's `hold`). */
export function campaignOnHold(cimRelease) {
  return Boolean(cimRelease?.hold?.length);
}

/**
 * The campaign the listing shows: the release report when it has loaded (it carries the
 * expiry projection and any hold), else the summary the queue row or detail carried.
 */
export function listingCampaign({ cimRelease = null, opportunity = null } = {}) {
  if (cimRelease?.campaign) {
    return { state: cimRelease.status?.code === 'expired' ? 'expired'
      : campaignOnHold(cimRelease) ? 'on-hold' : cimRelease.campaign.state,
      reasonCode: cimRelease.campaign.reasonCode || '' };
  }
  return opportunity?.campaign || null;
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
  return `${arrived}${cimRelease.pause?.paused || campaignOnHold(cimRelease) ? '' : ', so emails continue'}.`;
}

/**
 * The next-action card for a held campaign: what changed and what the owner can do. Only an
 * out-of-date review or a lowered priority can be put right; pressing Pursue again clears nothing.
 */
export function heldCampaignPresentation({ hold }) {
  const card = (title, action) => ({ kind: 'Campaign on hold', title,
    detail: `Nothing is being sent to the broker. ${action}` });
  if (hold.includes('listing-changed')) {
    return card('The listing changed after this campaign started',
      "This campaign can't start again. Press Stop CIM campaign, then write to the broker yourself if you're still interested.");
  }
  if (hold.includes('passed')) return card('You passed on this deal', 'Press Stop CIM campaign to end the campaign.');
  const findDeal = 'To send again, open Operations, find the deal in Opportunity triage';
  if (!hold.includes('priority-not-high')) {
    return card('The deal changed since you last reviewed it', `${findDeal} and press Mark reviewed.`);
  }
  if (!hold.includes('review-out-of-date')) {
    return card("The deal's priority is no longer high", `${findDeal} and set its priority to high.`);
  }
  return card('The deal changed, and its priority is no longer high',
    `${findDeal}, press Mark reviewed and set its priority to high.`);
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
