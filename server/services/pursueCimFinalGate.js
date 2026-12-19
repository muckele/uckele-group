import { randomBytes } from 'node:crypto';

import {
  CONTROLLED_CIM_LIMITED_SMOKE_PROFILE,
  CONTROLLED_CIM_MAILBOX_PROFILE,
  cimProviderUsesGmail,
  getConfig,
  validateCimProviderProfileBinding,
} from '../config.js';
import { sha256, stableCanonicalJson } from '../utils/security.js';
import { evaluateAcquisitionMaterialsState } from './acquisitionMaterials.js';
import { readCimCurrentAuthority as readCurrentCimAuthority } from './cimCampaignSafety.js';
import { loadBrokerMaterialsAuthority } from './dealHunterBrokerMaterials.js';
import { getEmailReadiness } from './emailReadiness.js';
import { CIM_CAMPAIGN_POLICY_VERSION } from './cimCampaignPolicy.js';
import { isContactRuleCampaign } from './pursueCimContactPolicy.js';
import { pursueCimWordingTagValue } from './pursueCimTemplates.js';
import {
  PURSUE_CIM_READINESS_REASONS,
  readPursueCimProviderReadiness,
} from './pursueCimReadiness.js';
import {
  P10B_CONTROLLED_MAILBOX_HTML,
  P10B_CONTROLLED_MAILBOX_SUBJECT,
  P10B_CONTROLLED_MAILBOX_TEMPLATE_VERSION,
  P10B_CONTROLLED_MAILBOX_TEXT,
  P10B_LIMITED_SMOKE_HTML,
  P10B_LIMITED_SMOKE_SUBJECT,
  P10B_LIMITED_SMOKE_TEMPLATE_VERSION,
  P10B_LIMITED_SMOKE_TEXT,
  isP10bControlledMailboxSyntheticMember,
} from './pursueCimControlledMailboxTemplate.js';

const READINESS_VERSION = 'cim-provider-readiness-v1';
const SOURCE_AUTHORITY_VERSION = 'cim-source-health-authority-v1';
const INITIAL_PAYLOAD_VERSION = 'deal-hunter-cim-manual-stage1-v1';
export const PURSUE_INITIAL_PAYLOAD_VERSION = 'deal-hunter-cim-pursue-initial-v2';
export const PURSUE_FOLLOW_UP_PAYLOAD_VERSION = 'deal-hunter-cim-pursue-follow-up-v1';
// Payload versions the final gate accepts for each capability. The manual Stage 1 initial is
// unchanged; the Pursue Gmail templates add one initial and one follow-up version.
const SUPPORTED_PAYLOAD_VERSIONS = Object.freeze({
  'fl04b-initial': Object.freeze([INITIAL_PAYLOAD_VERSION, PURSUE_INITIAL_PAYLOAD_VERSION]),
  'fl04c-followup': Object.freeze([PURSUE_FOLLOW_UP_PAYLOAD_VERSION]),
});
const KNOWN_PAYLOAD_VERSIONS = Object.freeze(Object.values(SUPPORTED_PAYLOAD_VERSIONS).flat());
const INITIAL_BATCHING_POLICY_VERSION = 'batching-off-v1';

function text(value, maximum = 240) {
  const normalized = String(value ?? '').trim();
  return normalized.length > 0 && normalized.length <= maximum ? normalized : '';
}

