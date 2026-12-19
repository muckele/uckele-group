const runningStates = new Set(['queued', 'waiting-on-eligibility', 'initial-pending', 'active-follow-up']);

/**
 * A running campaign sends nothing while the listing reads differently from what the owner
 * approved. Request SIM approves it as it reads now, so it is offered again here.
 */
export function campaignAwaitsApproval(campaign, changedSinceReview) {
  return Boolean(campaign && changedSinceReview && runningStates.has(campaign.state));
}
