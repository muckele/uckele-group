// Why every run skips a running campaign, for its card and the Pursued deals tracker. It asks the
// functions the final gate and the preparers decide with, and reads what the gate last refused.
// A code nobody wrote copy for still shows as `other`, so a new refusal can't be silent. Display
// only: the gate decides every send.
import { brokerAuthorityBlockedReason } from '../storage/pursueCimSqliteTransitions.js';
import { readCimCurrentAuthority } from './cimCampaignSafety.js';
import { isContactRuleCampaign, CONTACT_POLICY_VERSION } from './pursueCimContactPolicy.js';
import { materialAuthorityEvidence, readCimMemberAuthority, recipientAuthorityEvidence } from './pursueCimFinalGate.js';
import { pursueCampaignAuthority } from './pursueCimFollowUpHooks.js';
import { cimCampaignAuthorityBlock } from './pursueCimFollowUpPreparation.js';

const REASON_BY_CODE = new Map(Object.entries({
  'source-authority-unavailable': 'unreadable',
  reply_received: 'contact-logged',
  opportunity_passed: 'passed',
  materials_received: 'materials-in',
  advanced_diligence: 'materials-in',
  recipient_suppressed: 'address-suppressed',
  unsafe_delivery: 'address-suppressed',
  'campaign-source-authority-changed': 'listing-changed',
  'campaign-material-authority-changed': 'listing-changed',
  'campaign-discovery-authority-changed': 'listing-changed',
  timezone_changed: 'timezone-changed',
  opportunity_not_actionable: 'marked-for-removal',
  recipient_changed: 'broker-changed',
  recipient_authority_unavailable: 'broker-changed',
  existing_request: 'older-request',
  existing_request_claim: 'older-request',
  'identity-exception-open': 'identity-unclear',
  canonical_identity_ambiguous: 'identity-unclear',
  contact_rule_off: 'contact-rule-off',
}));
// Reasons nothing on the card clears, the one that says most first; only that one is shown.
const FOR_GOOD = ['unreadable', 'contact-logged', 'passed', 'materials-in', 'address-suppressed',
  'listing-changed', 'timezone-changed', 'marked-for-removal', 'broker-changed', 'older-request',
  'identity-unclear', 'other'];
// Reasons the owner can clear. All of them must be cleared, so all are shown.
const CLEARABLE = ['contact-rule-off', 'review-out-of-date', 'priority-not-high'];
const KNOWN = new Set([...FOR_GOOD, ...CLEARABLE]);

// Not holds: they pass on their own, or Operations already says what to do.
const PASSING = new Set(['source-health-unavailable', 'source-projection-deferred',
  'capability_inactive', 'campaign_expired', 'provider_pending']);

// Recorded refusals that say nothing more: they pass on their own, or readCampaignHold reads
// their cause live, so doing what the card says clears it at once.
const SETTLED_REFUSALS = new Set([...PASSING, 'already_provider_pending', 'capacity_reservation_invalid',
  'central_pause', 'expired', 'live_authorization_invalid', 'outside_send_window',
  'provider_readiness_unavailable', 'stale_authority',
  'contact_rule_off', 'freshness_changed', 'identity_authority_changed',
  'materials_received', 'owner_intent_changed', 'recipient_authority_changed', 'recipient_suppressed',
  'reply_received', 'source_authority_unavailable', 'terminal_authority_changed', 'timezone_changed']);

/** The hold reasons to show for these refusal codes; [] when none of them holds the campaign. */
export function holdReasons(codes) {
  const reasons = new Set(codes.filter((code) => !PASSING.has(code))
    .map((code) => (KNOWN.has(code) ? code : REASON_BY_CODE.get(code) ?? 'other')));
  const forGood = FOR_GOOD.find((reason) => reasons.has(reason));
  return forGood ? [forGood] : CLEARABLE.filter((reason) => reasons.has(reason));
}

/** Why the broker-materials authority refuses the listing. An old review and a lowered priority are two clicks. */
function materialsCodes({ preparationBlockers = [], score }) {
  return preparationBlockers.flatMap(({ code }) => {
    if (code !== 'pursue_not_current' && code !== 'not_pursued') return [code];
    return [
      ...(code === 'pursue_not_current' || !score.reviewed_at ? ['review-out-of-date'] : []),
      ...(score.operator_priority !== 'high' ? ['priority-not-high'] : []),
    ];
  });
}

/**
 * Why no run will send the campaign's next email (`touch`), as `holdReasons`. Anything that can't
 * be read makes it `unreadable`.
 */
export async function readCampaignHold({ storage, campaign, conversation, decision, enrollment,
  timezone, touch, transmission, now }) {
  const opportunityId = campaign.opportunity_id;
  try {
    const [{ brokerAuthority: broker, currentAuthority }, durable, controls, refusal] = await Promise.all([
      readCimMemberAuthority({ storage, opportunityId, now,
        // Source health passes on its own (PASSING), so it isn't read.
        readCurrentAuthority: (input) => readCimCurrentAuthority({ ...input, readSourceHealth: async () => null }) }),
      storage.readCimFollowUpAuthority({ touchId: touch.id, now }),
      storage.getPursueSendControls(),
      transmission?.state === 'prepared'
        ? storage.readLatestCimGateRefusal({ transmissionId: transmission.id }) : null,
    ]);
    if (broker.authorityStatus === 503 || broker.materialsAuthorityAvailable === false) return ['unreadable'];
    const codes = [...currentAuthority.blockers, ...materialsCodes(broker)];
    // Without its score or canonical row the authority stops there, and says nothing about the rest.
    if (broker.opportunity && broker.score) {
      const block = broker.preparationBlockers.length ? null
        : brokerAuthorityBlockedReason(materialAuthorityEvidence(broker));
      const campaignBlock = !durable ? 'authority_unavailable'
        : cimCampaignAuthorityBlock(pursueCampaignAuthority({ durable, broker }), {
          touch_id: touch.id, campaign_id: campaign.id, opportunity_id: opportunityId,
          conversation_id: campaign.conversation_id, crm_submission_id: campaign.crm_submission_id,
          recipient_fingerprint: campaign.recipient_fingerprint,
          recipient_address: conversation?.recipient_address }, now);
      codes.push(...[block, campaignBlock].filter(Boolean));
      if (recipientAuthorityEvidence(broker, opportunityId, conversation?.recipient_address)
        .derivedRecipientFingerprint !== campaign.recipient_fingerprint) {
        codes.push('recipient_changed');
      }
      if (broker.submission?.id !== campaign.crm_submission_id
        || Number(durable?.crmOwnership?.revision) !== Number(campaign.crm_ownership_revision)) {
        codes.push('crm_owner_changed');
      }
    }
    const rule = controls?.contactRule;
    if (isContactRuleCampaign(campaign)
      && !(rule?.enabled === true && rule.policyVersion === CONTACT_POLICY_VERSION)) codes.push('contact_rule_off');
    if (decision?.id !== campaign.decision_event_id || enrollment?.id !== campaign.enrollment_id
      || enrollment.decision_event_id !== decision.id || enrollment.state !== 'campaign-created') {
      codes.push('owner_intent_changed');
    }
    if (Number(timezone?.revision) !== Number(campaign.timezone_revision)
      || Number(touch.timezone_revision) !== Number(campaign.timezone_revision)
      || !['verified', 'derived'].includes(timezone?.state)) codes.push('timezone_changed');
    if (refusal && !SETTLED_REFUSALS.has(refusal.reasonCode)) codes.push(refusal.reasonCode);
    return holdReasons(codes);
  } catch {
    return ['unreadable'];
  }
}