function instant(value) {
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

function digest(value) {
  return sha256(stableCanonicalJson(value));
}

function sortedUnique(values) {
  return [...new Set(values.filter(Boolean))].sort();
}

function sourceAuthorityEvidence(authority, globalAuthorityRevision) {
  const sourceRows = Array.isArray(authority?.sourceRows) ? authority.sourceRows : [];
  const sourceStates = Array.isArray(authority?.sourceStates) ? authority.sourceStates : [];
  const identityExceptions = Array.isArray(authority?.identityExceptions)
    ? authority.identityExceptions : [];
  const blockers = sortedUnique(Array.isArray(authority?.blockers) ? authority.blockers.map(String) : []);
  const canonical = {
    version: SOURCE_AUTHORITY_VERSION,
    opportunityId: text(authority?.opportunityId, 200),
    globalAuthorityRevision: Number(globalAuthorityRevision),
    opportunity: {
      status: text(authority?.opportunity?.status, 80),
      identityVersion: text(authority?.opportunity?.identity_version, 120),
      campaignAuthorityRevision: Number(authority?.opportunity?.campaign_authority_revision),
      discoveryState: text(authority?.opportunity?.discovery_state, 80),
      discoveryRevision: Number(authority?.opportunity?.discovery_revision),
      materialRevision: Number(authority?.opportunity?.material_revision),
    },
    sourceRows: sourceRows.map((row) => ({
      id: text(row.id), sourceId: text(row.source_id ?? row.sourceId, 160),
      sourceRecordId: text(row.source_record_id ?? row.sourceRecordId, 200),
      acceptedAt: instant(row.accepted_at ?? row.acceptedAt),
      evidenceId: text(row.accepted_evidence_id ?? row.acceptedEvidenceId),
    })).sort((left, right) => stableCanonicalJson(left).localeCompare(stableCanonicalJson(right))),
    sourceStates: sourceStates.map((state) => ({
      sourceId: text(state.source_id ?? state.sourceId, 160),
      acceptedGeneration: Number(state.accepted_generation ?? state.acceptedGeneration),
      acceptedDigest: text(state.accepted_digest ?? state.acceptedDigest, 64),
      acceptedAt: instant(state.accepted_at ?? state.acceptedAt),
      projectionState: text(state.projection_state ?? state.projectionState, 80),
    })).sort((left, right) => left.sourceId.localeCompare(right.sourceId)),
    identityExceptionIds: identityExceptions.map((item) => text(item.id)).filter(Boolean).sort(),
    sourceHealth: {
      healthy: authority?.sourceHealth?.healthy === true,
      requiredSources: sortedUnique((authority?.sourceHealth?.requiredSources
        ?? authority?.sourceHealth?.required_sources ?? []).map(String)),
      issueCodes: sortedUnique((authority?.sourceHealth?.issues ?? []).map((issue) =>
        text(typeof issue === 'string' ? issue : issue?.code, 160))),
    },
    blockers,
  };
  const evidence = { ...canonical,
    ready: authority?.blocked === false && blockers.length === 0
      && canonical.opportunity.status === 'active'
      && canonical.sourceRows.length > 0
      && canonical.sourceHealth.healthy
      && canonical.sourceStates.every((state) => state.projectionState === 'accepted')
      && canonical.identityExceptionIds.length === 0 };
  return { ...evidence, authorityDigest: digest(evidence) };
}

// Gmail readiness (spec 2026-11-03 §4.4): the blockers are the readiness reasons, plus the
// evidence version and expiry. Replies arrive by the reply poller, not a signed webhook, and
// ambiguity is reconciled through findSent, so the Resend-only checks do not apply.
function normalizeGmailProviderReadiness(readiness, { providerProfile, now, generatedAt,
  expiresAt }) {
  const reasons = sortedUnique((Array.isArray(readiness.reasons) ? readiness.reasons : [])
    .map((reason) => text(reason, 80)));
  const ordered = PURSUE_CIM_READINESS_REASONS.filter((reason) => reasons.includes(reason));
  const normalized = {
    version: READINESS_VERSION,
    provider: 'gmail',
    providerProfile: text(readiness.providerProfile ?? providerProfile, 120),
    reasons: [...ordered, ...reasons.filter((reason) => !ordered.includes(reason))],
    signatureComplete: readiness.signatureComplete === true,
    wordingDigest: typeof readiness.wordingDigest === 'string' && /^[0-9a-f]{64}$/.test(readiness.wordingDigest)
      ? readiness.wordingDigest : null,
    evidenceRevision: text(readiness.evidenceRevision, 240),
    generatedAt,
    expiresAt,
  };
  const blockers = [...normalized.reasons];
  if (readiness.ready !== true && blockers.length === 0) blockers.push('provider_unavailable');
  if (!normalized.signatureComplete && !blockers.includes('signature_incomplete')) {
    blockers.push('signature_incomplete');
  }
  if (!normalized.evidenceRevision) blockers.push('readiness_evidence_unversioned');
  if (!(Boolean(normalized.expiresAt) && Date.parse(normalized.expiresAt) > Date.parse(now))) {
    blockers.push('readiness_evidence_expired');
  }
  const authority = { ...normalized, blockers, ready: blockers.length === 0 };
  return { ...authority, authorityDigest: digest(authority) };
}

export function normalizeCimProviderReadiness(readiness = {}, {
  providerProfile, now = new Date().toISOString(),
} = {}) {
  const generatedAt = instant(readiness.generatedAt) || instant(now);
  const expiresAt = instant(readiness.expiresAt) || generatedAt;
  if (readiness.provider === 'gmail') {
    return normalizeGmailProviderReadiness(readiness, { providerProfile, now, generatedAt,
      expiresAt });
  }
  const normalized = {
    version: READINESS_VERSION,
    provider: text(readiness.provider, 80),
    providerProfile: text(readiness.providerProfile ?? providerProfile, 120),
    outboundConfigured: readiness.outboundConfigured === true,
    senderConfigured: readiness.senderConfigured === true
      || Boolean(text(readiness.fromAddress, 320)),
    senderAuthenticationAttested: readiness.senderAuthenticationAttested === true,
    webhookConfigured: readiness.webhookConfigured === true,
    requestReplyRoutingVerified: readiness.requestReplyRoutingVerified === true,
    replyTrackingVerified: readiness.replyTrackingVerified === true,
    suppressionOperational: readiness.suppressionOperational === true,
    reconciliationOperational: readiness.reconciliationOperational === true,
    evidenceRevision: text(readiness.evidenceRevision, 240),
    generatedAt,
    expiresAt,
  };
  const blockerPairs = [
    ['provider_unavailable', normalized.provider === 'resend' && normalized.outboundConfigured],
    ['sender_unavailable', normalized.senderConfigured && normalized.senderAuthenticationAttested],
    ['signed_webhook_unavailable', normalized.webhookConfigured],
    ['request_reply_routing_unverified', normalized.requestReplyRoutingVerified
      && normalized.replyTrackingVerified],
    ['suppression_unavailable', normalized.suppressionOperational],
    ['reconciliation_unavailable', normalized.reconciliationOperational],
    ['readiness_evidence_unversioned', Boolean(normalized.evidenceRevision)],
    ['readiness_evidence_expired', Boolean(normalized.expiresAt)
      && Date.parse(normalized.expiresAt) > Date.parse(now)],
  ];
  const blockers = blockerPairs.filter(([, passed]) => !passed).map(([code]) => code);
  const authority = { ...normalized, blockers, ready: blockers.length === 0 };
  return { ...authority, authorityDigest: digest(authority) };
}

async function defaultProviderReadiness({ storage, providerProfile, now, config }) {
  if (cimProviderUsesGmail(config)) {
    return readPursueCimProviderReadiness({ storage, providerProfile, now, config });
  }
  const email = await getEmailReadiness({ storage });
  return normalizeCimProviderReadiness({ ...email,
    providerProfile,
    senderConfigured: Boolean(email.fromAddress || email.outboundConfigured),
    senderAuthenticationAttested: false,
    requestReplyRoutingVerified: false,
    reconciliationOperational: false,
    evidenceRevision: '', generatedAt: now, expiresAt: now,
  }, { providerProfile, now });
}

export function materialAuthorityEvidence(authority) {
  const materials = authority?.materialsState ?? evaluateAcquisitionMaterialsState({});
  const canonical = {
    materialsReceived: materials?.materialsReceived === true,
    advancedBeyondBrokerOutreach: materials?.advancedBeyondBrokerOutreach === true,
    evidenceCodes: sortedUnique((materials?.evidenceCodes ?? []).map(String)),
    preparationBlockerCodes: sortedUnique((authority?.preparationBlockers ?? [])
      .map((item) => text(item?.code, 160))),
    suppressionPresent: Boolean(authority?.suppression),
    terminalReason: text(authority?.terminalReason, 160),
    priorRequestPresent: Boolean(authority?.existingRequest || authority?.opportunityClaim),
    pursued: authority?.pursued === true,
    disposition: text(authority?.currentDispositionState, 80),
  };
  return { ...canonical, authorityDigest: digest(canonical) };
}

export function recipientAuthorityEvidence(authority, opportunityId, recipientAddress) {
  const recipient = (authority?.recipientOptions ?? []).find((candidate) =>
    String(candidate?.email ?? '').toLowerCase() === String(recipientAddress ?? '').toLowerCase());
  const canonical = {
    opportunityId,
    addressDigest: sha256(String(recipient?.email ?? '').toLowerCase()),
    provenanceFingerprint: text(recipient?.provenanceFingerprint, 64),
    permissionProvenanceFingerprint: text(recipient?.permissionProvenanceFingerprint, 64),
    contactAuthorityRevision: text(recipient?.contactAuthorityRevision, 64),
  };
  const derivedRecipientFingerprint = canonical.provenanceFingerprint
    && canonical.contactAuthorityRevision && recipient?.email
    ? sha256(stableCanonicalJson({ opportunityId,
      emailHash: sha256(recipient.email),
      provenanceFingerprint: canonical.provenanceFingerprint,
      contactAuthorityRevision: canonical.contactAuthorityRevision })) : '';
  const evidence = { ...canonical, derivedRecipientFingerprint,
    present: Boolean(recipient?.email) };
  return { ...evidence, authorityDigest: digest(evidence) };
}

function durableSnapshot(context) {
  const transmission = context.transmission ?? {};
  const conversation = context.conversation ?? {};
  const communication = context.communication ?? {};
  const outbox = context.outbox ?? {};
  return {
    transmission: {
      id: transmission.id, state: transmission.state, releaseState: transmission.release_state,
      rowVersion: Number(transmission.row_version), invocationAuthorityCount:
        Number(transmission.invocation_authority_count), payloadDigest: transmission.payload_digest,
      memberDigest: transmission.member_digest,
      preparationGeneration: Number(transmission.preparation_generation),
      payloadVersion: transmission.payload_version, conversationId: transmission.conversation_id,
      communicationId: transmission.communication_id, outboxId: transmission.outbox_id,
      providerSeamEntered: Boolean(transmission.provider_seam_entered_at),
    },
    conversation: {
      id: conversation.id, state: conversation.state,
      terminalRevision: Number(conversation.terminal_revision), rowVersion: Number(conversation.row_version),
      recipientAuthorityId: conversation.recipient_authority_id,
      recipientFingerprint: conversation.recipient_fingerprint,
      recipientAddressDigest: sha256(String(conversation.recipient_address ?? '').toLowerCase()),
      senderPolicyVersion: conversation.sender_policy_version,
      replyPolicyVersion: conversation.reply_policy_version,
      batchingPolicyVersion: conversation.batching_policy_version,
    },
    authorization: context.authorization,
    activation: context.activation,
    safety: context.safety,
    globalAuthorityRevision: Number(context.globalAuthorityRevision),
    communication: {
      id: communication.id, outboxId: communication.outbox_id,
      deliveryState: communication.delivery_state, direction: communication.direction,
      channel: communication.channel, source: communication.source, kind: communication.kind,
      threadId: text(communication.thread_key, 500),
      fromAddressDigest: sha256(communication.from_address ?? ''),
      toAddressDigests: (communication.to_addresses ?? []).map((value) => sha256(String(value).toLowerCase())),
      ccAddressDigests: (communication.cc_addresses ?? []).map((value) => sha256(String(value).toLowerCase())),
      bccAddressDigests: (communication.bcc_addresses ?? []).map((value) => sha256(String(value).toLowerCase())),
      replyToAddressDigest: sha256(communication.reply_to_address ?? ''),
      subjectDigest: sha256(communication.subject ?? ''),
      bodyTextDigest: communication.body_text_digest,
      bodyHtmlDigest: communication.body_html_digest,
      tags: communication.tags ?? [],
    },
    outbox,
  };
}

function failure(reason, reconciliationOnly = false) {
  return { authorized: false, blockedReason: reason, transmission: null,
    boundaryNonceDigest: null, reconciliationOnly };
}

/**
 * What the gate reads live about one listing in a transmission. The on-hold card
 * (pursueCimHold.js) reads it here too, so it can't miss something the gate looks at.
 */
export async function readCimMemberAuthority({ storage, opportunityId, now,
  loadMemberAuthority = loadBrokerMaterialsAuthority,
  readCurrentAuthority = readCurrentCimAuthority }) {
  try {
    const [brokerAuthority, currentAuthority] = await Promise.all([
      loadMemberAuthority({ opportunityId, storage, now: new Date(now) }),
      readCurrentAuthority({ storage, opportunityId }),
    ]);
    return { brokerAuthority, currentAuthority };
  } catch {
    return { brokerAuthority: {}, currentAuthority: { opportunityId, blocked: true,
      blockers: ['source-authority-unavailable'], sourceRows: [], sourceStates: [],
      identityExceptions: [], sourceHealth: { healthy: false, issues: ['unavailable'] } } };
  }
}

export async function authorizePreparedCimTransmission({
  storage, transmissionId, authorizationId, writerPath, providerProfile, actor,
  now = new Date().toISOString(),
  loadMemberAuthority = loadBrokerMaterialsAuthority,
  readCurrentAuthority = readCurrentCimAuthority,
  readProviderReadiness = defaultProviderReadiness,
  configOverride,
} = {}) {
  if (!storage?.readCimFinalGateContext || !storage?.authorizeCimProviderPending) {
    throw new Error('CIM final-gate storage authority is unavailable');
  }
  const gateInstant = instant(now);
  if (!gateInstant) throw new Error('Invalid CIM final-gate instant');
  const context = await storage.readCimFinalGateContext({ transmissionId, authorizationId,
    writerPath, providerProfile, now: gateInstant });
  if (!context?.transmission || !Array.isArray(context.members) || context.members.length < 1) {
    return failure('lifecycle_conflict');
  }
  const config = configOverride || getConfig();
  if (context.authorization?.provider_profile !== providerProfile
    || context.activation?.provider_profile !== providerProfile) {
    return failure('profile_mismatch');
  }
  const profileBinding = validateCimProviderProfileBinding(config, {
    providerProfile,
    fromAddress: context.communication?.from_address,
    toAddresses: context.communication?.to_addresses,
    ccAddresses: context.communication?.cc_addresses,
    bccAddresses: context.communication?.bcc_addresses,
    replyToAddress: context.communication?.reply_to_address,
  });
  if (!profileBinding.ok) return failure(profileBinding.blockers[0] || 'profile_mismatch');
  const controlledMailboxProfile = [CONTROLLED_CIM_MAILBOX_PROFILE,
    CONTROLLED_CIM_LIMITED_SMOKE_PROFILE].includes(providerProfile);
  const controlledTemplate = providerProfile === CONTROLLED_CIM_LIMITED_SMOKE_PROFILE
    ? { version: P10B_LIMITED_SMOKE_TEMPLATE_VERSION, subject: P10B_LIMITED_SMOKE_SUBJECT,
      text: P10B_LIMITED_SMOKE_TEXT, html: P10B_LIMITED_SMOKE_HTML, replyTo: '' }
    : { version: P10B_CONTROLLED_MAILBOX_TEMPLATE_VERSION,
      subject: P10B_CONTROLLED_MAILBOX_SUBJECT, text: P10B_CONTROLLED_MAILBOX_TEXT,
      html: P10B_CONTROLLED_MAILBOX_HTML, replyTo: null };
  // The controlled mailbox pins the P10B synthetic template, except when it sends through
  // Gmail: then the owner's controlled test uses the Pursue templates (spec §10 step 5).
  const pinnedControlledTemplate = controlledMailboxProfile && !cimProviderUsesGmail(config);
  const supportedInitialPayload = pinnedControlledTemplate
    ? context.transmission.payload_version === controlledTemplate.version
      && context.communication?.subject === controlledTemplate.subject
      && context.communication?.body_text_digest === sha256(controlledTemplate.text)
      && context.communication?.body_html_digest === sha256(controlledTemplate.html)
      && (controlledTemplate.replyTo === null
        || (context.communication?.reply_to_address || '') === controlledTemplate.replyTo)
      && context.members.every(isP10bControlledMailboxSyntheticMember)
    : KNOWN_PAYLOAD_VERSIONS.includes(context.transmission.payload_version);
  // A known payload version under the other capability is a wiring mismatch, not an unknown
  // campaign policy: refuse it without touching the campaign.
  if (!pinnedControlledTemplate && supportedInitialPayload
    && !(SUPPORTED_PAYLOAD_VERSIONS[context.authorization?.capability] ?? [])
      .includes(context.transmission.payload_version)) {
    return failure('capability_inactive');
  }
  const followUpAuthorization = context.authorization?.capability === 'fl04c-followup';
  const unknownTransmissionPolicy = !supportedInitialPayload
    || context.conversation?.sender_policy_version !== CIM_CAMPAIGN_POLICY_VERSION
    || context.conversation?.reply_policy_version !== CIM_CAMPAIGN_POLICY_VERSION
    || context.conversation?.batching_policy_version !== INITIAL_BATCHING_POLICY_VERSION;
  // A rule-based campaign's authority is the contact rule (Ruling H), not an activation.
  // A follow-up authorization's activation is fl04c-followup, whose prerequisite is the
  // fl04b-initial activation rather than the enrollment activation the campaign names, so
  // storage checks a follow-up's activation basis against the chain without a terminal event.
  const unknownPermission = (campaign) => !isContactRuleCampaign(campaign)
    && (followUpAuthorization ? !text(campaign?.permission_version, 120)
      : campaign?.permission_version !== context.activation?.prerequisite_activation_id);
  const unknownPolicyCampaigns = [...new Map(context.members
    .filter((member) => unknownTransmissionPolicy
      || member?.campaign?.policy_version !== CIM_CAMPAIGN_POLICY_VERSION
      || member?.campaign?.template_version !== CIM_CAMPAIGN_POLICY_VERSION
      || unknownPermission(member?.campaign))
    .map((member) => [member.campaign?.id, member.campaign])).values()]
    .filter((campaign) => campaign?.id);
  if (unknownPolicyCampaigns.length > 0) {
    if (typeof storage.appendCimTerminalEvent !== 'function') {
      return failure('unknown_policy_version');
    }
    for (let campaign of unknownPolicyCampaigns) {
      const evidence = {
        campaignId: campaign.id,
        policyVersion: String(campaign.policy_version ?? ''),
        templateVersion: String(campaign.template_version ?? ''),
        payloadVersion: String(context.transmission.payload_version ?? ''),
        senderPolicyVersion: String(context.conversation?.sender_policy_version ?? ''),
        replyPolicyVersion: String(context.conversation?.reply_policy_version ?? ''),
        batchingPolicyVersion: String(context.conversation?.batching_policy_version ?? ''),
        permissionVersion: String(campaign.permission_version ?? ''),
        permissionActivationId: String(context.activation?.prerequisite_activation_id ?? ''),
        transmissionId: context.transmission.id,
      };
      let projected = false;
      for (let attempt = 0; attempt < 2 && !projected; attempt += 1) {
        try {
          const terminal = await storage.appendCimTerminalEvent({
            eventId: digest({ type: 'unknown-cim-policy', ...evidence }),
            scope: 'campaign', scopeId: campaign.id,
            expectedRevision: Number(campaign.terminal_revision),
            expectedRowVersion: Number(campaign.row_version),
            nextState: 'action-required', reasonCode: 'unknown_policy_version',
            evidenceType: 'unknown-policy-version',
            evidenceId: digest(evidence), metadataDigest: digest(evidence),
            actor, source: 'pursue-cim-final-gate', observedAt: gateInstant, now: gateInstant,
          });
          projected = terminal?.applied === true || terminal?.replay === true;
        } catch {
          projected = false;
        }
        if (!projected) {
          const refreshed = await storage.readCimFinalGateContext({ transmissionId,
            authorizationId, writerPath, providerProfile, now: gateInstant });
          const current = refreshed?.members?.find((member) =>
            member?.campaign?.id === campaign.id)?.campaign;
          if (current?.state === 'action-required'
            && current?.reason_code === 'unknown_policy_version') projected = true;
          else if (current) campaign = current;
        }
      }
      if (!projected) return failure('unknown_policy_version');
    }
    return failure('unknown_policy_version');
  }
  const readinessInput = await readProviderReadiness({ storage, providerProfile, now: gateInstant,
    context, config });
  const readiness = readinessInput?.authorityDigest && typeof readinessInput.ready === 'boolean'
    ? readinessInput
    : normalizeCimProviderReadiness(readinessInput, { providerProfile, now: gateInstant });
  // A Pursue Gmail email carries the wording digest it was rendered under (the cim_wording tag).
  // It is sent only under that same, currently approved wording; otherwise the sender releases
  // it to be prepared again with the current Gmail signature.
  const pursueGmailPayload = cimProviderUsesGmail(config)
    && [PURSUE_INITIAL_PAYLOAD_VERSION, PURSUE_FOLLOW_UP_PAYLOAD_VERSION]
      .includes(context.transmission.payload_version);
  if (pursueGmailPayload && readiness.provider === 'gmail' && readiness.ready === true) {
    const renderedUnder = pursueCimWordingTagValue(context.communication?.tags);
    if (!renderedUnder || renderedUnder !== readiness.wordingDigest) return failure('wording_changed');
  }
  const members = [];
  for (const member of context.members) {
    const opportunityId = member.opportunity?.opportunity_id ?? member.membership?.opportunity_id;
    const { brokerAuthority, currentAuthority } = await readCimMemberAuthority({ storage,
      opportunityId, now: gateInstant, loadMemberAuthority, readCurrentAuthority });
    if (controlledMailboxProfile) {
      const contextRevision = Number(member.opportunity?.campaign_authority_revision);
      const currentRevision = Number(currentAuthority?.opportunity?.campaign_authority_revision);
      if (currentAuthority?.opportunityId !== opportunityId
        || currentAuthority?.opportunity?.opportunity_id !== opportunityId
        || !Number.isSafeInteger(contextRevision) || contextRevision < 1
        || currentRevision !== contextRevision) {
        return failure('source_authority_unavailable');
      }
    }
    members.push({
      membership: member.membership,
      touch: member.touch,
      campaign: member.campaign,
      decision: member.decision,
      enrollment: member.enrollment,
      opportunity: member.opportunity,
      timezone: member.timezone,
      crmOwnership: member.crmOwnership,
      crmSubmission: member.crmSubmission,
      recipientAuthority: recipientAuthorityEvidence(brokerAuthority, opportunityId,
        context.conversation?.recipient_address),
      materialsAuthority: materialAuthorityEvidence(brokerAuthority),
      sourceAuthority: sourceAuthorityEvidence(currentAuthority,
        context.globalAuthorityRevision),
    });
  }
  const authoritySnapshot = {
    version: 'cim-final-gate-authority-v1', gateInstant,
    ...durableSnapshot(context), readiness, members,
  };
  const finalGateAuthorityDigest = digest(authoritySnapshot);
  const boundaryNonce = randomBytes(32).toString('base64url');
  const boundaryNonceDigest = sha256(boundaryNonce);
  const campaignRevisions = sortedUnique(members.map((member) =>
    String(member.campaign?.terminal_revision ?? ''))).map(Number);
  const claimDigests = sortedUnique(members.map((member) => member.touch?.claim_token_digest));
  const command = {
    transmissionId, authorizationId, writerPath, providerProfile,
    expectedRowVersion: Number(context.transmission.row_version),
    expectedCampaignTerminalRevision: campaignRevisions.length === 1 ? campaignRevisions[0] : -1,
    expectedConversationTerminalRevision: Number(context.conversation?.terminal_revision),
    claimTokenDigest: claimDigests.length === 1 ? claimDigests[0] : '',
    expectedGlobalAuthorityRevision: Number(context.globalAuthorityRevision),
    finalGateAuthorityDigest, boundaryNonceDigest, authoritySnapshot,
    actor, now: gateInstant,
  };
  let outcome;
  try {
    outcome = await storage.authorizeCimProviderPending(command);
  } catch {
    return failure('authorization_outcome_unknown', true);
  }
  if (!outcome?.authorized) {
    const blockedReason = outcome?.blockedReason || 'lifecycle_conflict';
    return { ...failure(blockedReason, blockedReason === 'already_provider_pending'),
      transmission: outcome?.transmission ?? null,
      ...(blockedReason === 'provider_readiness_unavailable'
        ? { readinessBlockers: [...(readiness.blockers ?? [])] } : {}) };
  }
  if (outcome.boundaryNonceDigest !== boundaryNonceDigest
    || outcome.transmission?.state !== 'provider-pending'
    || outcome.transmission?.final_gate_authority_digest !== finalGateAuthorityDigest
    || Number(outcome.transmission?.invocation_authority_count) !== 1) {
    return failure('authorization_outcome_unknown', true);
  }
  return { ...outcome, reconciliationOnly: false, boundaryNonce };
}
