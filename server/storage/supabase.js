import { scoreChangedError } from '../services/dealHunterReviewState.js';
import { normalizeCurrentUnlinkedRestore } from '../services/currentUnlinkedRestore.js';
import {
  normalizeGmailConnectionRow, normalizeOpenGmailConversationRow, normalizeSendControlRow,
  normalizeSendControlRows, sendControlConflictError, validateCimProviderRelease,
  validateCimCommunicationMessageId,
  validateConversationGmailThread,
  validateGmailCheckpointUpdate, validateGmailTokenCheck, validateRevokeGmailConnection,
  validateSaveGmailConnection, validateSetPursueSendControl, normalizeGmailReplyMessageRow,
  normalizeGmailSentIdentityRow, validateGmailReplyMessage, validateGmailReplyMessageLookup,
  validateGmailSentIdentityLookup, validateGmailPendingReplyLookup,
  normalizeGmailSignatureRow, validateGmailSignatureRefresh,
  brokerAddressPatterns, brokerOtherAnswers, brokerPriorEmails, dealsWithOpenCampaign, emailAddressesIn,
  groupBrokerContacts, normalizeBrokerAddress,
  SENT_COMMUNICATION_STATES, trackerSaysBrokerReplied, validateBrokerContactLookup,
} from './gmailSendStorageContract.js';
import {
  normalizePursuitBundle, normalizePursuitDocumentRow, normalizePursuitStageEventRow, PURSUIT_BUNDLE_MAX_IDS,
  PURSUIT_SIM_INTAKE_CONFLICTS,
  PURSUIT_STAGE_EVENT_CONFLICTS, validatePursuitBundleListCommand, validatePursuitSimIntakeCommand,
  validatePursuitStageEventCommand,
} from './pursuitTrackerStorageContract.js';
import { BROKER_REPLIED_PIPELINE_STAGES } from '../services/pursuitTracker.js';
import { createClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeLeadType, normalizeSbaEligibility } from '../services/workflow.js';
import {
  normalizeDealHunterSourceSnapshot,
  normalizeOperatorOpportunityFactRecord,
  opportunityFactCrmSnapshotFields,
  normalizeOpportunitySourceObservation,
  normalizeOpportunitySourceObservationSnapshot,
} from '../services/dealHunterOpportunityFacts.js';
import { consumeCompleteGoogleSheetSourceSnapshotAdmission, normalizeCompleteGoogleSheetFreshnessSnapshot } from '../services/dealHunterSourceSnapshotAdmission.js';
import { requireCanonicalCimRequestId } from '../services/cimRequestIdPolicy.js';
import { CrmSubmissionSupersededError, CrmSupersessionUnavailableError } from '../services/crmSubmissionSupersession.js';
import { freshInboxAreaIds, freshInboxExplorationSort, ownerBusinessDate } from '../services/dealHunterFreshInboxPolicy.js';

const dealHunterQueueSorts = new Set([
  'acquisition-priority', 'fit-score', 'confidence', 'completeness', 'scored-at', 'name', 'changed',
]);

function incompleteDealHunterCrmMatchAuthorityError() {
  const error = new Error('Complete CRM match authority is unavailable. Refresh and review before retrying.');
  error.code = 'CRM_MATCH_LOOKUP_INCOMPLETE';
  error.status = 503;
  error.candidateIds = [];
  error.evidenceCategories = ['lookup-incomplete'];
  return error;
}

function normalizeCrmSupersessionRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)
    || typeof row.id !== 'string' || typeof row.survivor_submission_id !== 'string'
    || typeof row.superseded_submission_id !== 'string' || typeof row.opportunity_id !== 'string'
    || row.status !== 'active') throw incompleteDealHunterCrmMatchAuthorityError();
  return {
    id: row.id, createdAt: row.created_at, updatedAt: row.updated_at,
    status: row.status, survivorSubmissionId: row.survivor_submission_id,
    supersededSubmissionId: row.superseded_submission_id, opportunityId: row.opportunity_id,
    reasonCode: row.reason_code, reasonText: row.reason_text, approvedBy: row.approved_by,
    approvedAt: row.approved_at, actor: row.actor, repairVersion: row.repair_version,
    repairManifestId: row.repair_manifest_id, repairDigest: row.repair_digest,
    reversedAt: row.reversed_at || null, reversedBy: row.reversed_by || null,
    reversalReason: row.reversal_reason || null, reversalManifestId: row.reversal_manifest_id || null,
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata : {},
  };
}

function normalizeCrmMatchAuthority(data) {
  const counts = ['count', 'submissionCount', 'supersessionCount'];
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.rows) || !Array.isArray(data.supersessions)
    || typeof data.complete !== 'boolean'
    || data.revisionVersion !== 'deal-hunter-crm-match-authority-v2') {
    throw incompleteDealHunterCrmMatchAuthorityError();
  }
  if (!data.complete) {
    if (data.revision !== null || data.rows.length || data.supersessions.length
      || counts.some((key) => data[key] !== null)) throw incompleteDealHunterCrmMatchAuthorityError();
    return data;
  }
  if (!/^[0-9a-f]{64}$/.test(data.revision || '')
    || counts.some((key) => !Number.isSafeInteger(data[key]) || data[key] < 0)
    || data.count !== data.rows.length || data.submissionCount !== data.rows.length
    || data.supersessionCount !== data.supersessions.length
    || data.rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row)
      || typeof row.id !== 'string' || !row.id)) throw incompleteDealHunterCrmMatchAuthorityError();
  return {
    ...data, rows: data.rows.map(normalizeSubmissionRow),
    supersessions: data.supersessions.map(normalizeCrmSupersessionRow),
  };
}

function projectCrmAuthorityRpcError(error, submissionId = '') {
  const message = String(error?.message || '');
  const superseded = message.match(/CRM_SUBMISSION_SUPERSEDED:([0-9a-f-]{36}):([^\s]+)/i);
  if (superseded) return new CrmSubmissionSupersededError({
    submissionId, survivorSubmissionId: superseded[1], opportunityId: superseded[2],
  });
  if (message.includes('CRM_MATCH_AUTHORITY_STALE')) {
    const stale = new Error('CRM match authority changed before canonical linkage. Refresh and review before retrying.');
    stale.code = 'CRM_MATCH_AUTHORITY_STALE';
    stale.status = 409;
    stale.candidateIds = submissionId ? [submissionId] : [];
    stale.evidenceCategories = ['authority-stale'];
    return stale;
  }
  return error;
}

const scheduledJobStatuses = new Set(['pending', 'transmitting', 'failed', 'ambiguous', 'completed']);
const scheduledJobResultReasons = new Set([
  'claimed', 'active', 'retry-not-due', 'not-owner', 'wrong-state', 'completed', 'missing',
]);
const scheduledJobClaimDenialReasons = new Set([
  'active', 'retry-not-due', 'wrong-state', 'completed', 'missing',
]);
const scheduledJobTransitionDenialReasons = new Set([
  'not-owner', 'wrong-state', 'completed', 'missing',
]);
const scheduledJobClaimTokenPattern = /^[A-Za-z0-9_-]{16,200}$/;
const scheduledJobMetadataMaxBytes = 512 * 1024;
const pursueCimNumericColumns = new Set([
  'row_version', 'terminal_revision', 'revision', 'generation', 'ordinal',
  'discovery_revision', 'material_revision', 'timezone_revision',
  'permission_revision', 'canonical_revision', 'crm_ownership_revision',
  'expected_discovery_revision', 'expected_material_revision',
  'observed_discovery_revision', 'observed_material_revision',
  'preparation_generation', 'invocation_authority_count', 'maximum_calls',
  'attempt_count', 'daily_cap', 'recipient_cap', 'outcome_revision',
  'display_ordinal', 'identity_exception_revision',
]);
const pursueCimJsonTextColumns = new Set([
  'to_addresses', 'cc_addresses', 'bcc_addresses', 'expiry_derivation',
]);

function pursueCimNumericRow(row) {
  if (!row || typeof row !== 'object') return row;
  const result = { ...row };
  for (const [key, value] of Object.entries(row)) {
    if (pursueCimNumericColumns.has(key) && typeof value === 'string' && /^-?\d+$/.test(value)) {
      result[key] = Number(value);
    }
  }
  return result;
}

function pursueCimSelectionLimit(limit, maximum, name) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) {
    throw new Error(`Invalid ${name} limit`);
  }
  return limit;
}

function pursueCimSelectionInstant(value, name) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new Error(`Invalid ${name} instant`);
  }
  return new Date(value).toISOString();
}

function normalizePursueCimRpcResult(data, booleanFields, rowFields = [], {
  requiredRows = {}, extraFields = [], requireOutcome = false,
} = {}) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Malformed Pursue CIM transition result');
  }
  for (const field of booleanFields) {
    if (typeof data[field] !== 'boolean') {
      throw new Error(`Malformed Pursue CIM transition result: ${field}`);
    }
  }
  if (booleanFields.filter((field) => data[field]).length > 1) {
    throw new Error('Malformed Pursue CIM transition result: contradictory outcomes');
  }
  if (requireOutcome && !booleanFields.some((field) => data[field])) {
    throw new Error('Malformed Pursue CIM transition result: missing outcome');
  }
  const allowedFields = new Set([...booleanFields, ...rowFields, ...extraFields]);
  if (Object.keys(data).some((field) => !allowedFields.has(field))) {
    throw new Error('Malformed Pursue CIM transition result: unexpected field');
  }
  const result = { ...data };
  for (const field of rowFields) {
    const row = data[field];
    if (row === null) {
      if ((requiredRows[field] || []).some((flag) => data[flag])) {
        throw new Error(`Malformed Pursue CIM transition result: ${field}`);
      }
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Malformed Pursue CIM transition result: ${field}`);
    }
    if (field === 'timezoneRevision'
      ? (typeof row.opportunity_id !== 'string' || !Number.isSafeInteger(Number(row.revision)))
      : (typeof row.id !== 'string' || row.id.length === 0)) {
      throw new Error(`Malformed Pursue CIM transition result: ${field}.id`);
    }
    result[field] = { ...row };
    for (const [key, value] of Object.entries(row)) {
      if (pursueCimNumericColumns.has(key)) {
        if (value === null) continue;
        const normalized = typeof value === 'string' ? Number(value) : value;
        if (!Number.isSafeInteger(normalized)) {
          throw new Error(`Malformed Pursue CIM transition result: ${field}.${key}`);
        }
        result[field][key] = normalized;
      }
      if (key.endsWith('_at') && value !== null) {
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
          throw new Error(`Malformed Pursue CIM transition result: ${field}.${key}`);
        }
        result[field][key] = new Date(value).toISOString();
      }
      if (pursueCimJsonTextColumns.has(key) && value !== null) {
        let parsed = value;
        if (typeof value === 'string') {
          try { parsed = JSON.parse(value); } catch {
            throw new Error(`Malformed Pursue CIM transition result: ${field}.${key}`);
          }
        }
        if (key === 'expiry_derivation'
          ? (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          : (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string'))) {
          throw new Error(`Malformed Pursue CIM transition result: ${field}.${key}`);
        }
        result[field][key] = JSON.stringify(parsed);
      }
    }
  }
  return result;
}

function normalizeScheduledJobText(value, fieldName, maxLength, { required = true } = {}) {
  if (typeof value !== 'string' || value.trim() !== value || (required && value.length === 0) || value.length > maxLength) {
    throw new Error(`${fieldName} must be ${required ? 'a non-empty' : 'an'} unpadded string of at most ${maxLength} characters.`);
  }
  return value;
}

function normalizeScheduledJobToken(value, { generate = false } = {}) {
  const token = value || (generate ? randomUUID() : '');
  if (!scheduledJobClaimTokenPattern.test(token)) {
    throw new Error('Scheduled-job claim token must be a 16-200 character URL-safe opaque value.');
  }
  return token;
}

function normalizeScheduledJobMetadata(value, fieldName) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (value === undefined || value === null) return {};
    throw new Error(`${fieldName} must be a JSON object.`);
  }
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new Error(`${fieldName} must be JSON serializable.`);
  }
  if (!serialized || Buffer.byteLength(serialized, 'utf8') > scheduledJobMetadataMaxBytes) {
    throw new Error(`${fieldName} exceeds the scheduled-job metadata limit.`);
  }
  return JSON.parse(serialized);
}

function scheduledJobMetadataFits(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') <= scheduledJobMetadataMaxBytes;
}

function normalizeScheduledJobRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  return {
    ...row,
    attempt_count: Number(row.attempt_count || 0),
    metadata: row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? row.metadata
      : {},
  };
}

function scheduledJobFailure(reason = 'wrong-state') {
  return {
    applied: false,
    claimed: false,
    reason: scheduledJobResultReasons.has(reason) && reason !== 'claimed' ? reason : 'wrong-state',
    run: null,
  };
}

function normalizeScheduledJobAuthorityRow(row, {
  jobKey,
  jobName = '',
  status = '',
  claimToken = '',
  requireClaimToken = false,
} = {}) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.job_key !== jobKey) return null;
  if (
    typeof row.job_name !== 'string' ||
    row.job_name.trim() !== row.job_name ||
    row.job_name.length === 0 ||
    row.job_name.length > 120 ||
    (jobName && row.job_name !== jobName)
  ) return null;
  if (!scheduledJobStatuses.has(row.status) || (status && row.status !== status)) return null;
  if (!Number.isSafeInteger(row.attempt_count) || row.attempt_count <= 0) return null;

  let metadata;
  try {
    metadata = normalizeScheduledJobMetadata(row.metadata, 'Scheduled-job RPC metadata');
  } catch {
    return null;
  }
  if (
    Object.hasOwn(metadata, 'claimToken') &&
    (typeof metadata.claimToken !== 'string' || !scheduledJobClaimTokenPattern.test(metadata.claimToken))
  ) return null;
  if (requireClaimToken && metadata.claimToken !== claimToken) return null;

  return { ...row, attempt_count: row.attempt_count, metadata };
}

function scheduledJobDenialMatchesRow(reason, run) {
  if (reason === 'missing') return run === null;
  if (!run) return true;
  if (reason === 'active') return run.status === 'pending';
  if (reason === 'retry-not-due') return run.status === 'failed';
  if (reason === 'completed') return run.status === 'completed';
  if (reason === 'not-owner') return run.status !== 'completed';
  return true;
}

function normalizeScheduledJobResult(data, context) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return scheduledJobFailure();
  if (data.applied !== true && data.applied !== false) return scheduledJobFailure();

  if (data.applied === true) {
    if (data.reason !== 'claimed') return scheduledJobFailure();
    const run = normalizeScheduledJobAuthorityRow(data.run, {
      ...context,
      status: context.operation === 'claim' ? 'pending' : context.status,
      requireClaimToken: true,
    });
    return run
      ? { applied: true, claimed: true, reason: 'claimed', run }
      : scheduledJobFailure();
  }

  const denialReasons = context.operation === 'claim'
    ? scheduledJobClaimDenialReasons
    : scheduledJobTransitionDenialReasons;
  if (!denialReasons.has(data.reason)) return scheduledJobFailure();
  const run = data.run === null || data.run === undefined
    ? null
    : normalizeScheduledJobAuthorityRow(data.run, context);
  if ((data.run !== null && data.run !== undefined && !run) || !scheduledJobDenialMatchesRow(data.reason, run)) {
    return scheduledJobFailure();
  }
  return { applied: false, claimed: false, reason: data.reason, run };
}

function normalizeSubmissionRow(row) {
  return {
    ...row,
    lead_type: normalizeLeadType(row.lead_type, 'seller'),
    sba_eligible: normalizeSbaEligibility(row.sba_eligible, 'unknown'),
    spam_reasons: Array.isArray(row.spam_reasons) ? row.spam_reasons : [],
    metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
    tags: Array.isArray(row.tags) ? row.tags : [],
  };
}

function normalizeUploadRequestRow(row) {
  return row
    ? {
        ...row,
        nda_required: Boolean(row.nda_required),
        requested_documents: Array.isArray(row.requested_documents) ? row.requested_documents : [],
        upload_batch_count: Number(row.upload_batch_count || 0),
      }
    : null;
}

function normalizeEmailEventRow(row) {
  return row
    ? {
        ...row,
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeCrmActivityEventRow(row) {
  return row
    ? {
        ...row,
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeCrmCommunicationRow(row) {
  return row
    ? {
        ...row,
        to_addresses: Array.isArray(row.to_addresses) ? row.to_addresses : [],
        cc_addresses: Array.isArray(row.cc_addresses) ? row.cc_addresses : [],
        bcc_addresses: Array.isArray(row.bcc_addresses) ? row.bcc_addresses : [],
        references_json: Array.isArray(row.references_json) ? row.references_json : [],
        headers_json: typeof row.headers_json === 'object' && row.headers_json !== null && !Array.isArray(row.headers_json)
          ? row.headers_json
          : {},
        attachment_metadata: Array.isArray(row.attachment_metadata) ? row.attachment_metadata : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
        content_attempt_count: Number(row.content_attempt_count || 0),
        legacy_content_unavailable: Boolean(row.legacy_content_unavailable),
      }
    : null;
}

function normalizeCrmEmailOutboxRow(row) {
  return row
    ? {
        ...row,
        attempt_count: Number(row.attempt_count || 0),
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeCrmFollowUpRecommendationRow(row) {
  return row
    ? {
        ...row,
        priority_score: Number(row.priority_score || 0),
        confidence: Number(row.confidence || 0),
        evidence_json: Array.isArray(row.evidence_json) ? row.evidence_json : [],
        signals_json: Array.isArray(row.signals_json) ? row.signals_json : [],
        commitments_json: Array.isArray(row.commitments_json) ? row.commitments_json : [],
        questions_json: Array.isArray(row.questions_json) ? row.questions_json : [],
        blockers_json: Array.isArray(row.blockers_json) ? row.blockers_json : [],
        safety_flags_json: Array.isArray(row.safety_flags_json) ? row.safety_flags_json : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeEmailSuppressionRow(row) {
  return row
    ? {
        ...row,
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeAdminOnboardingProgressRow(row) {
  return row
    ? {
        ...row,
        tour_version: Number(row.tour_version),
        last_completed_step_id: row.last_completed_step_id || null,
        completed_at: row.completed_at || null,
        skipped_at: row.skipped_at || null,
      }
    : null;
}

function normalizeSecureDocumentCleanupJobRow(row) {
  return row
    ? {
        ...row,
        files: Array.isArray(row.files) ? row.files : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
        attempt_count: Number(row.attempt_count || 0),
        lease_claimed_at: row.lease_claimed_at || null,
        lease_expires_at: row.lease_expires_at || null,
        lease_token: row.lease_token || null,
      }
    : null;
}

const cleanupLeaseTokenPattern = /^[A-Za-z0-9_-]{16,200}$/;
const canonicalUtcIsoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const maxCleanupJobLeaseMs = 24 * 60 * 60 * 1000;
const cleanupJobUpdateFields = new Set([
  'updated_at',
  'completed_at',
  'status',
  'trash_directory',
  'files',
  'attempt_count',
  'last_error',
  'metadata',
  'lease_claimed_at',
  'lease_expires_at',
  'lease_token',
]);

function normalizeCleanupLeaseToken(value) {
  if (typeof value !== 'string' || value.trim() !== value || !cleanupLeaseTokenPattern.test(value)) {
    throw new Error('Cleanup-job lease token must be a 16-200 character URL-safe opaque value.');
  }
  return value;
}

function normalizeCleanupLeaseDuration(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maxCleanupJobLeaseMs) {
    throw new Error('Cleanup-job lease duration must be an integer between 1 millisecond and 24 hours.');
  }
  return value;
}

function normalizeCanonicalUtcIso(value, fieldName) {
  if (
    typeof value !== 'string' ||
    !canonicalUtcIsoPattern.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new Error(`${fieldName} must be a canonical UTC ISO timestamp.`);
  }
  return value;
}

function normalizeSecureDocumentCleanupLease({ claimedAt, leaseExpiresAt, leaseToken } = {}) {
  const normalizedClaimedAt = normalizeCanonicalUtcIso(claimedAt, 'Cleanup-job lease claim time');
  const normalizedLeaseExpiresAt = normalizeCanonicalUtcIso(leaseExpiresAt, 'Cleanup-job lease expiry');
  const claimedAtMs = Date.parse(normalizedClaimedAt);
  const leaseExpiresAtMs = Date.parse(normalizedLeaseExpiresAt);

  if (leaseExpiresAtMs <= claimedAtMs) {
    throw new Error('Cleanup-job lease expiry must be later than its claim time.');
  }

  const durationMs = leaseExpiresAtMs - claimedAtMs;
  normalizeCleanupLeaseDuration(durationMs);

  return {
    claimedAt: normalizedClaimedAt,
    leaseExpiresAt: normalizedLeaseExpiresAt,
    leaseToken: normalizeCleanupLeaseToken(leaseToken),
    durationMs,
  };
}

function normalizeSecureDocumentCleanupJobUpdate(values = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    throw new Error('Cleanup-job lease update values must be an object.');
  }

  const entries = Object.entries(values);
  if (entries.length === 0) {
    throw new Error('Cleanup-job lease update must include at least one field.');
  }

  for (const [field, value] of entries) {
    if (!cleanupJobUpdateFields.has(field)) {
      throw new Error(`Unsupported cleanup-job lease update field: ${field}`);
    }

    if (['updated_at', 'completed_at', 'lease_claimed_at', 'lease_expires_at'].includes(field) && value !== null) {
      normalizeCanonicalUtcIso(value, `Cleanup-job ${field}`);
    }
  }

  if (Object.hasOwn(values, 'lease_token') && values.lease_token !== null) {
    throw new Error('A cleanup-job lease update may only clear its lease token.');
  }

  if (Object.hasOwn(values, 'files') && !Array.isArray(values.files)) {
    throw new Error('Cleanup-job files must be an array.');
  }
  if (
    Object.hasOwn(values, 'metadata') &&
    (!values.metadata || typeof values.metadata !== 'object' || Array.isArray(values.metadata))
  ) {
    throw new Error('Cleanup-job metadata must be an object.');
  }
  if (
    Object.hasOwn(values, 'attempt_count') &&
    (!Number.isSafeInteger(values.attempt_count) || values.attempt_count < 0)
  ) {
    throw new Error('Cleanup-job attempt count must be a non-negative integer.');
  }

  const normalized = { ...values };
  if (Object.hasOwn(normalized, 'lease_token')) {
    normalized.lease_token = null;
    normalized.lease_claimed_at = null;
    normalized.lease_expires_at = null;
  }
  return normalized;
}

function normalizeDealHunterSeenDealRow(row) {
  return row
    ? {
        ...row,
        should_remove: Boolean(row.should_remove),
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterDealOsImportRow(row) {
  return row
    ? {
        ...row,
        coverage_limit_reached: Boolean(row.coverage_limit_reached),
        records: Array.isArray(row.records) ? row.records : [],
        row_accounting: Array.isArray(row.row_accounting) ? row.row_accounting : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterCimRequestRow(row) {
  return row
    ? {
        ...row,
        follow_up_count: Number(row.follow_up_count || 0),
        attempt_count: Number(row.attempt_count || 0),
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterManualFollowUpResult(value) {
  const result = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    applied: Boolean(result.applied),
    reason: String(result.reason || ''),
    request: result.request ? normalizeDealHunterCimRequestRow(result.request) : null,
    activity: result.activity ? normalizeCrmActivityEventRow(result.activity) : null,
    alreadyFinalized: Boolean(result.alreadyFinalized ?? result.already_finalized),
  };
}

function normalizeDealHunterDispositionRow(row) {
  return row
    ? {
        ...row,
        status: row.disposition,
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterCrmImportRow(row) {
  return row
    ? {
        ...row,
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterCrmReconciliationRunRow(row) {
  return row
    ? {
        ...row,
        counts: typeof row.counts === 'object' && row.counts !== null ? row.counts : {},
        plan: typeof row.plan === 'object' && row.plan !== null ? row.plan : {},
        results: typeof row.results === 'object' && row.results !== null ? row.results : {},
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterCrmReconciliationItemRow(row) {
  return row
    ? {
        ...row,
        source_row_numbers: Array.isArray(row.source_row_numbers) ? row.source_row_numbers : [],
        planned_changes: typeof row.planned_changes === 'object' && row.planned_changes !== null ? row.planned_changes : {},
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

// Operator-owned columns on deal_hunter_opportunity_scores, kept identical to
// the SQLite provider so ownership rules cannot diverge between providers.
export const dealHunterOperatorOwnedScoreFields = Object.freeze([
  'operator_priority',
  'operator_note',
  'reviewed_at',
  'reviewed_by',
  'reviewed_fingerprint',
  'reviewed_semantic_digest',
  'operator_updated_at',
]);

export const dealHunterEligibilityOwnedScoreFields = Object.freeze([
  'current_triage_eligible',
]);

function normalizeDealHunterOpportunityScoreRow(row) {
  return row
    ? {
        ...row,
        should_remove: Boolean(row.should_remove),
        high_fit: Boolean(row.high_fit),
        current_triage_eligible: Boolean(row.current_triage_eligible),
        dimensions: Array.isArray(row.dimensions) ? row.dimensions : [],
        gates: Array.isArray(row.gates) ? row.gates : [],
        applied_caps: Array.isArray(row.applied_caps) ? row.applied_caps : [],
        missing_evidence: Array.isArray(row.missing_evidence) ? row.missing_evidence : [],
        confidence_reasons: Array.isArray(row.confidence_reasons) ? row.confidence_reasons : [],
        summary: typeof row.summary === 'object' && row.summary !== null ? row.summary : {},
        // A review is stale only when the score's *conclusions* moved. Rows
        // reviewed before semantic digests existed fall back to comparing the
        // input fingerprint, which is the previous, coarser behaviour. Kept in
        // sync with the identical logic in the SQLite provider.
        changed_since_review: Boolean(row.reviewed_at) && (
          row.reviewed_semantic_digest
            ? row.reviewed_semantic_digest !== row.semantic_digest
            : Boolean(row.reviewed_fingerprint) && row.reviewed_fingerprint !== row.score_fingerprint
        ),
        reviewed: Boolean(row.reviewed_at),
      }
    : null;
}

function normalizeDealHunterScoreEvidenceRow(row) {
  return row ? { ...row, terms: Array.isArray(row.terms) ? row.terms : [] } : null;
}

function normalizeDealHunterOpportunityFactRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    opportunity_id: row.opportunity_id,
    field: row.field,
    value: row.value,
    source: row.source,
    verified: Boolean(row.verified),
    actor: row.actor,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function normalizeDealHunterOpportunitySourceObservationRow(row) {
  if (!row) return null;
  const freshnessColumns = new Set([
    'accepted_at', 'accepted_run_id', 'accepted_evidence_id', 'publication_raw_header',
    'publication_raw_value', 'publication_precision', 'publication_offset', 'publication_meaning',
  ]);
  return Object.fromEntries(Object.entries(row).filter(([column, value]) => !freshnessColumns.has(column) || value !== null));
}

function normalizeDealHunterOpportunityRow(row) {
  return row
    ? { ...row, metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {} }
    : null;
}

function normalizeDealHunterOpportunityAliasRow(row) {
  return row
    ? { ...row, metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {} }
    : null;
}

function normalizeDealHunterIdentityExceptionRow(row) {
  return row
    ? {
        ...row,
        candidate_opportunity_ids: Array.isArray(row.candidate_opportunity_ids) ? row.candidate_opportunity_ids : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeDealHunterCimSafetySettingsRow(row) {
  return row
    ? { ...row, outreach_paused: Boolean(row.outreach_paused), metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {} }
    : null;
}

function normalizeDealHunterCimRepairManifestRow(row) {
  return row
    ? {
        ...row,
        manifest: typeof row.manifest === 'object' && row.manifest !== null ? row.manifest : {},
        metadata: typeof row.metadata === 'object' && row.metadata !== null ? row.metadata : {},
      }
    : null;
}

function normalizeCimStage2ActivationRow(row) {
  return row
    ? {
        ...row,
        weekdays_only: Boolean(row.weekdays_only),
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeCimStage2RunRow(row) {
  return row
    ? {
        ...row,
        blocked_counts: typeof row.blocked_counts === 'object' && row.blocked_counts !== null && !Array.isArray(row.blocked_counts) ? row.blocked_counts : {},
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeCimStage2DecisionRow(row) {
  return row
    ? {
        ...row,
        reasons: Array.isArray(row.reasons) ? row.reasons : [],
        metadata: typeof row.metadata === 'object' && row.metadata !== null && !Array.isArray(row.metadata) ? row.metadata : {},
      }
    : null;
}

function normalizeAtomicMutationResult(operation, data) {
  if (!data || typeof data !== 'object') {
    return { applied: false, record: null, activity: null };
  }

  const normalizers = {
    insert_submission: normalizeSubmissionRow,
    update_submission: normalizeSubmissionRow,
    restore_submission: normalizeSubmissionRow,
    insert_secure_upload_request: normalizeUploadRequestRow,
    finalize_secure_document_upload: normalizeUploadRequestRow,
    update_secure_upload_request: normalizeUploadRequestRow,
    insert_email_event: normalizeEmailEventRow,
    insert_crm_communication: normalizeCrmCommunicationRow,
    assign_crm_communication: normalizeCrmCommunicationRow,
    archive_submission: normalizeSubmissionRow,
    upsert_deal_hunter_cim_request: normalizeDealHunterCimRequestRow,
    finalize_deal_hunter_cim_request_claim: normalizeDealHunterCimRequestRow,
    dismiss_deal_hunter_opportunity: (record) => ({
      submission: record?.submission ? normalizeSubmissionRow(record.submission) : null,
      disposition: record?.disposition ? normalizeDealHunterDispositionRow(record.disposition) : null,
    }),
  };
  const normalizeRecord = normalizers[operation] || ((record) => record);

  return {
    applied: Boolean(data.applied),
    reason: data.reason || '',
    record: data.record ? normalizeRecord(data.record) : null,
    activity: data.activity ? normalizeCrmActivityEventRow(data.activity) : null,
  };
}

function normalizeDealHunterPassResult(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { applied: false, reason: 'invalid-result' };
  return {
    applied: Boolean(data.applied),
    reason: String(data.reason || ''),
    disposition: data.disposition ? normalizeDealHunterDispositionRow(data.disposition) : null,
    score: data.score ? normalizeDealHunterOpportunityScoreRow(data.score) : null,
    submission: data.submission ? normalizeSubmissionRow(data.submission) : null,
    archived: Boolean(data.archived),
  };
}

function normalizeList(values, maxLength = 5000) {
  return Array.from(
    new Set(
      (values || [])
        .map((value) => String(value || '').trim())
        .filter(Boolean),
    ),
  ).slice(0, maxLength);
}

// Every row a broker-contact read may need, far above any real mailbox.
const BROKER_CONTACT_ROWS = 100000;

async function collectPagedRows(buildQuery, limit = 1000, maximum = 100000) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 1000, maximum));
  const pageSize = Math.min(1000, safeLimit);
  const rows = [];
  for (let offset = 0; offset < safeLimit; offset += pageSize) {
    const upperBound = Math.min(safeLimit, offset + pageSize) - 1;
    const { data, error } = await buildQuery().range(offset, upperBound);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < upperBound - offset + 1) break;
  }
  return rows;
}

function normalizePage(value, maxPage = 10000) {
  const numericValue = Number(value);
  return Number.isFinite(numericValue)
    ? Math.min(maxPage, Math.max(1, Math.trunc(numericValue)))
    : 1;
}

const sharedWebsiteDomains = [
  'facebook.com',
  'instagram.com',
  'yelp.com',
  'yellowpages.com',
  'angi.com',
  'homeadvisor.com',
  'thumbtack.com',
  'nextdoor.com',
  'linktr.ee',
  'business.site',
  'sites.google.com',
  'square.site',
  'wixsite.com',
];

function isSharedWebsiteDomain(hostname = '') {
  return sharedWebsiteDomains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

function canonicalWebsiteIdentity(value = '') {
  const rawValue = String(value || '').trim().toLowerCase();

  if (!rawValue) {
    return '';
  }

  const withProtocol = /^[a-z][a-z\d+\-.]*:\/\//i.test(rawValue) ? rawValue : `https://${rawValue}`;

  try {
    const url = new URL(withProtocol);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return '';
    }

    const hostname = url.hostname.replace(/^www\./i, '').toLowerCase();
    const pathname = url.pathname.replace(/\/+$/, '');
    return isSharedWebsiteDomain(hostname) && pathname ? `${hostname}${pathname}` : hostname;
  } catch {
    return rawValue
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split(/[/?#]/)[0]
      .replace(/:\d+$/, '');
  }
}

function canonicalListingIdentity(value = '') {
  const rawValue = String(value || '').trim().toLowerCase();

  if (!rawValue) {
    return '';
  }

  const withProtocol = /^[a-z][a-z\d+\-.]*:\/\//i.test(rawValue) ? rawValue : `https://${rawValue}`;

  try {
    const url = new URL(withProtocol);

    if (!['http:', 'https:'].includes(url.protocol)) {
      return '';
    }

    const params = Array.from(url.searchParams.entries())
      .filter(([key]) => !/^utm_/i.test(key) && !['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(key.toLowerCase()))
      .sort(([left], [right]) => left.localeCompare(right));
    const query = params.length > 0 ? `?${new URLSearchParams(params).toString()}` : '';
    return `${url.hostname.replace(/^www\./i, '').toLowerCase()}${url.pathname.replace(/\/+$/, '') || '/'}${query}`;
  } catch {
    return rawValue.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/#.*$/, '').replace(/[?&]utm_[^&]*/gi, '');
  }
}

function chunkValues(values = [], size = 500) {
  const chunks = [];

  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }

  return chunks;
}

function canonicalAliasOwnershipError(code, message, opportunityIds = []) {
  const error = new Error(message);
  error.code = code;
  error.opportunityIds = [...opportunityIds];
  return error;
}

async function completeCanonicalAliasOwners(client, aliasKeys = []) {
  const keys = normalizeList(aliasKeys, Number.MAX_SAFE_INTEGER);
  if (keys.length === 0) return [];
  const ownerIds = new Set();
  for (const keyChunk of chunkValues(keys, 500)) {
    const pageSize = 100;
    for (let offset = 0; ; ) {
      const { data: aliases, error } = await client.from('deal_hunter_opportunity_aliases')
        .select('opportunity_id')
        .in('alias_key', keyChunk)
        .order('alias_key')
        .range(offset, offset + pageSize - 1);
      if (error) throw error;
      const page = aliases || [];
      for (const alias of page) {
        if (!alias.opportunity_id) {
          throw canonicalAliasOwnershipError(
            'DEAL_HUNTER_OPPORTUNITY_ALIAS_INTEGRITY',
            'Deal Hunter opportunity alias ownership is missing its canonical owner identifier.',
          );
        }
        ownerIds.add(alias.opportunity_id);
      }
      if (page.length < pageSize) break;
      offset += page.length;
    }
  }
  const orderedOwnerIds = [...ownerIds].sort();
  if (orderedOwnerIds.length === 0) return [];
  const ownersById = new Map();
  for (const ownerChunk of chunkValues(orderedOwnerIds, 500)) {
    const { data: owners, error } = await client.from('deal_hunter_opportunities')
      .select('*')
      .in('opportunity_id', ownerChunk)
      .order('opportunity_id')
      .range(0, ownerChunk.length - 1);
    if (error) throw error;
    for (const owner of owners || []) {
      ownersById.set(owner.opportunity_id, normalizeDealHunterOpportunityRow(owner));
    }
  }
  const missingOwnerIds = orderedOwnerIds.filter((opportunityId) => !ownersById.has(opportunityId));
  if (missingOwnerIds.length > 0) {
    throw canonicalAliasOwnershipError(
      'DEAL_HUNTER_OPPORTUNITY_ALIAS_INTEGRITY',
      'Deal Hunter opportunity alias references a missing canonical opportunity.',
      missingOwnerIds,
    );
  }
  return orderedOwnerIds.map((opportunityId) => ownersById.get(opportunityId));
}

function isUniqueViolation(error) {
  return error?.code === '23505' || /duplicate key|unique constraint/i.test(error?.message || '');
}

function safeDealHunterCimRequest(request = {}) {
  const now = new Date().toISOString();
  const status = String(request.status || 'pending').trim() || 'pending';
  const createdAt = request.created_at || now;
  const updatedAt = request.updated_at || createdAt;
  const metadata = request.metadata && typeof request.metadata === 'object' && !Array.isArray(request.metadata)
    ? request.metadata
    : {};
  const inferredRequestState = status === 'pending'
    ? 'pending'
    : status === 'responded'
      ? 'responded'
      : status === 'delivery_issue'
        ? 'stopped'
        : status === 'failed'
          ? 'ready'
          : ['sent', 'logged', 'follow_up_pending', 'follow_up_failed'].includes(status)
            ? 'provider_accepted'
            : null;
  const inferredDeliveryState = status === 'logged'
    ? 'development-only'
    : status === 'failed'
      ? 'failed'
      : status === 'delivery_issue'
        ? String(metadata.deliveryIssueType || 'failed').replaceAll('_', '-')
        : ['sent', 'responded', 'follow_up_pending', 'follow_up_failed'].includes(status)
          ? 'accepted'
          : 'not-attempted';
  return {
    ...request,
    id: requireCanonicalCimRequestId(request.id),
    created_at: createdAt,
    updated_at: updatedAt,
    deal_key: String(request.deal_key || '').trim(),
    recipient_email: String(request.recipient_email || '').trim().toLowerCase(),
    status,
    submission_id: String(request.submission_id || '').trim() || null,
    opportunity_id: String(request.opportunity_id || '').trim() || null,
    request_state: request.request_state || inferredRequestState,
    delivery_state: request.delivery_state || inferredDeliveryState,
    delivery_state_at: request.delivery_state_at || null,
    follow_up_state: request.follow_up_state || (request.responded_at
      ? 'completed'
      : request.next_follow_up_at
        ? 'scheduled'
        : ['failed', 'delivery_issue'].includes(status)
          ? 'stopped'
          : 'not-scheduled'),
    first_requested_at: request.first_requested_at || createdAt,
    first_provider_accepted_at: request.first_provider_accepted_at || null,
    delivered_at: request.delivered_at || null,
    last_attempt_at: request.last_attempt_at || null,
    last_delivery_event_at: request.last_delivery_event_at || null,
    reply_to_address: String(request.reply_to_address || metadata.replyToAddress || '').trim().toLowerCase() || null,
    retry_of_request_id: request.retry_of_request_id || null,
    attempt_count: Object.hasOwn(request, 'attempt_count')
      ? Math.max(0, Number(request.attempt_count || 0))
      : status === 'pending' ? 0 : 1,
    last_activity_at: request.last_activity_at || updatedAt,
    follow_up_count: Number(request.follow_up_count || 0),
    metadata,
  };
}

function safeDealHunterCrmImport(record = {}) {
  return {
    ...record,
    deal_key: String(record.deal_key || '').trim(),
    listing_identity: String(record.listing_identity || '').trim(),
    listing_url: String(record.listing_url || '').trim(),
    submission_id: String(record.submission_id || '').trim() || null,
    opportunity_id: String(record.opportunity_id || '').trim() || null,
    metadata: typeof record.metadata === 'object' && record.metadata !== null ? record.metadata : {},
  };
}

const crmCommunicationFields = [
  'id', 'submission_id', 'opportunity_id', 'deal_key', 'cim_request_id', 'direction', 'channel', 'source', 'kind',
  'provider', 'provider_message_id', 'source_event_id', 'idempotency_key', 'message_id', 'in_reply_to',
  'references_json', 'parent_communication_id', 'thread_key', 'legacy_content_unavailable',
  'content_redaction_state', 'recommendation_id', 'outbox_id', 'headers_json',
  'reply_to_address', 'from_address', 'to_addresses', 'cc_addresses', 'bcc_addresses', 'subject',
  'body_text', 'body_html_sanitized', 'occurred_at', 'created_at', 'updated_at', 'delivery_state',
  'delivery_state_at', 'content_state', 'content_attempt_count', 'content_last_error',
  'content_next_attempt_at', 'attachment_metadata', 'assigned_at', 'assigned_by', 'created_by',
  'updated_by', 'metadata',
];

function safeCrmCommunication(record = {}, { update = false } = {}) {
  const payload = {};
  for (const field of crmCommunicationFields) {
    if (!Object.hasOwn(record, field)) continue;
    payload[field] = record[field];
  }
  if (!update) {
    payload.submission_id = String(payload.submission_id || '').trim() || null;
    payload.opportunity_id = String(payload.opportunity_id || '').trim() || null;
    payload.deal_key = String(payload.deal_key || '').trim() || null;
    payload.cim_request_id = String(payload.cim_request_id || '').trim() || null;
    payload.to_addresses = Array.isArray(payload.to_addresses) ? payload.to_addresses : [];
    payload.cc_addresses = Array.isArray(payload.cc_addresses) ? payload.cc_addresses : [];
    payload.bcc_addresses = Array.isArray(payload.bcc_addresses) ? payload.bcc_addresses : [];
    payload.references_json = Array.isArray(payload.references_json) ? payload.references_json : [];
    payload.headers_json = typeof payload.headers_json === 'object' && payload.headers_json !== null && !Array.isArray(payload.headers_json)
      ? payload.headers_json
      : {};
    payload.attachment_metadata = Array.isArray(payload.attachment_metadata) ? payload.attachment_metadata : [];
  }
  if (Object.hasOwn(payload, 'metadata')) {
    payload.metadata = typeof payload.metadata === 'object' && payload.metadata !== null && !Array.isArray(payload.metadata)
      ? payload.metadata
      : {};
  }
  return payload;
}

function safeDealHunterDisposition(record = {}) {
  const disposition = String(record.disposition || record.status || 'dismissed').trim().toLowerCase();
  const now = record.updated_at || record.updatedAt || new Date().toISOString();
  return {
    id: String(record.id || '').trim(),
    deal_key: String(record.deal_key || record.dealKey || '').trim(),
    submission_id: String(record.submission_id || record.submissionId || '').trim() || null,
    communication_id: String(record.communication_id || record.communicationId || '').trim() || null,
    listing_url: String(record.listing_url || record.listingUrl || '').trim() || null,
    deal_name: String(record.deal_name || record.dealName || '').trim() || null,
    created_at: record.created_at || record.createdAt || now,
    updated_at: now,
    disposition,
    reason: String(record.reason || '').trim() || null,
    note: String(record.note || '').trim() || null,
    dismissed_at: record.dismissed_at || record.dismissedAt || (disposition === 'dismissed' ? now : null),
    dismissed_by: String(record.dismissed_by || record.dismissedBy || (disposition === 'dismissed' ? record.updated_by || record.created_by : '') || '').trim() || null,
    restored_at: record.restored_at || record.restoredAt || (disposition === 'restored' ? now : null),
    restored_by: String(record.restored_by || record.restoredBy || (disposition === 'restored' ? record.updated_by : '') || '').trim() || null,
    created_by: String(record.created_by || record.createdBy || 'system').trim() || 'system',
    updated_by: String(record.updated_by || record.updatedBy || 'system').trim() || 'system',
    metadata: typeof record.metadata === 'object' && record.metadata !== null && !Array.isArray(record.metadata) ? record.metadata : {},
  };
}

/**
 * A page of due Pursue touches (`rpc` names the list without its version). The first page uses
 * the _v1 list; a later one (`after`: the due_at and touch id of the last row before) the _v2
 * list, which adds that cursor.
 */
async function listDueCimTouchPage(client, rpc, { now, limit, after }) {
  if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid Pursue CIM due selection');
  }
  if (after !== null && after !== undefined && (typeof after?.touchId !== 'string' || !after.touchId
    || typeof after.dueAt !== 'string' || !Number.isFinite(Date.parse(after.dueAt)))) {
    throw new Error('Invalid Pursue CIM due selection');
  }
  const { data, error } = after === null || after === undefined
    ? await client.rpc(`${rpc}_v1`, { p_now: now, p_limit: limit })
    : await client.rpc(`${rpc}_v2`, { p_now: now, p_limit: limit, p_after_due_at: after.dueAt,
      p_after_touch_id: after.touchId });
  if (error) throw error;
  if (!Array.isArray(data)) throw new Error('Malformed Pursue CIM due selection');
  return data;
}

export function createSupabaseStorage(config, { client: clientOverride } = {}) {
  if (!clientOverride && (!config.storage.supabaseUrl || !config.storage.supabaseServiceRoleKey)) {
    throw new Error('Supabase storage provider requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  }

  const client = clientOverride || createClient(config.storage.supabaseUrl, config.storage.supabaseServiceRoleKey, {
    auth: { persistSession: false },
  });

  async function countByStatus(status) {
    const { count, error } = await client
      .from('contact_submissions')
      .select('*', { count: 'exact', head: true })
      .eq('status', status);

    if (error) {
      throw error;
    }

    return count || 0;
  }

  async function getDealHunterCrmImportRecord({ id = '', opportunityId = '', dealKey = '', listingIdentity = '' } = {}) {
    if (opportunityId) {
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .select('*')
        .eq('opportunity_id', opportunityId)
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (data) return normalizeDealHunterCrmImportRow(data);
    }
    if (id) {
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .select('*')
        .eq('id', id)
        .limit(1)
        .maybeSingle();

      if (error) {
        throw error;
      }

      if (data) {
        return normalizeDealHunterCrmImportRow(data);
      }
    }

    if (dealKey) {
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .select('*')
        .eq('deal_key', dealKey)
        .limit(1)
        .maybeSingle();

      if (error) {
        throw error;
      }

      if (data) {
        return normalizeDealHunterCrmImportRow(data);
      }
    }

    if (listingIdentity) {
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .select('*')
        .eq('listing_identity', listingIdentity)
        .limit(1)
        .maybeSingle();

      if (error) {
        throw error;
      }

      if (data) {
        return normalizeDealHunterCrmImportRow(data);
      }
    }

    return null;
  }

  return {
    provider: 'supabase',

    async readPursuitEnrollmentAuthority({ opportunityId, now }) {
      const [timezoneResult, activationIdResult, globalResult] = await Promise.all([
        client.from('deal_hunter_opportunity_timezone_revisions').select('*')
          .eq('opportunity_id', opportunityId).order('revision', { ascending: false })
          .limit(1).maybeSingle(),
        client.rpc('pursue_cim_current_activation_v1', {
          p_capability: 'fl04b-enrollment', p_now: now,
        }),
        client.from('deal_hunter_cim_global_authority').select('revision')
          .eq('id', 'global').single(),
      ]);
      if (timezoneResult.error) throw timezoneResult.error;
      if (activationIdResult.error) throw activationIdResult.error;
      if (globalResult.error) throw globalResult.error;
      const activationResult = activationIdResult.data
        ? await client.from('deal_hunter_cim_capability_activations').select('*')
          .eq('id', activationIdResult.data).single()
        : { data: null, error: null };
      if (activationResult.error) throw activationResult.error;
      return { timezone: timezoneResult.data,
        globalAuthorityRevision: Number(globalResult.data.revision),
        activation: activationResult.data };
    },

    async getPursueCimBrokerConversation(id) {
      if (typeof id !== 'string' || !id || id.length > 240 || id.trim() !== id) {
        throw new Error('Invalid Pursue CIM conversation id');
      }
      const { data, error } = await client.from('deal_hunter_broker_conversations')
        .select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data ?? null;
    },

    async getPursueCimLiveProviderAuthorization(transmissionId) {
      if (typeof transmissionId !== 'string' || !transmissionId
        || transmissionId.length > 240 || transmissionId.trim() !== transmissionId) {
        throw new Error('Invalid Pursue CIM transmission id');
      }
      const { data, error } = await client.from('deal_hunter_cim_live_provider_authorizations')
        .select('*').eq('transmission_id', transmissionId)
        .order('issued_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (error) throw error;
      return data ?? null;
    },

    async transitionPursuitEnrollment(command) {
      const { data, error } = await client.rpc('pursue_cim_transition_enrollment_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'staleRevision', 'conflict'], ['enrollment'],
        { requiredRows: { enrollment: ['applied'] } });
    },

    async appendOpportunityTimezoneRevision(command) {
      const { data, error } = await client.rpc('pursue_cim_append_timezone_revision_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'staleRevision'], ['timezoneRevision'],
        { requiredRows: { timezoneRevision: ['applied', 'replay'] } });
    },

    async recordCimCapabilityActivation(command) {
      const { data, error } = await client.rpc('pursue_cim_record_capability_activation_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (data?.blockedReason !== null && data?.blockedReason !== 'prerequisite_missing') {
        throw new Error('Malformed Pursue CIM activation result');
      }
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], ['activation'],
        { requiredRows: { activation: ['applied', 'replay'] }, extraFields: ['blockedReason'] });
    },

    async withdrawCimCapabilityActivation(command) {
      const { data, error } = await client.rpc('pursue_cim_withdraw_capability_activation_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], ['activation'],
        { requiredRows: { activation: ['applied', 'replay'] } });
    },

    async claimDueCimTouch(command) {
      const { data, error } = await client.rpc('pursue_cim_claim_due_touch_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['claimed', 'alreadyOwned', 'staleAuthority', 'terminal', 'conflict'], ['touch'],
        { requiredRows: { touch: ['claimed', 'alreadyOwned'] } });
    },

    async listDueCimInitialTouches({ now, limit = 25, after = null } = {}) {
      return listDueCimTouchPage(client, 'pursue_cim_list_due_initial_touches', { now, limit, after });
    },

    async listDueCimFollowUpTouches({ now, limit = 25, after = null } = {}) {
      return listDueCimTouchPage(client, 'pursue_cim_list_due_followup_touches', { now, limit, after });
    },

    async listCurrentCimCapabilityActivations() {
      const { data, error } = await client.from('deal_hunter_cim_capability_activations')
        .select('*').eq('status', 'current').order('capability').order('id');
      if (error) throw error;
      return (data ?? []).map(pursueCimNumericRow);
    },

    async listExpiredCimCampaigns({ now, limit = 100 } = {}) {
      const at = pursueCimSelectionInstant(now, 'expired campaign');
      pursueCimSelectionLimit(limit, 500, 'expired campaign');
      const { data, error } = await client.from('deal_hunter_cim_campaigns')
        .select('id, opportunity_id, conversation_id, state, terminal_revision, row_version, local_expiry_at')
        .in('state', ['initial-pending', 'active-follow-up'])
        .not('local_expiry_at', 'is', null).lte('local_expiry_at', at)
        .order('local_expiry_at').order('id').limit(limit);
      if (error) throw error;
      return (data ?? []).map(pursueCimNumericRow);
    },

    async listCimProviderPendingTransmissions({ enteredBefore, limit = 50 } = {}) {
      const before = pursueCimSelectionInstant(enteredBefore, 'provider-pending');
      pursueCimSelectionLimit(limit, 100, 'provider-pending');
      const { data, error } = await client.from('deal_hunter_cim_transmissions')
        .select('*').eq('state', 'provider-pending')
        .not('provider_seam_entered_at', 'is', null).lte('provider_seam_entered_at', before)
        .is('provider_message_id', null)
        .order('provider_seam_entered_at').order('id').limit(limit);
      if (error) throw error;
      return (data ?? []).map(pursueCimNumericRow);
    },

    // Mirrors the SQLite join with bounded reads; every condition is re-checked atomically by
    // the renewal transition, so a row that changes in between is refused there.
    async listLapsedCimPreparedTouches({ now, limit = 25 } = {}) {
      const at = pursueCimSelectionInstant(now, 'lapsed touch');
      pursueCimSelectionLimit(limit, 100, 'lapsed touch');
      const { data: touches, error } = await client.from('deal_hunter_cim_campaign_touches')
        .select('*').eq('state', 'claimed').not('transmission_id', 'is', null)
        .not('claim_expires_at', 'is', null).lte('claim_expires_at', at)
        .order('claim_expires_at').order('id').limit(500);
      if (error) throw error;
      if (!touches?.length) return [];
      const byId = async (table, ids) => {
        const unique = [...new Set(ids)];
        const { data, error: readError } = await client.from(table).select('*').in('id', unique);
        if (readError) throw readError;
        return new Map((data ?? []).map((row) => [row.id, pursueCimNumericRow(row)]));
      };
      const transmissions = await byId('deal_hunter_cim_transmissions',
        touches.map((touch) => touch.transmission_id));
      const campaigns = await byId('deal_hunter_cim_campaigns',
        touches.map((touch) => touch.campaign_id));
      const conversations = await byId('deal_hunter_broker_conversations',
        [...campaigns.values()].map((campaign) => campaign.conversation_id));
      const { data: memberships, error: membershipError } = await client
        .from('deal_hunter_cim_transmission_touches').select('touch_id, transmission_id')
        .in('touch_id', touches.map((touch) => touch.id)).is('cancelled_at', null);
      if (membershipError) throw membershipError;
      const live = new Set((memberships ?? []).map((row) => `${row.touch_id}|${row.transmission_id}`));
      const atMs = Date.parse(at);
      return touches.map(pursueCimNumericRow).filter((touch) => {
        const transmission = transmissions.get(touch.transmission_id);
        const campaign = campaigns.get(touch.campaign_id);
        const conversation = campaign && conversations.get(campaign.conversation_id);
        return transmission && campaign && conversation
          && live.has(`${touch.id}|${touch.transmission_id}`)
          && transmission.state === 'prepared' && transmission.invocation_authority_count === 0
          && !transmission.provider_seam_entered_at
          && ['initial-pending', 'active-follow-up'].includes(campaign.state)
          && conversation.state === 'open'
          && (!campaign.local_expiry_at || Date.parse(campaign.local_expiry_at) > atMs)
          && touch.opportunity_id === campaign.opportunity_id
          && touch.timezone_revision === campaign.timezone_revision;
      }).slice(0, limit).map((touch) => {
        const campaign = campaigns.get(touch.campaign_id);
        return { touch_id: touch.id, kind: touch.kind, campaign_id: touch.campaign_id,
          opportunity_id: touch.opportunity_id, row_version: touch.row_version,
          claim_expires_at: touch.claim_expires_at, due_local: touch.due_local,
          transmission_id: touch.transmission_id,
          preparation_generation: transmissions.get(touch.transmission_id).preparation_generation,
          conversation_id: campaign.conversation_id,
          recipient_fingerprint: campaign.recipient_fingerprint, campaign_state: campaign.state };
      });
    },

    async listCimUnenteredProviderPendingTransmissions({ authorizedBefore, limit = 50 } = {}) {
      const before = pursueCimSelectionInstant(authorizedBefore, 'provider-pending');
      pursueCimSelectionLimit(limit, 100, 'provider-pending');
      const { data: transmissions, error } = await client.from('deal_hunter_cim_transmissions')
        .select('*').eq('state', 'provider-pending').is('provider_seam_entered_at', null)
        .is('provider_message_id', null).order('id').limit(500);
      if (error) throw error;
      if (!transmissions?.length) return [];
      const { data: authorizations, error: authorizationError } = await client
        .from('deal_hunter_cim_live_provider_authorizations')
        .select('transmission_id, provider_profile, consumed_at')
        .in('transmission_id', transmissions.map((row) => row.id))
        .not('consumed_at', 'is', null);
      if (authorizationError) throw authorizationError;
      const consumed = new Map((authorizations ?? []).map((row) => [row.transmission_id, row]));
      const beforeMs = Date.parse(before);
      return transmissions.map(pursueCimNumericRow).filter((row) => {
        const authorization = consumed.get(row.id);
        return row.invocation_authority_count === 1 && authorization
          && Date.parse(authorization.consumed_at) <= beforeMs;
      }).map((row) => ({ ...row,
        authorization_provider_profile: consumed.get(row.id).provider_profile,
        authorization_consumed_at: consumed.get(row.id).consumed_at }))
        .sort((left, right) => Date.parse(left.authorization_consumed_at)
          - Date.parse(right.authorization_consumed_at) || left.id.localeCompare(right.id))
        .slice(0, limit);
    },

    async releasePreparedCimTransmissions(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_pursue_release_prepared_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || !Number.isSafeInteger(Number(data.released))
        || !Array.isArray(data.transmissionIds)) {
        throw new Error('Malformed Pursue CIM prepared release result');
      }
      return { released: Number(data.released), transmissionIds: [...data.transmissionIds] };
    },

    async renewLapsedCimInitialClaim(command) {
      const { data, error } = await client.rpc('deal_hunter_pursue_renew_initial_claim_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (![null, 'renewal_authority_changed'].includes(data?.blockedReason ?? null)) {
        throw new Error('Malformed Pursue CIM initial renewal result');
      }
      return normalizePursueCimRpcResult(data, ['renewed', 'existing', 'terminal'],
        ['transmission', 'touch'], { requiredRows: { transmission: ['renewed', 'existing'],
          touch: ['renewed', 'existing'] }, extraFields: ['blockedReason'] });
    },

    async listWaitingPursuitEnrollments({ limit = 100 } = {}) {
      pursueCimSelectionLimit(limit, 500, 'waiting enrollment');
      const { data: enrollments, error } = await client.from('deal_hunter_pursuit_enrollments')
        .select('*').eq('state', 'waiting-on-eligibility')
        .order('updated_at').order('id').limit(limit);
      if (error) throw error;
      if (!enrollments?.length) return [];
      const { data: decisions, error: decisionError } = await client
        .from('deal_hunter_owner_decision_events').select('*')
        .in('id', [...new Set(enrollments.map((row) => row.decision_event_id))]);
      if (decisionError) throw decisionError;
      const byId = new Map((decisions ?? []).map((row) => [row.id, pursueCimNumericRow(row)]));
      return enrollments.map((row) => ({ enrollment: pursueCimNumericRow(row),
        decision: byId.get(row.decision_event_id) ?? null }));
    },

    /** The final gate's latest refusal of a prepared email: `{ reasonCode, occurredAt }`, or null. */
    async readLatestCimGateRefusal({ transmissionId } = {}) {
      if (typeof transmissionId !== 'string' || !transmissionId
        || transmissionId.length > 240 || transmissionId.trim() !== transmissionId) {
        throw new Error('Invalid Pursue CIM transmission id');
      }
      const { data, error } = await client.from('deal_hunter_cim_audit_events')
        .select('reason_code,occurred_at').eq('event_type', 'final-gate-blocked')
        .eq('transmission_id', transmissionId)
        .order('occurred_at', { ascending: false }).order('id', { ascending: false })
        .limit(1).maybeSingle();
      if (error) throw error;
      return data ? { reasonCode: data.reason_code, occurredAt: data.occurred_at } : null;
    },

    async readCimFollowUpAuthority({ touchId, now } = {}) {
      if (typeof touchId !== 'string' || !touchId.trim() || touchId.length > 240
        || typeof now !== 'string' || !Number.isFinite(Date.parse(now))) {
        throw new Error('Invalid Pursue CIM follow-up authority read');
      }
      const { data, error } = await client.rpc('pursue_cim_read_followup_authority_v1', {
        p_command: { touchId, now },
      });
      if (error) throw error;
      if (data === null) return null;
      if (!data || typeof data !== 'object' || Array.isArray(data) || !data.touch
        || !data.signals || typeof data.signals !== 'object') {
        throw new Error('Malformed Pursue CIM follow-up authority');
      }
      return data;
    },

    async readPursueCimProjection(command) {
      const { data, error } = await client.rpc('pursue_cim_read_projection_v1', {
        p_command: command,
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data, [],
        ['decision', 'enrollment', 'campaign', 'initialTouch', 'transmission'],
        { extraFields: ['legacySummary', 'actions'] });
      if (!result.legacySummary || typeof result.legacySummary !== 'object'
        || Array.isArray(result.legacySummary) || !Array.isArray(result.actions)) {
        throw new Error('Malformed Pursue CIM projection result');
      }
      const legacySummary = {};
      for (const key of ['count', 'accepted', 'ambiguous']) {
        const value = result.legacySummary[key];
        const normalized = typeof value === 'string' ? Number(value) : value;
        if (!Number.isSafeInteger(normalized) || normalized < 0) {
          throw new Error(`Malformed Pursue CIM projection result: ${key}`);
        }
        legacySummary[key] = normalized;
      }
      return { ...result, legacySummary };
    },

    async resolvePursueCimInboundEvidence(command) {
      const { data, error } = await client.rpc('pursue_cim_resolve_inbound_v1', {
        p_command: command,
      });
      if (error) throw error;
      const validIds = (value) => Array.isArray(value) && value.length <= 50
        && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 240);
      const validCandidateConversations = (value) => Array.isArray(value) && value.length <= 50
        && value.every((conversation) => conversation && typeof conversation === 'object'
          && !Array.isArray(conversation)
          && typeof conversation.id === 'string' && conversation.id.length > 0
          && conversation.id.length <= 240
          && typeof conversation.state === 'string' && conversation.state.length > 0
          && conversation.state.length <= 80
          && Number.isSafeInteger(Number(conversation.terminal_revision))
          && Number(conversation.terminal_revision) >= 0
          && Number.isSafeInteger(Number(conversation.row_version))
          && Number(conversation.row_version) >= 0);
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || typeof data.exact !== 'boolean' || typeof data.ambiguous !== 'boolean'
        || (data.exact && data.ambiguous) || typeof data.method !== 'string'
        || data.method.length < 1 || data.method.length > 120
        || !validIds(data.campaignIds) || !validIds(data.touchIds)
        || !validCandidateConversations(data.candidateConversations)
        || (data.exact && (!data.conversation || typeof data.conversation !== 'object'))
        || (!data.exact && data.conversation !== null)
        || (data.transmission !== null && typeof data.transmission !== 'object')) {
        throw new Error('Malformed Pursue CIM inbound resolution');
      }
      return data;
    },

    async readCimOutreachCounters() {
      const { data, error } = await client.rpc('pursue_cim_read_import_outreach_counters_v1');
      if (error) throw error;
      const counts = {};
      for (const key of ['ownerDecisions', 'enrollments', 'campaigns', 'touches',
        'transmissions', 'memberships', 'crmOutbound', 'outbox',
        'providerAuthorizations', 'providerPending', 'providerSeamEntries']) {
        const value = typeof data?.[key] === 'string' ? Number(data[key]) : data?.[key];
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new Error(`Malformed CIM outreach counter: ${key}`);
        }
        counts[key] = value;
      }
      return counts;
    },

    async readPursueCimOperationsSnapshot({ now, limit = 100 } = {}) {
      if (typeof now !== 'string' || !Number.isFinite(Date.parse(now))
        || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('Invalid Pursue CIM operations snapshot request');
      }
      const { data, error } = await client.rpc('pursue_cim_read_operations_snapshot_v1', {
        p_now: new Date(now).toISOString(), p_limit: limit,
      });
      if (error) throw error;
      const countObject = (value, field) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).length > 100
          || Object.values(value).some((item) => {
            const normalized = typeof item === 'string' ? Number(item) : item;
            return !Number.isSafeInteger(normalized) || normalized < 0;
          })) throw new Error(`Malformed Pursue CIM operations snapshot: ${field}`);
      };
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || !data.counts || !data.stateCounts || !data.reasonCounts
        || !data.providerPending || !data.activations || !data.legacy
        || !data.boundary || !data.invariants || !data.pause
        || !Array.isArray(data.shadowCandidates) || data.shadowCandidates.length > limit
        || typeof data.pause.paused !== 'boolean'
        || typeof data.pause.source !== 'string') {
        throw new Error('Malformed Pursue CIM operations snapshot');
      }
      countObject(data.counts, 'counts');
      for (const [key, value] of Object.entries(data.stateCounts)) countObject(value, `stateCounts.${key}`);
      for (const [key, value] of Object.entries(data.reasonCounts)) countObject(value, `reasonCounts.${key}`);
      for (const [key, value] of Object.entries(data.invariants)) {
        const normalized = typeof value === 'string' ? Number(value) : value;
        if (!Number.isSafeInteger(normalized) || normalized < 0) {
          throw new Error(`Malformed Pursue CIM operations snapshot: invariants.${key}`);
        }
      }
      return data;
    },

    async applyPursueCimAutomaticContainment(command) {
      const { data, error } = await client.rpc('pursue_cim_apply_automatic_containment_v1', {
        p_command: command,
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data, ['applied', 'replay'], [], {
        extraFields: ['paused', 'withdrawnActivations', 'withdrawnAuthorizations'],
        requireOutcome: true,
      });
      if (result.paused !== true
        || !Number.isSafeInteger(Number(result.withdrawnActivations))
        || Number(result.withdrawnActivations) < 0
        || !Number.isSafeInteger(Number(result.withdrawnAuthorizations))
        || Number(result.withdrawnAuthorizations) < 0) {
        throw new Error('Malformed Pursue CIM containment result');
      }
      return { ...result,
        withdrawnActivations: Number(result.withdrawnActivations),
        withdrawnAuthorizations: Number(result.withdrawnAuthorizations) };
    },

    async recordCimProviderBoundaryRejection(command) {
      const { data, error } = await client.rpc('pursue_cim_record_boundary_rejection_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data, ['applied', 'replay'], [], {
        requireOutcome: true,
      });
    },

    async listCimSafetyEvents({ safetyRunId }) {
      const runId = String(safetyRunId || '').trim();
      if (!runId || runId.length > 240 || runId !== safetyRunId) {
        throw new Error('Invalid CIM safety run identity');
      }
      const { data, error } = await client.from('deal_hunter_cim_safety_events')
        .select('*').eq('safety_run_id', runId).order('created_at').order('id').limit(10001);
      if (error) throw error;
      if (!Array.isArray(data) || data.length > 10000) {
        throw new Error('CIM safety run exceeds the bounded read.');
      }
      return data;
    },

    // Read-only evidence the final gate dates a campaign's source truth by (SQLite parity).
    async readCimCampaignSourceChangeEvidence({ opportunityId, evidenceIds = [],
      removedAfter } = {}) {
      const id = String(opportunityId || '');
      const after = Date.parse(removedAfter ?? '');
      if (!id || id.length > 200 || id.trim() !== id || !Number.isFinite(after)
        || !Array.isArray(evidenceIds)
        || evidenceIds.length > 500
        || evidenceIds.some((value) => typeof value !== 'string' || !value || value.length > 240)) {
        throw new Error('Invalid CIM source evidence identities');
      }
      const ids = [...new Set(evidenceIds)];
      let evidence = [];
      if (ids.length) {
        const { data, error } = await client.from('deal_hunter_freshness_evidence')
          .select('id, accepted_at').in('id', ids);
        if (error) throw error;
        evidence = Array.isArray(data) ? data : [];
      }
      const { data: removals, error } = await client.from('deal_hunter_cim_safety_events')
        .select('id, source_type, source_run_id, created_at').eq('opportunity_id', id)
        .like('event_type', 'source-record-removed#%')
        .gt('created_at', new Date(after).toISOString())
        .order('created_at', { ascending: false }).order('id').limit(1001);
      if (error) throw error;
      if (!Array.isArray(removals) || removals.length > 1000) {
        throw new Error('CIM source removals exceed the bounded read.');
      }
      return { evidence, removals };
    },

    async appendCimSafetyEvents(run) {
      const { data, error } = await client.rpc('pursue_cim_append_safety_events_v1', {
        p_run: run,
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || typeof data.conflict !== 'boolean') {
        throw new Error('Malformed Pursue CIM safety emission result');
      }
      const result = { conflict: data.conflict };
      for (const key of ['emitted', 'existing']) {
        const value = typeof data[key] === 'string' ? Number(data[key]) : data[key];
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new Error(`Malformed Pursue CIM safety emission result: ${key}`);
        }
        result[key] = value;
      }
      return result;
    },

    async recordOwnerDecision(command) {
      if (command?.action === 'pass' && String(command.submissionId || '').trim()) {
        throw new CrmSupersessionUnavailableError();
      }
      const { expectedScoreFingerprint, ...decision } = command;
      // The RPC can't compare the score, so a re-score that lands between this read and the RPC is
      // approved unseen. A click already recorded goes on to the RPC, which answers with its replay.
      if (expectedScoreFingerprint !== undefined) {
        const [recorded, score] = await Promise.all([
          client.from('deal_hunter_owner_decision_events').select('id')
            .eq('idempotency_key', decision.idempotencyKey).maybeSingle(),
          client.from('deal_hunter_opportunity_scores').select('score_fingerprint')
            .eq('opportunity_id', decision.opportunityId).maybeSingle()]);
        if (recorded.error) throw recorded.error;
        if (score.error) throw score.error;
        if (!recorded.data && expectedScoreFingerprint !== (score.data?.score_fingerprint ?? '')) {
          return { applied: false, replay: false, conflict: true, reason: 'score-changed',
            decision: null, enrollment: null };
        }
      }
      const { data, error } = await client.rpc('pursue_cim_record_owner_decision_v1', {
        p_command: decision,
      });
      if (error) {
        if (/FL01_STALE_REVIEW/.test(error.message || '')) {
          const stale = new Error('Freshness changed since this opportunity was shown. Reload before acting.');
          stale.code = 'DEAL_HUNTER_FRESHNESS_STALE'; stale.status = 409; throw stale;
        }
        throw error;
      }
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], ['decision', 'enrollment'],
        { requiredRows: { decision: ['applied', 'replay'] }, extraFields: ['reason', 'passResult'] });
    },

    /** Automatic Pursue through the owner-decision writer under the same lock (see the RPC). */
    async recordAutoPursueDecision(command, guard = {}) {
      const { data, error } = await client.rpc('pursue_cim_record_auto_pursue_decision_v1', {
        p_command: command,
        p_guard: { since: guard.since, until: guard.until, dailyCap: guard.dailyCap },
      });
      if (error) {
        if (/FL01_STALE_REVIEW/.test(error.message || '')) {
          const stale = new Error('Freshness changed since this opportunity was shown. Reload before acting.');
          stale.code = 'DEAL_HUNTER_FRESHNESS_STALE'; stale.status = 409; throw stale;
        }
        throw error;
      }
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], ['decision', 'enrollment'],
        { requiredRows: { decision: ['applied', 'replay'] }, extraFields: ['reason', 'passResult'] });
    },

    async materializePursuitCampaign(command) {
      const { data, error } = await client.rpc('pursue_cim_materialize_campaign_v2', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'existing', 'actionRequired'], ['campaign', 'initialTouch'],
        { requiredRows: { campaign: ['applied', 'existing'],
          initialTouch: ['applied', 'existing'] } });
    },

    async prepareCimTransmission(command) {
      const { data, error } = await client.rpc('pursue_cim_prepare_transmission_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['prepared', 'existing', 'payloadConflict', 'terminal'], ['transmission'],
        { requiredRows: { transmission: ['prepared', 'existing'] } });
    },

    async prepareReservedCimFollowUp(command) {
      const { data, error } = await client.rpc('pursue_cim_prepare_reserved_followup_v1', {
        p_command: command,
      });
      if (error) throw error;
      const allowedReasons = new Set([null, 'daily_capacity', 'recipient_capacity',
        'campaign_capacity', 'claim_expired', 'recipient_authority_changed',
        'recipient_suppressed', 'reply_received', 'terminal_authority_changed',
        'capability_inactive', 'claim_expiry_invalid', 'reservation_renewal_required',
        'preparation_generation_invalid', 'payload_conflict']);
      if (!allowedReasons.has(data?.blockedReason ?? null)) {
        throw new Error('Malformed Pursue CIM follow-up reservation result');
      }
      return normalizePursueCimRpcResult(data,
        ['prepared', 'existing', 'capacityDeferred', 'payloadConflict', 'terminal'],
        ['transmission', 'reservation'], {
          requiredRows: { transmission: ['prepared', 'existing'],
            reservation: ['prepared', 'existing'] },
          extraFields: ['blockedReason'],
        });
    },

    async renewReservedCimFollowUp(command) {
      const { data, error } = await client.rpc('pursue_cim_renew_reserved_followup_v1', {
        p_command: command,
      });
      if (error) throw error;
      const allowedReasons = new Set([null, 'daily_capacity', 'recipient_capacity',
        'campaign_capacity', 'renewal_authority_changed', 'renewal_not_permitted']);
      if (!allowedReasons.has(data?.blockedReason ?? null)) {
        throw new Error('Malformed Pursue CIM follow-up renewal result');
      }
      return normalizePursueCimRpcResult(data,
        ['renewed', 'existing', 'capacityDeferred', 'terminal'],
        ['transmission', 'reservation'], {
          requiredRows: { transmission: ['renewed', 'existing'],
            reservation: ['renewed', 'existing'] },
          extraFields: ['blockedReason'],
        });
    },

    async issueCimLiveProviderAuthorization(command) {
      const { data, error } = await client.rpc('pursue_cim_issue_live_authorization_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (data?.blockedReason !== null && !['authorization_exists',
        'capability_inactive', 'transmission_invalid',
        'recipient_authority_changed'].includes(data?.blockedReason)) {
        throw new Error('Malformed Pursue CIM authorization result');
      }
      return normalizePursueCimRpcResult(data,
        ['issued', 'replay', 'conflict'], ['authorization'],
        { requiredRows: { authorization: ['issued', 'replay'] },
          extraFields: ['blockedReason'] });
    },

    async readCimFinalGateContext(command) {
      const { data, error } = await client.rpc('pursue_cim_read_final_gate_context_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (data === null) return null;
      if (!data || typeof data !== 'object' || !data.transmission
        || !Array.isArray(data.members)) throw new Error('Malformed Pursue CIM final-gate context');
      return data;
    },

    async authorizeCimProviderPending(command) {
      const { data, error } = await client.rpc('pursue_cim_authorize_provider_pending_v1', {
        p_command: command,
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data, ['authorized'], ['transmission'],
        { requiredRows: { transmission: ['authorized'] },
          extraFields: ['blockedReason', 'boundaryNonceDigest'] });
      if (result.authorized !== (result.blockedReason === null)
        || (result.authorized && (result.boundaryNonceDigest !== command.boundaryNonceDigest
          || result.transmission?.state !== 'provider-pending'))
        || (!result.authorized && result.boundaryNonceDigest !== null)) {
        throw new Error('Malformed Pursue CIM provider-pending result');
      }
      return result;
    },

    async enterCimProviderSeam(command) {
      const { data, error } = await client.rpc('pursue_cim_enter_provider_seam_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['entered', 'alreadyEntered', 'unauthorized'], [], { requireOutcome: true });
    },

    async finalizeCimTransmission(command) {
      const { data, error } = await client.rpc('pursue_cim_finalize_with_cadence_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'existing', 'conflict'], ['transmission', 'nextTouch'],
        { requiredRows: { transmission: ['applied', 'existing'] } });
    },

    /** Ruling D: a quota-refused or never-attempted Gmail send returns its touches to scheduled. */
    async releaseCimProviderPendingUnsent(command) {
      const { data, error } = await client.rpc('deal_hunter_pursue_release_unsent_v1', {
        p_command: validateCimProviderRelease(command),
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data, ['applied', 'replay', 'conflict'],
        ['transmission'], { requiredRows: { transmission: ['applied', 'replay'] },
          extraFields: ['touches'] });
      if (!Array.isArray(result.touches)
        || result.touches.some((touch) => !touch || typeof touch.id !== 'string')) {
        throw new Error('Malformed Pursue CIM provider release result');
      }
      return { ...result, touches: result.touches.map((touch) => ({ ...touch,
        row_version: Number(touch.row_version) })) };
    },

    async reconcileCimTransmission(command) {
      const { data, error } = await client.rpc('pursue_cim_reconcile_with_cadence_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'unchanged', 'conflict'], ['transmission', 'nextTouch'],
        { requiredRows: { transmission: ['applied', 'unchanged'] } });
    },

    async readCimCadenceContext(command) {
      const { data, error } = await client.rpc('pursue_cim_read_cadence_context_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (data === null) return null;
      if (!data || typeof data !== 'object' || !data.transmission
        || !Array.isArray(data.members)) throw new Error('Malformed Pursue CIM cadence context');
      return data;
    },

    async withdrawCimLiveProviderAuthorization(command) {
      const { data, error } = await client.rpc('pursue_cim_withdraw_live_authorization_v1', {
        p_command: command,
      });
      if (error) throw error;
      return normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], ['authorization'],
        { requiredRows: { authorization: ['applied', 'replay'] } });
    },

    async appendCimTerminalEvent(command) {
      const { data, error } = await client.rpc('pursue_cim_append_terminal_event_v1', {
        p_command: command,
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], [],
        { extraFields: ['cancelledTouchIds', 'campaignRevision', 'conversationRevision'] });
      if (!Array.isArray(result.cancelledTouchIds)
        || result.cancelledTouchIds.some((value) => typeof value !== 'string')) {
        throw new Error('Malformed Pursue CIM terminal result');
      }
      for (const key of ['campaignRevision', 'conversationRevision']) {
        if (result[key] === null) continue;
        const number = typeof result[key] === 'string' ? Number(result[key]) : result[key];
        if (!Number.isSafeInteger(number) || number < 0) {
          throw new Error(`Malformed Pursue CIM terminal result: ${key}`);
        }
        result[key] = number;
      }
      return result;
    },

    async convergeCimTerminalAuthority(command) {
      const { data, error } = await client.rpc('pursue_cim_converge_terminal_authority_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || typeof data.applied !== 'boolean' || !Array.isArray(data.outcomes)
        || data.outcomes.length > 50
        || data.outcomes.some((outcome) => !outcome || typeof outcome !== 'object'
          || typeof outcome.campaignId !== 'string' || typeof outcome.eventId !== 'string'
          || typeof outcome.reasonCode !== 'string' || typeof outcome.applied !== 'boolean'
          || typeof outcome.replay !== 'boolean' || typeof outcome.conflict !== 'boolean')) {
        throw new Error('Malformed Pursue CIM terminal convergence result');
      }
      return data;
    },

    async appendCimAmbiguousReplyReview(commands) {
      const { data, error } = await client.rpc('pursue_cim_append_ambiguous_reply_review_v1', {
        p_commands: commands,
      });
      if (error) throw error;
      const result = normalizePursueCimRpcResult(data,
        ['applied', 'replay', 'conflict'], [],
        { extraFields: ['conversationIds', 'cancelledTouchIds'] });
      const validIds = (value) => Array.isArray(value) && value.length <= 50
        && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= 240);
      if (!validIds(result.conversationIds) || !validIds(result.cancelledTouchIds)) {
        throw new Error('Malformed Pursue CIM ambiguous reply containment result');
      }
      return result;
    },

    async consumeCimSafetyEvents(command) {
      const { data, error } = await client.rpc('pursue_cim_consume_safety_events_v1', {
        p_command: command,
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('Malformed Pursue CIM safety consumption result');
      }
      const result = {};
      for (const key of ['stopped', 'reviewRequired', 'noOp', 'pending']) {
        const number = typeof data[key] === 'string' ? Number(data[key]) : data[key];
        if (!Number.isSafeInteger(number) || number < 0) {
          throw new Error(`Malformed Pursue CIM safety consumption result: ${key}`);
        }
        result[key] = number;
      }
      return result;
    },

    async getCrmSubmissionSupersessionContext(submissionId) {
      const requestedSubmissionId = String(submissionId || '').trim();
      const authority = await this.readDealHunterCrmMatchAuthority();
      if (!authority.complete) throw incompleteDealHunterCrmMatchAuthorityError();
      const relations = authority.supersessions.filter((relation) =>
        relation.survivorSubmissionId === requestedSubmissionId
        || relation.supersededSubmissionId === requestedSubmissionId);
      const loser = relations.find((relation) => relation.supersededSubmissionId === requestedSubmissionId);
      if (loser) return {
        requestedSubmissionId, canonicalSubmissionId: loser.survivorSubmissionId,
        opportunityId: loser.opportunityId, isSuperseded: true, relation: loser,
        supersededSubmissions: [], historySubmissionIds: [loser.survivorSubmissionId, requestedSubmissionId],
      };
      const survivors = relations.filter((relation) => relation.survivorSubmissionId === requestedSubmissionId);
      return {
        requestedSubmissionId, canonicalSubmissionId: requestedSubmissionId,
        opportunityId: survivors[0]?.opportunityId || null, isSuperseded: false,
        relation: null, supersededSubmissions: survivors,
        historySubmissionIds: [requestedSubmissionId, ...survivors.map((relation) => relation.supersededSubmissionId)],
      };
    },

    async listActiveCrmSubmissionSupersessions({ submissionIds = [], opportunityIds = [], limit = 5000 } = {}) {
      const authority = await this.readDealHunterCrmMatchAuthority();
      if (!authority.complete) throw incompleteDealHunterCrmMatchAuthorityError();
      const submissions = new Set(normalizeList(submissionIds));
      const opportunities = new Set(normalizeList(opportunityIds));
      const max = Math.max(1, Math.min(Number(limit) || 5000, 5000));
      return authority.supersessions.filter((relation) =>
        (!submissions.size || submissions.has(relation.survivorSubmissionId)
          || submissions.has(relation.supersededSubmissionId))
        && (!opportunities.size || opportunities.has(relation.opportunityId)))
        .sort((a, b) => a.opportunityId.localeCompare(b.opportunityId)
          || a.survivorSubmissionId.localeCompare(b.survivorSubmissionId)
          || a.supersededSubmissionId.localeCompare(b.supersededSubmissionId)
          || a.id.localeCompare(b.id))
        .slice(0, max);
    },

    async assertCrmSubmissionWritable(submissionId) {
      const context = await this.getCrmSubmissionSupersessionContext(submissionId);
      if (context.isSuperseded) throw new CrmSubmissionSupersededError({
        submissionId: context.requestedSubmissionId,
        survivorSubmissionId: context.canonicalSubmissionId,
        opportunityId: context.opportunityId,
      });
      return context;
    },

    async auditCrmSubmissionSupersessions() {
      throw new CrmSupersessionUnavailableError();
    },

    async createApplicationBackup() {
      throw new Error('Application-managed backups are only available for SQLite storage. Use Supabase managed backups for this provider.');
    },

    async checkHealth() {
      const { error } = await client.from('contact_submissions').select('id').limit(1);
      if (error) {
        throw error;
      }
      return { ok: true };
    },

    async mutateWithCrmActivity({ operation, payload, activity }) {
      const communicationsOperations = new Set([
        'insert_crm_communication',
        'assign_crm_communication',
        'archive_submission',
        'upsert_deal_hunter_cim_request',
        'finalize_deal_hunter_cim_request_claim',
        'dismiss_deal_hunter_opportunity',
      ]);
      const lifecycleSubmissionFields = [
        'archived_at', 'archived_by', 'archive_reason', 'archive_note', 'archive_communication_id',
        'restored_at', 'restored_by',
      ];
      const usesLifecycleSubmissionFields = operation === 'update_submission'
        && lifecycleSubmissionFields.some((field) => Object.hasOwn(payload?.values || {}, field));
      const isSubmissionInsert = operation === 'insert_submission';
      const isRestore = operation === 'restore_submission';
      const rpcName = isRestore ? 'restore_archived_submission_with_crm_activity' : isSubmissionInsert
        ? 'insert_submission_with_crm_activity'
        : communicationsOperations.has(operation) || usesLifecycleSubmissionFields
          ? 'mutate_communications_with_crm_activity'
          : 'mutate_with_crm_activity';
      const rpcPayload = isSubmissionInsert || isRestore
        ? { p_payload: payload || {}, p_activity: activity }
        : { p_operation: operation, p_payload: payload || {}, p_activity: activity };
      const { data, error } = await client.rpc(rpcName, rpcPayload);

      if (error) {
        throw error;
      }

      return normalizeAtomicMutationResult(operation, data);
    },

    async insertSubmission(submission) {
      const { data, error } = await client.from('contact_submissions').insert(submission).select().single();

      if (error) {
        throw error;
      }

      return normalizeSubmissionRow(data);
    },

    async updateSubmission(id, values) {
      const { data, error } = await client.from('contact_submissions').update(values).eq('id', id).select().single();

      if (error) {
        throw error;
      }

      return normalizeSubmissionRow(data);
    },

    async updateSubmissionIfCurrent(id, expectedUpdatedAt, values) {
      const { data, error } = await client
        .from('contact_submissions')
        .update(values)
        .eq('id', id)
        .eq('updated_at', expectedUpdatedAt)
        .select()
        .maybeSingle();

      if (error) {
        throw error;
      }

      return data ? normalizeSubmissionRow(data) : null;
    },

    async getSubmission(id) {
      const { data, error } = await client.from('contact_submissions').select('*').eq('id', id).single();

      if (error) {
        return null;
      }

      return normalizeSubmissionRow(data);
    },

    async getSubmissionStrict(id) {
      const { data, error } = await client.from('contact_submissions').select('*').eq('id', id).maybeSingle();

      if (error) {
        throw error;
      }

      return data ? normalizeSubmissionRow(data) : null;
    },

    async deleteSubmission(id, { deletedAt = '' } = {}) {
      const effectiveDeletedAt = deletedAt || new Date().toISOString();
      const { data, error } = await client.rpc('delete_crm_submission_lifecycle', {
        p_submission_id: id,
        p_deleted_at: effectiveDeletedAt,
      });
      if (error) {
        if (/CIM transmission is in progress/i.test(error.message || '')) {
          const conflict = new Error(error.message);
          conflict.code = 'CIM_SEND_IN_PROGRESS';
          conflict.status = 409;
          throw conflict;
        }
        throw error;
      }
      return data ? normalizeSubmissionRow(data) : null;
    },

    async getSubmissionByContactEmail(email) {
      const normalizedEmail = String(email || '').trim().toLowerCase();

      if (!normalizedEmail) {
        return null;
      }

      const { data, error } = await client
        .from('contact_submissions')
        .select('*')
        .or(`email.eq.${normalizedEmail},broker_email.eq.${normalizedEmail},seller_email.eq.${normalizedEmail}`)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        return null;
      }

      return data ? normalizeSubmissionRow(data) : null;
    },

    async listSubmissionsByContactEmail(email, { limit = 25, openOnly = false } = {}) {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      if (!normalizedEmail) return [];
      const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 250));
      const { data, error } = await client.rpc('list_submissions_by_contact_email', {
        p_email: normalizedEmail,
        p_limit: safeLimit,
        p_open_only: Boolean(openOnly),
      });
      if (error) throw error;
      return Array.isArray(data) ? data.map(normalizeSubmissionRow) : [];
    },

    async getSubmissionByBusinessWebsite(websiteUrl) {
      const normalizedUrl = String(websiteUrl || '').trim().toLowerCase();
      const websiteIdentity = canonicalWebsiteIdentity(websiteUrl);

      if (!normalizedUrl || !websiteIdentity) {
        return null;
      }

      const { data, error } = await client
        .from('contact_submissions')
        .select('*')
        .ilike('business_website', normalizedUrl)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        return null;
      }

      if (data) {
        return normalizeSubmissionRow(data);
      }

      const pageSize = 1000;

      for (let from = 0; from < 10000; from += pageSize) {
        const { data: rows, error: listError } = await client
          .from('contact_submissions')
          .select('*')
          .not('business_website', 'is', null)
          .neq('business_website', '')
          .order('created_at', { ascending: false })
          .range(from, from + pageSize - 1);

        if (listError) {
          return null;
        }

        const matchedRow = (rows || []).find((row) => canonicalWebsiteIdentity(row.business_website) === websiteIdentity);

        if (matchedRow) {
          return normalizeSubmissionRow(matchedRow);
        }

        if (!rows || rows.length < pageSize) {
          break;
        }
      }

      return null;
    },

    async getSubmissionByListingUrl(listingUrl) {
      const normalizedUrl = String(listingUrl || '').trim().toLowerCase();
      const listingIdentity = canonicalListingIdentity(listingUrl);

      if (!normalizedUrl || !listingIdentity) {
        return null;
      }

      const { data, error } = await client
        .from('contact_submissions')
        .select('*')
        .ilike('listing_url', normalizedUrl)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        return null;
      }

      if (data) {
        return normalizeSubmissionRow(data);
      }

      const pageSize = 1000;

      for (let from = 0; from < 10000; from += pageSize) {
        const { data: rows, error: listError } = await client
          .from('contact_submissions')
          .select('*')
          .not('listing_url', 'is', null)
          .neq('listing_url', '')
          .order('created_at', { ascending: false })
          .range(from, from + pageSize - 1);

        if (listError) {
          return null;
        }

        const matchedRow = (rows || []).find((row) => canonicalListingIdentity(row.listing_url) === listingIdentity);

        if (matchedRow) {
          return normalizeSubmissionRow(matchedRow);
        }

        if (!rows || rows.length < pageSize) {
          break;
        }
      }

      return null;
    },

    async listSubmissions({ limit = 50, page = 1, search = '', status = 'all', createdAfter = '', sort = 'created_at', direction = 'desc' } = {}) {
      const requestedLimit = Number(limit);
      const requestedPage = Number(page);
      const safeLimit = Number.isFinite(requestedLimit)
        ? Math.max(1, Math.min(Math.trunc(requestedLimit), 5000))
        : 50;
      const safePage = Number.isFinite(requestedPage)
        ? Math.max(1, Math.min(Math.trunc(requestedPage), 1_000_000))
        : 1;
      const sortColumns = new Set(['created_at', 'updated_at', 'company', 'next_action_at', 'priority', 'status', 'deal_score', 'listing_date']);
      const sortColumn = sortColumns.has(sort) ? sort : 'created_at';
      const safeDirection = String(direction).toLowerCase() === 'asc' ? 'asc' : 'desc';
      const { data, error } = await client.rpc('list_submissions_page', {
        p_limit: safeLimit,
        p_page: safePage,
        p_search: String(search || '').trim(),
        p_status: status && status !== 'all' ? String(status) : '',
        p_created_after: String(createdAfter || ''),
        p_sort: sortColumn,
        p_direction: safeDirection,
      });

      if (error) {
        throw error;
      }

      return {
        rows: (data?.rows || []).map(normalizeSubmissionRow),
        total: Number(data?.total || 0),
      };
    },

    async listHistoricalSubmissionsForAdminExport() {
      const { data, error } = await client.rpc('list_submissions_page', {
        p_limit: 5000,
        p_page: 1,
        p_search: '',
        p_status: '',
        p_created_after: '',
        p_sort: 'created_at',
        p_direction: 'desc',
      });

      if (error) {
        throw error;
      }

      return (data?.rows || []).map(normalizeSubmissionRow);
    },

    async listFollowUpSubmissions({
      page = 1, pageSize = 25, search = '', view = 'crm-actions', sort = 'urgency', direction = 'desc',
      now = '', todayStart = '', todayEnd = '',
    } = {}) {
      const safePage = normalizePage(page);
      const safePageSize = Math.max(1, Math.min(Number(pageSize) || 25, 100));
      const { data, error } = await client.rpc('list_follow_up_submissions_page', {
        p_limit: safePageSize,
        p_page: safePage,
        p_search: String(search || '').trim(),
        p_view: String(view || 'crm-actions'),
        p_sort: String(sort || 'urgency'),
        p_direction: String(direction || 'desc'),
        p_now: String(now || new Date().toISOString()),
        p_today_start: String(todayStart || now || new Date().toISOString()),
        p_today_end: String(todayEnd || now || new Date().toISOString()),
      });
      if (error) throw error;
      return {
        rows: (data?.rows || []).map(normalizeSubmissionRow),
        total: Number(data?.total || 0),
        page: safePage,
        pageSize: safePageSize,
      };
    },

    async getSummary() {
      const lastSevenDaysSince = new Date(Date.now() - 1000 * 60 * 60 * 24 * 7).toISOString();
      const nowIso = new Date().toISOString();

      const [
        totalQuery,
        lastSevenDaysQuery,
        dueTodayQuery,
        newCount,
        reviewCount,
        contactedCount,
        archivedCount,
        spamCount,
      ] = await Promise.all([
        client.from('contact_submissions').select('*', { count: 'exact', head: true }),
        client.from('contact_submissions').select('*', { count: 'exact', head: true }).gte('created_at', lastSevenDaysSince),
        client
          .from('contact_submissions')
          .select('*', { count: 'exact', head: true })
          .lte('next_action_at', nowIso)
          .not('status', 'in', "('archived','spam')"),
        countByStatus('new'),
        countByStatus('review'),
        countByStatus('contacted'),
        countByStatus('archived'),
        countByStatus('spam'),
      ]);

      if (totalQuery.error) {
        throw totalQuery.error;
      }

      if (lastSevenDaysQuery.error) {
        throw lastSevenDaysQuery.error;
      }

      if (dueTodayQuery.error) {
        throw dueTodayQuery.error;
      }

      return {
        total: totalQuery.count || 0,
        lastSevenDays: lastSevenDaysQuery.count || 0,
        dueToday: dueTodayQuery.count || 0,
        new: newCount,
        review: reviewCount,
        contacted: contactedCount,
        archived: archivedCount,
        spam: spamCount,
      };
    },

    async addRateLimitEvent(bucket, createdAt) {
      const retentionMs = Math.max(0, Number(config.protection?.rateLimitRetentionMs) || 0);

      if (retentionMs > 0) {
        const cutoffIso = new Date(Date.now() - retentionMs).toISOString();
        const { error: pruneError } = await client.from('contact_rate_limit_events').delete().lt('created_at', cutoffIso);

        if (pruneError) {
          throw pruneError;
        }
      }

      const { error } = await client.from('contact_rate_limit_events').insert({ bucket, created_at: createdAt });

      if (error) {
        throw error;
      }
    },

    async countRateLimitEvents(bucket, sinceIso) {
      const { count, error } = await client
        .from('contact_rate_limit_events')
        .select('*', { count: 'exact', head: true })
        .eq('bucket', bucket)
        .gte('created_at', sinceIso);

      if (error) {
        throw error;
      }

      return count || 0;
    },

    async insertAnalyticsEvent(event, retentionDays = 90) {
      const cutoffIso = new Date(Date.now() - Math.max(1, Number(retentionDays) || 90) * 86_400_000).toISOString();
      const { error: pruneError } = await client.from('analytics_events').delete().lt('created_at', cutoffIso);

      if (pruneError) throw pruneError;

      const { data, error } = await client.from('analytics_events').insert(event).select().single();

      if (error) throw error;
      return data;
    },

    async listAnalyticsEvents({ sinceIso = '', limit = 1000 } = {}) {
      let query = client
        .from('analytics_events')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 1000, 10000)));

      if (sinceIso) query = query.gte('created_at', sinceIso);
      const { data, error } = await query;

      if (error) throw error;
      return data || [];
    },

    async insertSecureUploadRequest(requestRecord) {
      const { data, error } = await client.from('secure_upload_requests').insert(requestRecord).select().single();

      if (error) {
        throw error;
      }

      return normalizeUploadRequestRow(data);
    },

    async updateSecureUploadRequest(id, values) {
      const { data, error } = await client
        .from('secure_upload_requests')
        .update(values)
        .eq('id', id)
        .select()
        .single();

      if (error) {
        throw error;
      }

      return normalizeUploadRequestRow(data);
    },

    async resetSecureUploadRequestIfUploading(id, values) {
      const { data, error } = await client
        .from('secure_upload_requests')
        .update(values)
        .eq('id', id)
        .eq('status', 'uploading')
        .select()
        .maybeSingle();

      if (error) {
        throw error;
      }

      return normalizeUploadRequestRow(data);
    },

    async claimSecureUploadRequest(id, values, options = {}) {
      const activeClaim = await client
        .from('secure_upload_requests')
        .update(values)
        .eq('id', id)
        .in('status', ['awaiting-documents', 'open', 'partially-received'])
        .select()
        .maybeSingle();

      if (activeClaim.error) {
        throw activeClaim.error;
      }

      if (activeClaim.data) {
        return normalizeUploadRequestRow(activeClaim.data);
      }

      if (!options.staleBefore) {
        return null;
      }

      const staleClaim = await client
        .from('secure_upload_requests')
        .update(values)
        .eq('id', id)
        .eq('status', 'uploading')
        .lte('updated_at', options.staleBefore)
        .select()
        .maybeSingle();

      if (staleClaim.error) {
        throw staleClaim.error;
      }

      return normalizeUploadRequestRow(staleClaim.data);
    },

    async getSecureUploadRequest(id) {
      const { data, error } = await client.from('secure_upload_requests').select('*').eq('id', id).single();

      if (error) {
        return null;
      }

      return normalizeUploadRequestRow(data);
    },

    async getLatestSecureUploadRequestForSubmission(submissionId) {
      const { data, error } = await client
        .from('secure_upload_requests')
        .select('*')
        .eq('submission_id', submissionId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        throw error;
      }

      return normalizeUploadRequestRow(data);
    },

    async listLatestSecureUploadRequestsForSubmissions(submissionIds = []) {
      const ids = normalizeList(submissionIds);

      if (ids.length === 0) {
        return [];
      }

      const { data, error } = await client
        .from('secure_upload_requests')
        .select('*')
        .in('submission_id', ids)
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeUploadRequestRow);
    },

    async insertSecureDocument(document) {
      const { data, error } = await client.from('secure_documents').insert(document).select().single();

      if (error) {
        throw error;
      }

      return data;
    },

    async deleteSecureDocument(id) {
      const { error } = await client.from('secure_documents').delete().eq('id', id);

      if (error) {
        throw error;
      }

      // Supabase invalidates recommendations in the related-record trigger so
      // the document mutation and invalidation cannot be separated by a crash.
    },

    async getSecureDocument(id) {
      const { data, error } = await client.from('secure_documents').select('*').eq('id', id).maybeSingle();

      if (error) {
        throw error;
      }

      return data || null;
    },

    async listSecureDocumentsByRequest(requestId) {
      const { data, error } = await client
        .from('secure_documents')
        .select('*')
        .eq('request_id', requestId)
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      return data || [];
    },

    async listSecureDocumentsForSubmission(submissionId) {
      const { data, error } = await client
        .from('secure_documents')
        .select('*')
        .eq('submission_id', submissionId)
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      return data || [];
    },

    async listSecureDocumentsForSubmissions(submissionIds = []) {
      const ids = normalizeList(submissionIds);

      if (ids.length === 0) {
        return [];
      }

      const { data, error } = await client
        .from('secure_documents')
        .select('*')
        .in('submission_id', ids)
        .order('created_at', { ascending: false });

      if (error) {
        throw error;
      }

      return data || [];
    },

    async insertEmailEvent(event) {
      if (event.event_key) {
        const { data, error } = await client
          .from('email_events')
          .upsert(event, { onConflict: 'event_key', ignoreDuplicates: true })
          .select()
          .maybeSingle();

        if (error) {
          throw error;
        }

        if (data) {
          return normalizeEmailEventRow(data);
        }

        const existing = await client.from('email_events').select('*').eq('event_key', event.event_key).maybeSingle();

        if (existing.error) {
          throw existing.error;
        }

        return normalizeEmailEventRow(existing.data);
      }

      const { data, error } = await client.from('email_events').insert(event).select().single();

      if (error) {
        throw error;
      }

      return normalizeEmailEventRow(data);
    },

    async listEmailEvents({ submissionId = '', recipientEmail = '', source = '', limit = 100 } = {}) {
      const safeLimit = Math.max(1, Math.min(limit, 500));
      let query = client
        .from('email_events')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (submissionId) {
        query = query.eq('submission_id', submissionId);
      }

      if (recipientEmail) {
        query = query.eq('recipient_email', String(recipientEmail).trim().toLowerCase());
      }

      if (source) {
        query = query.eq('source', String(source).trim());
      }

      const { data, error } = await query;

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeEmailEventRow);
    },

    async listCimStage2MetricEmailEvents({ limit = 10000 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 10000, 100000));
      const { data, error } = await client
        .from('email_events')
        .select('id,created_at,provider,event_type,message_id,provider_event_id,event_key,submission_id,communication_id,opportunity_id,source')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(safeLimit);
      if (error) throw error;
      return data || [];
    },

    async listEmailEventsForSubmissions(submissionIds = [], limit = 5000) {
      const ids = normalizeList(submissionIds);

      if (ids.length === 0) {
        return [];
      }

      const safeLimit = Math.max(1, Math.min(limit, 10000));
      const { data, error } = await client
        .from('email_events')
        .select('*')
        .in('submission_id', ids)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeEmailEventRow);
    },

    async listEmailEventsForRecipients(recipientEmails = [], limit = 5000) {
      const emails = normalizeList(recipientEmails).map((email) => email.toLowerCase());

      if (emails.length === 0) {
        return [];
      }

      const safeLimit = Math.max(1, Math.min(limit, 10000));
      const { data, error } = await client
        .from('email_events')
        .select('*')
        .in('recipient_email', emails)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeEmailEventRow);
    },

    async listEmailEventsByMessageIds(messageIds = [], limit = 5000) {
      const ids = normalizeList(messageIds);

      if (ids.length === 0) {
        return [];
      }

      const safeLimit = Math.max(1, Math.min(limit, 10000));
      const { data, error } = await client
        .from('email_events')
        .select('*')
        .in('message_id', ids)
        .order('created_at', { ascending: false })
        .limit(safeLimit);

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeEmailEventRow);
    },

    async getCrmCommunication(id) {
      if (!id) return null;
      const { data, error } = await client
        .from('crm_communications')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmCommunicationRow(data);
    },

    async getCrmCommunicationByProviderMessage(provider, messageId, direction = '') {
      if (!provider || !messageId) return null;
      let query = client
        .from('crm_communications')
        .select('*')
        .eq('provider', String(provider).trim())
        .eq('provider_message_id', String(messageId).trim())
        .order('occurred_at', { ascending: false })
        .limit(1);
      if (direction) query = query.eq('direction', String(direction).trim());
      const { data, error } = await query.maybeSingle();
      if (error) throw error;
      return normalizeCrmCommunicationRow(data);
    },

    async getCrmCommunicationBySourceEvent(provider, sourceEventId) {
      if (!provider || !sourceEventId) return null;
      const { data, error } = await client
        .from('crm_communications')
        .select('*')
        .eq('provider', String(provider).trim())
        .eq('source_event_id', String(sourceEventId).trim())
        .order('occurred_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmCommunicationRow(data);
    },

    async getCrmCommunicationByMessageId(messageId) {
      const normalizedMessageId = String(messageId || '').trim();
      if (!normalizedMessageId) return null;
      const { data, error } = await client
        .from('crm_communications')
        .select('*')
        .eq('message_id', normalizedMessageId)
        .order('occurred_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmCommunicationRow(data);
    },

    async insertCrmCommunication(communication = {}) {
      const payload = safeCrmCommunication(communication);
      const { data, error } = await client.from('crm_communications').insert(payload).select().single();
      if (!error) return normalizeCrmCommunicationRow(data);
      if (!isUniqueViolation(error)) throw error;

      if (payload.id) {
        const existing = await this.getCrmCommunication(payload.id);
        if (existing) return existing;
      }
      if (payload.idempotency_key) {
        const result = await client.from('crm_communications').select('*').eq('idempotency_key', payload.idempotency_key).maybeSingle();
        if (result.error) throw result.error;
        if (result.data) return normalizeCrmCommunicationRow(result.data);
      }
      if (payload.provider && payload.source_event_id) {
        const existing = await this.getCrmCommunicationBySourceEvent(payload.provider, payload.source_event_id);
        if (existing) return existing;
      }
      if (payload.provider && payload.provider_message_id) {
        const existing = await this.getCrmCommunicationByProviderMessage(payload.provider, payload.provider_message_id, payload.direction);
        if (existing) return existing;
      }
      throw error;
    },

    async updateCrmCommunication(id, values = {}) {
      const payload = safeCrmCommunication(values, { update: true });
      for (const immutableField of ['id', 'created_at', 'created_by']) delete payload[immutableField];
      if (Object.keys(payload).length === 0) return this.getCrmCommunication(id);
      const { data, error } = await client
        .from('crm_communications')
        .update(payload)
        .eq('id', id)
        .select()
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmCommunicationRow(data);
    },

    async createCrmEmailCommand({
      communication = {}, outbox = {}, activity = {}, expectedSubmissionVersion = '',
      manualTakeoverCimRequestId = '',
    } = {}) {
      const { data, error } = await client.rpc('create_crm_email_command', {
        p_communication: safeCrmCommunication(communication),
        p_outbox: outbox,
        p_activity: activity,
        p_expected_submission_version: expectedSubmissionVersion,
        p_manual_takeover_cim_request_id: manualTakeoverCimRequestId || null,
      });
      if (error) throw error;
      return {
        applied: Boolean(data?.applied),
        reason: data?.reason || '',
        communication: normalizeCrmCommunicationRow(data?.communication || null),
        outbox: normalizeCrmEmailOutboxRow(data?.outbox || null),
        submission: data?.submission ? normalizeSubmissionRow(data.submission) : null,
      };
    },

    async recordDealHunterManualFollowUpAmbiguity({
      requestId = '', submissionId = '', communicationId = '', idempotencyKey = '',
      actor = '', ambiguousAt = '', error: outcomeError = '',
    } = {}) {
      if (!requestId || !submissionId || !communicationId || !idempotencyKey || !actor
        || !Number.isFinite(Date.parse(ambiguousAt || ''))) return null;
      const [communicationResult, requestResult, submissionResult] = await Promise.all([
        client.from('crm_communications').select('*').eq('id', communicationId).maybeSingle(),
        client.from('deal_hunter_cim_requests').select('id, submission_id').eq('id', requestId).maybeSingle(),
        client.from('contact_submissions').select('id, updated_at').eq('id', submissionId).maybeSingle(),
      ]);
      if (communicationResult.error) throw communicationResult.error;
      if (requestResult.error) throw requestResult.error;
      if (submissionResult.error) throw submissionResult.error;
      const communication = communicationResult.data;
      if (!communication || !requestResult.data || !submissionResult.data
        || communication.cim_request_id !== requestId
        || communication.submission_id !== submissionId
        || requestResult.data.submission_id !== submissionId
        || communication.idempotency_key !== idempotencyKey
        || communication.delivery_state !== 'ambiguous'
        || !Number.isFinite(Date.parse(communication.delivery_state_at || ''))
        || new Date(communication.delivery_state_at).toISOString() !== new Date(ambiguousAt).toISOString()) return null;
      const proofId = createHash('sha256').update(`deal-hunter-manual-follow-up-ambiguity:${communicationId}`).digest('hex');
      const proof = {
        id: proofId,
        communication_id: communicationId,
        submission_id: submissionId,
        cim_request_id: requestId,
        idempotency_key: `${idempotencyKey}:ambiguity-proof`,
        client_request_key: `${proofId}:ambiguity-proof`,
        state: 'ambiguous',
        provider: communication.provider || null,
        provider_message_id: communication.provider_message_id || null,
        attempt_count: 1,
        ambiguous_at: ambiguousAt,
        expected_submission_version: submissionResult.data.updated_at,
        actor: String(actor).slice(0, 300),
        created_at: ambiguousAt,
        updated_at: ambiguousAt,
        metadata: { kind: 'deal-hunter-manual-follow-up-ambiguity-proof', error: String(outcomeError || '').slice(0, 500) },
      };
      const { data, error } = await client.from('crm_email_outbox').insert(proof).select().single();
      if (!error) return normalizeCrmEmailOutboxRow(data);
      if (error.code !== '23505') throw error;
      const duplicate = await client.from('crm_email_outbox').select('*').eq('communication_id', communicationId).maybeSingle();
      if (duplicate.error) throw duplicate.error;
      return duplicate.data?.state === 'ambiguous'
        && duplicate.data?.cim_request_id === requestId
        && duplicate.data?.submission_id === submissionId
        && duplicate.data?.idempotency_key === `${idempotencyKey}:ambiguity-proof`
        && Number.isFinite(Date.parse(duplicate.data?.ambiguous_at || ''))
        && new Date(duplicate.data.ambiguous_at).toISOString() === new Date(ambiguousAt).toISOString()
        ? normalizeCrmEmailOutboxRow(duplicate.data)
        : null;
    },

    async getCrmEmailOutbox(id) {
      if (!id) return null;
      const { data, error } = await client.from('crm_email_outbox').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return normalizeCrmEmailOutboxRow(data);
    },

    async getCrmEmailOutboxByClientRequestKey(clientRequestKey) {
      const normalizedKey = String(clientRequestKey || '').trim();
      if (!normalizedKey) return null;
      const { data, error } = await client
        .from('crm_email_outbox')
        .select('*')
        .eq('client_request_key', normalizedKey)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmEmailOutboxRow(data);
    },

    async getCrmEmailOutboxByProviderMessageId(providerMessageId) {
      const normalizedId = String(providerMessageId || '').trim();
      if (!normalizedId) return null;
      const { data, error } = await client
        .from('crm_email_outbox')
        .select('*')
        .eq('provider_message_id', normalizedId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmEmailOutboxRow(data);
    },

    async listCrmEmailOutbox({ submissionId = '', states = [], limit = 25 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 100));
      let query = client
        .from('crm_email_outbox')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(safeLimit);
      if (submissionId) query = query.eq('submission_id', String(submissionId).trim());
      const safeStates = normalizeList(states, 20);
      if (safeStates.length > 0) query = query.in('state', safeStates);
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map(normalizeCrmEmailOutboxRow);
    },

    async claimCrmEmailOutbox({ id = '', claimToken = '', claimedAt = '', claimExpiresAt = '' } = {}) {
      const { data, error } = await client.rpc('claim_crm_email_outbox', {
        p_id: id,
        p_claim_token: claimToken,
        p_claimed_at: claimedAt,
        p_claim_expires_at: claimExpiresAt,
      });
      if (error) throw error;
      return { claimed: Boolean(data?.claimed), outbox: normalizeCrmEmailOutboxRow(data?.outbox || null) };
    },

    async finishCrmEmailOutboxClaim(id, claimToken, values = {}) {
      const allowedFields = new Set([
        'state', 'provider', 'provider_message_id', 'next_attempt_at', 'accepted_at', 'failed_at',
        'ambiguous_at', 'last_error_category', 'last_error_message', 'updated_at', 'metadata',
      ]);
      const payload = Object.fromEntries(Object.entries(values).filter(([field]) => allowedFields.has(field)));
      const { data, error } = await client.rpc('finish_crm_email_outbox_claim', {
        p_id: id,
        p_claim_token: claimToken,
        p_values: payload,
      });
      if (error) throw error;
      return normalizeCrmEmailOutboxRow(data);
    },

    async countCrmEmailOutboxByStates(states = []) {
      const safeStates = normalizeList(states, 20);
      if (safeStates.length === 0) return 0;
      const { count, error } = await client
        .from('crm_email_outbox')
        .select('*', { count: 'exact', head: true })
        .in('state', safeStates);
      if (error) throw error;
      return Number(count || 0);
    },

    async countCrmFollowUpSends({ recipient = '', since = '' } = {}) {
      const normalizedRecipient = String(recipient || '').trim().toLowerCase();
      const { data, error } = await client.rpc('count_crm_follow_up_sends', {
        p_recipient: normalizedRecipient,
        p_since: since || null,
      });
      if (error) throw error;
      return Number(data || 0);
    },

    async getCrmFollowUpOperationalMetrics({ since = '' } = {}) {
      const windowStartedAt = String(since || '1970-01-01T00:00:00.000Z');
      const { data, error } = await client.rpc('get_crm_follow_up_operational_metrics', {
        p_since: windowStartedAt,
      });
      if (error) throw error;
      const count = (value) => Math.max(0, Math.floor(Number(value) || 0));
      const nullableNumber = (value) => (typeof value === 'number' || typeof value === 'string')
        && String(value).trim() !== ''
        && Number.isFinite(Number(value)) && Number(value) >= 0
        ? Number(value)
        : null;
      const countMap = (value) => Object.fromEntries(
        Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
          .map(([key, total]) => [String(key).slice(0, 80), count(total)]),
      );
      return {
        windowStartedAt,
        outbox: {
          queued: count(data?.outbox?.queued), sending: count(data?.outbox?.sending),
          accepted: count(data?.outbox?.accepted), ambiguous: count(data?.outbox?.ambiguous),
          retryableFailed: count(data?.outbox?.retryableFailed), permanentFailed: count(data?.outbox?.permanentFailed),
          cancelled: count(data?.outbox?.cancelled),
        },
        delivery: {
          delivered: count(data?.delivery?.delivered), delayed: count(data?.delivery?.delayed),
          bounced: count(data?.delivery?.bounced), complained: count(data?.delivery?.complained),
          failed: count(data?.delivery?.failed), replied: count(data?.delivery?.replied),
        },
        recommendations: {
          current: count(data?.recommendations?.current), accepted: count(data?.recommendations?.accepted),
          editedAndAccepted: count(data?.recommendations?.editedAndAccepted),
          dismissed: count(data?.recommendations?.dismissed), superseded: count(data?.recommendations?.superseded),
          failed: count(data?.recommendations?.failed), aiUsed: count(data?.recommendations?.aiUsed),
          aiFallback: count(data?.recommendations?.aiFallback),
        },
        ai: {
          fallbackReasons: countMap(data?.ai?.fallbackReasons),
          responseStates: countMap(data?.ai?.responseStates),
          latencyMs: {
            observed: count(data?.ai?.latencyMs?.observed),
            average: nullableNumber(data?.ai?.latencyMs?.average),
            minimum: nullableNumber(data?.ai?.latencyMs?.minimum),
            maximum: nullableNumber(data?.ai?.latencyMs?.maximum),
            total: nullableNumber(data?.ai?.latencyMs?.total),
          },
          tokens: {
            observed: count(data?.ai?.tokens?.observed),
            inputTotal: nullableNumber(data?.ai?.tokens?.inputTotal),
            outputTotal: nullableNumber(data?.ai?.tokens?.outputTotal),
            cachedTotal: nullableNumber(data?.ai?.tokens?.cachedTotal),
            reasoningTotal: nullableNumber(data?.ai?.tokens?.reasoningTotal),
          },
        },
        suppressions: { active: count(data?.suppressions?.active) },
      };
    },

    async insertCrmFollowUpRecommendation(recommendation = {}) {
      const { data, error } = await client
        .from('crm_follow_up_recommendations')
        .upsert(recommendation, {
          onConflict: 'submission_id,input_fingerprint,engine_version',
          ignoreDuplicates: true,
        })
        .select()
        .maybeSingle();
      if (error) throw error;
      if (data) return normalizeCrmFollowUpRecommendationRow(data);
      const existing = await client
        .from('crm_follow_up_recommendations')
        .select('*')
        .eq('submission_id', recommendation.submission_id)
        .eq('input_fingerprint', recommendation.input_fingerprint)
        .eq('engine_version', recommendation.engine_version)
        .maybeSingle();
      if (existing.error) throw existing.error;
      return normalizeCrmFollowUpRecommendationRow(existing.data);
    },

    async getCurrentCrmFollowUpRecommendation(submissionId) {
      const { data, error } = await client
        .from('crm_follow_up_recommendations')
        .select('*')
        .eq('submission_id', submissionId)
        .eq('status', 'current')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmFollowUpRecommendationRow(data);
    },

    async getCrmFollowUpRecommendation(id) {
      const { data, error } = await client
        .from('crm_follow_up_recommendations')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmFollowUpRecommendationRow(data);
    },

    async supersedeCrmFollowUpRecommendations(submissionId, supersededAt) {
      const { data, error } = await client
        .from('crm_follow_up_recommendations')
        .update({ status: 'superseded', superseded_at: supersededAt })
        .eq('submission_id', submissionId)
        .eq('status', 'current')
        .select('id');
      if (error) throw error;
      return data?.length || 0;
    },

    async updateCrmFollowUpRecommendation(id, values = {}) {
      const allowedFields = new Set(['status', 'acted_on_at', 'superseded_at', 'acted_on_by', 'outcome', 'metadata']);
      const payload = Object.fromEntries(Object.entries(values).filter(([field]) => allowedFields.has(field)));
      if (Object.keys(payload).length === 0) {
        const current = await client.from('crm_follow_up_recommendations').select('*').eq('id', id).maybeSingle();
        if (current.error) throw current.error;
        return normalizeCrmFollowUpRecommendationRow(current.data);
      }
      const { data, error } = await client
        .from('crm_follow_up_recommendations')
        .update(payload)
        .eq('id', id)
        .select()
        .maybeSingle();
      if (error) throw error;
      return normalizeCrmFollowUpRecommendationRow(data);
    },

    async getActiveEmailSuppression(email) {
      const normalizedEmail = String(email || '').trim().toLowerCase();
      if (!normalizedEmail) return null;
      const { data, error } = await client
        .from('email_suppressions')
        .select('*')
        .eq('normalized_email', normalizedEmail)
        .is('lifted_at', null)
        .maybeSingle();
      if (error) throw error;
      return normalizeEmailSuppressionRow(data);
    },

    async upsertEmailSuppression(suppression = {}) {
      const payload = {
        ...suppression,
        normalized_email: String(suppression.normalized_email || '').trim().toLowerCase(),
        lifted_at: null,
        lifted_by: null,
        lift_reason: null,
      };
      const { data, error } = await client
        .from('email_suppressions')
        .upsert(payload, { onConflict: 'normalized_email' })
        .select()
        .single();
      if (error) throw error;
      return normalizeEmailSuppressionRow(data);
    },

    async liftEmailSuppression(email, { liftedAt = '', liftedBy = '', liftReason = '' } = {}) {
      const { data, error } = await client
        .from('email_suppressions')
        .update({ lifted_at: liftedAt, lifted_by: liftedBy, lift_reason: liftReason })
        .eq('normalized_email', String(email || '').trim().toLowerCase())
        .is('lifted_at', null)
        .select()
        .maybeSingle();
      if (error) throw error;
      return normalizeEmailSuppressionRow(data);
    },

    async listCrmCommunications({
      submissionId = '', cimRequestId = '', dealKey = '', unassigned = false, direction = '',
      channels = [], deliveryStates = [], contentStates = [], search = '', before = '', page = 1, pageSize = 25,
    } = {}) {
      const safePage = normalizePage(page);
      const safePageSize = Math.max(1, Math.min(Number(pageSize) || 25, 100));
      const offset = before ? 0 : (safePage - 1) * safePageSize;
      let query = client
        .from('crm_communications')
        .select('*', { count: 'exact' })
        .order('occurred_at', { ascending: false })
        .order('id', { ascending: false })
        .range(offset, offset + safePageSize - 1);
      if (submissionId) query = query.eq('submission_id', submissionId);
      if (cimRequestId) query = query.eq('cim_request_id', cimRequestId);
      if (dealKey) query = query.eq('deal_key', dealKey);
      if (unassigned) query = query.is('submission_id', null);
      if (direction) query = query.eq('direction', direction);
      const safeChannels = normalizeList(channels, 20);
      const safeDeliveryStates = normalizeList(deliveryStates, 20);
      const safeContentStates = normalizeList(contentStates, 20);
      if (safeChannels.length > 0) query = query.in('channel', safeChannels);
      if (safeDeliveryStates.length > 0) query = query.in('delivery_state', safeDeliveryStates);
      if (safeContentStates.length > 0) query = query.in('content_state', safeContentStates);
      if (before) query = query.lt('occurred_at', before);
      const safeSearch = String(search || '').trim().toLowerCase().replace(/["\\(),]/g, ' ').slice(0, 500);
      if (safeSearch) {
        query = query.or([
          `subject.ilike."*${safeSearch}*"`,
          `from_address.ilike."*${safeSearch}*"`,
          `body_text.ilike."*${safeSearch}*"`,
          `deal_key.ilike."*${safeSearch}*"`,
        ].join(','));
      }
      const { data, error, count } = await query;
      if (error) throw error;
      return {
        rows: (data || []).map(normalizeCrmCommunicationRow),
        total: Number(count || 0),
        page: safePage,
        pageSize: safePageSize,
      };
    },

    async listCimStage2MetricCommunications({ limit = 10000, offset = 0 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 10000, 100000));
      const safeOffset = Math.max(0, Math.min(Number(offset) || 0, 100000));
      const { data, error } = await client
        .from('crm_communications')
        .select('id,submission_id,cim_request_id,opportunity_id,direction,kind,provider,provider_message_id,occurred_at,created_at,delivery_state,delivery_state_at')
        .eq('kind', 'deal-hunter-cim-request')
        .order('occurred_at', { ascending: false })
        .order('id', { ascending: false })
        .range(safeOffset, safeOffset + safeLimit - 1);
      if (error) throw error;
      return data || [];
    },

    async countCrmCommunications({
      submissionId = '', cimRequestId = '', unassigned = false, direction = '', contentStates = [], deliveryStates = [],
    } = {}) {
      let query = client.from('crm_communications').select('*', { count: 'exact', head: true });
      if (submissionId) query = query.eq('submission_id', submissionId);
      if (cimRequestId) query = query.eq('cim_request_id', cimRequestId);
      if (unassigned) query = query.is('submission_id', null);
      if (direction) query = query.eq('direction', direction);
      const safeContentStates = normalizeList(contentStates, 20);
      const safeDeliveryStates = normalizeList(deliveryStates, 20);
      if (safeContentStates.length > 0) query = query.in('content_state', safeContentStates);
      if (safeDeliveryStates.length > 0) query = query.in('delivery_state', safeDeliveryStates);
      const { count, error } = await query;
      if (error) throw error;
      return Number(count || 0);
    },

    async listCrmCommunicationsPendingIngestion({ dueBefore = '', limit = 25 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 25, 250));
      const { data, error } = await client
        .from('crm_communications')
        .select('*')
        .in('content_state', ['pending', 'failed'])
        .not('content_next_attempt_at', 'is', null)
        .lte('content_next_attempt_at', dueBefore || new Date().toISOString())
        .order('content_next_attempt_at', { ascending: true })
        .order('created_at', { ascending: true })
        .limit(safeLimit);
      if (error) throw error;
      return (data || []).map(normalizeCrmCommunicationRow);
    },

    async claimCrmCommunicationsPendingIngestion({
      dueBefore = '',
      limit = 25,
      leaseUntil = '',
      claimedBy = 'communications-ingestion',
    } = {}) {
      const dueAt = normalizeCanonicalUtcIso(
        String(dueBefore || new Date().toISOString()).trim(),
        'Communication ingestion due time',
      );
      const requestedLeaseUntil = leaseUntil || new Date(Date.parse(dueAt) + 5 * 60 * 1000).toISOString();
      const leaseAt = normalizeCanonicalUtcIso(String(requestedLeaseUntil).trim(), 'Communication ingestion lease expiry');
      if (Date.parse(leaseAt) <= Date.parse(dueAt)) {
        throw new Error('Communication ingestion lease expiry must be later than its due time.');
      }
      const { data, error } = await client.rpc('claim_crm_communications_pending_ingestion', {
        p_due_before: dueAt,
        p_lease_until: leaseAt,
        p_limit: Math.max(1, Math.min(Number(limit) || 25, 250)),
        p_claimed_by: String(claimedBy || 'communications-ingestion').trim().slice(0, 160)
          || 'communications-ingestion',
      });
      if (error) throw error;
      return Array.isArray(data) ? data.map(normalizeCrmCommunicationRow) : [];
    },

    async insertCrmActivityEvent(event) {
      const { data, error } = await client.from('crm_activity_events').insert(event).select().single();

      if (error) {
        throw error;
      }

      return normalizeCrmActivityEventRow(data);
    },

    async listCrmActivityEvents({ submissionId = '', eventTypes = [], limit = 200, before = '' } = {}) {
      let query = client
        .from('crm_activity_events')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 200, 500)));

      if (submissionId) {
        query = query.eq('submission_id', submissionId);
      }

      const safeTypes = normalizeList(eventTypes, 25);
      if (safeTypes.length > 0) {
        query = query.in('event_type', safeTypes);
      }

      if (before) {
        query = query.lt('created_at', before);
      }

      const { data, error } = await query;

      if (error) {
        throw error;
      }

      return (data || []).map(normalizeCrmActivityEventRow);
    },



    async listDealHunterSeenDeals({ limit = 100000 } = {}) {
      const safeLimit = Math.max(1, Math.min(limit, 100000));
      const rows = [];
      const pageSize = 1000;

      for (let from = 0; from < safeLimit; from += pageSize) {
        const to = Math.min(from + pageSize - 1, safeLimit - 1);
        const { data, error } = await client
          .from('deal_hunter_seen_deals')
          .select('*')
          .order('last_seen_at', { ascending: false })
          .range(from, to);

        if (error) {
          throw error;
        }

        rows.push(...(data || []));

        if (!data || data.length < pageSize) {
          break;
        }
      }

      return rows.map(normalizeDealHunterSeenDealRow);
    },

    async upsertDealHunterSeenDeals(records = []) {
      const safeRecords = Array.isArray(records) ? records.filter((record) => record?.id) : [];

      if (safeRecords.length === 0) {
        return [];
      }

      for (const chunk of chunkValues(safeRecords, 500)) {
        const { error } = await client.from('deal_hunter_seen_deals').upsert(chunk, { onConflict: 'id' });

        if (error) {
          throw error;
        }
      }

      return safeRecords;
    },

    async listDealHunterSourceFreshnessStates() {
      const { data, error } = await client.from('deal_hunter_source_freshness_state')
        .select('source_id,next_generation,accepted_generation,accepted_run_id,accepted_digest,accepted_at,projection_state')
        .order('source_id').limit(10001);
      if (error) throw error;
      if (!Array.isArray(data) || data.length > 10000) {
        throw new Error('Source freshness state exceeds the bounded read.');
      }
      return data;
    },

    async allocateDealHunterSourceGeneration({ sourceId, runId } = {}) {
      const source = String(sourceId || '').trim();
      const run = String(runId || '').trim();
      if (!source || source.length > 160 || !run || run.length > 200) {
        throw new Error('Freshness source and run identities must be bounded.');
      }
      const { data, error } = await client.rpc('allocate_deal_hunter_source_generation', {
        p_source_id: source, p_run_id: run,
      });
      if (error) throw error;
      return data;
    },

    async insertDealHunterDealOsImport(record) {
      const { freshnessRun, acceptedRowEvidence, ...importRecord } = record;
      const payload = {
        ...importRecord,
        expected_row_count: record.expected_row_count ?? null,
        records: Array.isArray(record.records) ? record.records : [],
        metadata: record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
          ? record.metadata
          : {},
      };
      if (freshnessRun) {
        if (freshnessRun.sourceId !== 'deal-os-export' || freshnessRun.runId !== record.id
          || !Number.isSafeInteger(freshnessRun.generation) || freshnessRun.generation < 1
          || !Array.isArray(acceptedRowEvidence) || acceptedRowEvidence.length !== Number(record.accepted_row_count)) {
          throw new Error('Deal OS freshness run does not match the accepted import rows.');
        }
        const { data, error } = await client.rpc('insert_deal_hunter_deal_os_import_freshness_v1', {
          p_import: payload,
          p_rows: acceptedRowEvidence,
          p_generation: freshnessRun.generation,
        });
        if (error) throw error;
        return normalizeDealHunterDealOsImportRow(data);
      }
      const { data, error } = await client.from('deal_hunter_deal_os_imports').insert(payload).select().single();
      if (error) throw error;
      return normalizeDealHunterDealOsImportRow(data);
    },

    async getLatestDealHunterDealOsImport() {
      const { data, error } = await client
        .from('deal_hunter_deal_os_imports')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterDealOsImportRow(data);
    },

    async getDealHunterDealOsImport(id) {
      const { data, error } = await client
        .from('deal_hunter_deal_os_imports')
        .select('*')
        .eq('id', String(id || '').trim())
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterDealOsImportRow(data);
    },

    async listDealHunterDealOsImports({ limit = 25 } = {}) {
      const { data, error } = await client
        .from('deal_hunter_deal_os_imports')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 25, 100)));
      if (error) throw error;
      return (data || []).map(normalizeDealHunterDealOsImportRow);
    },

    async insertDealHunterCimReviews(reviews = []) {
      const safeReviews = Array.isArray(reviews) ? reviews.filter((review) => review?.id && review?.deal_key) : [];
      if (safeReviews.length === 0) return [];
      const { data, error } = await client.from('deal_hunter_cim_reviews').insert(safeReviews).select();
      if (error) throw error;
      return data || [];
    },

    async listDealHunterCimReviews({ limit = 5000 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 5000, 100000));
      const { data, error } = await client.from('deal_hunter_cim_reviews').select('*').order('created_at', { ascending: false }).limit(safeLimit);
      if (error) throw error;
      return data || [];
    },

    async listCimStage2MetricReviews({ limit = 5000 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 5000, 100000));
      const { data, error } = await client.from('deal_hunter_cim_reviews')
        .select('id,created_at,deal_key,opportunity_id,decision,pass_reason,recipient_edited,score,actor,actor_role,automation_stage,snapshot_digest,evidence_version,rule_version,source_policy_version,source_policy_hash,source_ids,decision_at,review_source:metadata->>source,cohort_eligible:metadata->>stage2CohortEligible,response_outcome:metadata->>outcome')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(safeLimit);
      if (error) throw error;
      return (data || []).map((review) => ({
        ...review,
        metadata: {
          source: review.review_source || '',
          stage2CohortEligible: review.cohort_eligible === true || review.cohort_eligible === 'true',
          outcome: review.response_outcome || '',
        },
      }));
    },

    async getDealHunterAutomationSettings() {
      const { data, error } = await client.from('deal_hunter_automation_settings').select('*').eq('id', 'cim-initial-outreach').maybeSingle();
      if (error) throw error;
      return data;
    },

    async upsertDealHunterAutomationSettings(settings = {}) {
      const payload = {
        id: 'cim-initial-outreach',
        updated_at: settings.updated_at || new Date().toISOString(),
        paused: Boolean(settings.paused),
        updated_by: settings.updated_by || '',
        metadata: settings.metadata || {},
      };
      const { data, error } = await client.from('deal_hunter_automation_settings').upsert(payload, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return data;
    },

    async checkCimStage2Storage() {
      const checks = await Promise.all([
        client.from('deal_hunter_cim_stage2_activations').select('id', { head: true, count: 'exact' }),
        client.from('deal_hunter_cim_stage2_runs').select('id', { head: true, count: 'exact' }),
        client.from('deal_hunter_cim_stage2_decisions').select('id', { head: true, count: 'exact' }),
        client.from('deal_hunter_cim_reviews').select('opportunity_id,snapshot_digest,evidence_version,rule_version,source_policy_version,source_policy_hash,source_ids,actor_role,decision_at').limit(1),
      ]);
      const errors = checks.map((result) => result.error?.message || '').filter(Boolean);
      return { ok: errors.length === 0, errors: errors.map(() => 'Required Stage 2 storage is unavailable.') };
    },

    async getCurrentCimStage2Activation() {
      const { data, error } = await client.from('deal_hunter_cim_stage2_activations')
        .select('*').eq('status', 'current').order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return normalizeCimStage2ActivationRow(data);
    },

    async listCimStage2Activations({ limit = 50 } = {}) {
      const { data, error } = await client.from('deal_hunter_cim_stage2_activations')
        .select('*').order('created_at', { ascending: false }).limit(Math.max(1, Math.min(Number(limit) || 50, 500)));
      if (error) throw error;
      return (data || []).map(normalizeCimStage2ActivationRow);
    },

    async createCimStage2Activation(activation = {}) {
      const { data, error } = await client.rpc('create_cim_stage2_activation', {
        p_activation: { ...activation, status: 'current' },
      });
      if (error) throw error;
      return normalizeCimStage2ActivationRow(data);
    },

    async getCimStage2Run({ id = '', runKey = '' } = {}) {
      if (!id && !runKey) return null;
      let query = client.from('deal_hunter_cim_stage2_runs').select('*');
      query = id ? query.eq('id', id) : query.eq('run_key', runKey);
      const { data, error } = await query.limit(1).maybeSingle();
      if (error) throw error;
      return normalizeCimStage2RunRow(data);
    },

    async claimCimStage2Run(run = {}) {
      const payload = {
        ...run,
        updated_at: run.updated_at || run.created_at,
        activation_id: run.activation_id || null,
        blocked_counts: {},
        metadata: run.metadata || {},
      };
      const { data, error } = await client.from('deal_hunter_cim_stage2_runs').insert(payload).select().single();
      if (!error) return { claimed: true, run: normalizeCimStage2RunRow(data) };
      if (error.code !== '23505') throw error;
      return { claimed: false, run: await this.getCimStage2Run({ runKey: run.run_key }) };
    },

    async updateCimStage2Run(id, updates = {}) {
      const safe = {
        ...updates,
        activation_id: updates.activation_id || null,
        blocked_counts: updates.blocked_counts || {},
        metadata: updates.metadata || {},
      };
      const { data, error } = await client.from('deal_hunter_cim_stage2_runs').update(safe).eq('id', id).select().single();
      if (error) throw error;
      return normalizeCimStage2RunRow(data);
    },

    async listCimStage2Runs({ mode = '', policyHash = '', limit = 50 } = {}) {
      let query = client.from('deal_hunter_cim_stage2_runs').select('*').order('created_at', { ascending: false });
      if (mode) query = query.eq('mode', mode);
      if (policyHash) query = query.eq('policy_hash', policyHash);
      const { data, error } = await query.limit(Math.max(1, Math.min(Number(limit) || 50, 500)));
      if (error) throw error;
      return (data || []).map(normalizeCimStage2RunRow);
    },

    async insertCimStage2Decisions(decisions = []) {
      const safe = (Array.isArray(decisions) ? decisions : []).slice(0, 500).map((item) => ({
        ...item,
        updated_at: item.updated_at || item.created_at,
        activation_id: item.activation_id || null,
        reasons: item.reasons || [],
        metadata: item.metadata || {},
      }));
      if (safe.length === 0) return [];
      const { error } = await client.from('deal_hunter_cim_stage2_decisions').upsert(safe, {
        onConflict: 'run_id,opportunity_id,policy_hash', ignoreDuplicates: true,
      });
      if (error) throw error;
      return this.listCimStage2Decisions({ runId: safe[0].run_id, limit: 500 });
    },

    async getCimStage2Decision(id) {
      const { data, error } = await client.from('deal_hunter_cim_stage2_decisions').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return normalizeCimStage2DecisionRow(data);
    },

    async listCimStage2Decisions({ runId = '', opportunityId = '', state = '', limit = 100, offset = 0 } = {}) {
      let query = client.from('deal_hunter_cim_stage2_decisions').select('*').order('created_at', { ascending: false });
      if (runId) query = query.eq('run_id', runId);
      if (opportunityId) query = query.eq('opportunity_id', opportunityId);
      if (state) query = query.eq('decision_state', state);
      const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
      const safeOffset = Math.max(0, Math.min(Number(offset) || 0, 10000));
      const { data, error } = await query.range(safeOffset, safeOffset + safeLimit - 1);
      if (error) throw error;
      return (data || []).map(normalizeCimStage2DecisionRow);
    },

    async claimCimStage2Decision({ id = '', claimToken = '', claimedAt = '', activationId = '' } = {}) {
      const { data, error } = await client.rpc('claim_cim_stage2_decision', {
        p_id: id,
        p_claim_token: claimToken,
        p_claimed_at: claimedAt,
        p_activation_id: activationId || null,
      });
      if (error) {
        if (error.code === '23505') return { claimed: false, decision: await this.getCimStage2Decision(id) };
        throw error;
      }
      return { claimed: Boolean(data?.claimed), decision: normalizeCimStage2DecisionRow(data?.decision) };
    },

    async transitionCimStage2Decision({ id = '', expectedStates = [], state = '', updates = {} } = {}) {
      const payload = {
        ...updates,
        decision_state: state,
        updated_at: updates.updated_at || new Date().toISOString(),
      };
      const { data, error } = await client.from('deal_hunter_cim_stage2_decisions')
        .update(payload).eq('id', id).in('decision_state', expectedStates).select().maybeSingle();
      if (error) throw error;
      return { applied: Boolean(data), decision: normalizeCimStage2DecisionRow(data || await this.getCimStage2Decision(id)) };
    },

    async countCimStage2Capacity({ pacificBusinessDate = '' } = {}) {
      const { data: runs, error: runsError } = await client.from('deal_hunter_cim_stage2_runs')
        .select('id').eq('pacific_business_date', pacificBusinessDate).in('mode', ['canary', 'active']);
      if (runsError) throw runsError;
      const runIds = (runs || []).map((run) => run.id);
      if (runIds.length === 0) return 0;
      const { count, error } = await client.from('deal_hunter_cim_stage2_decisions')
        .select('id', { head: true, count: 'exact' }).in('run_id', runIds)
        .in('decision_state', ['claimed', 'attempting', 'accepted', 'failed', 'ambiguous']);
      if (error) throw error;
      return Number(count || 0);
    },

    async getDealHunterCrmImport({ id = '', opportunityId = '', dealKey = '', listingIdentity = '' } = {}) {
      return getDealHunterCrmImportRecord({ id, opportunityId, dealKey, listingIdentity });
    },

    async getDealHunterCanonicalCrmOwnershipHealth() {
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .select('opportunity_id')
        .not('opportunity_id', 'is', null)
        .neq('opportunity_id', '')
        .limit(100000);
      if (error) throw error;
      const recordCounts = new Map();
      for (const row of data || []) {
        const opportunityId = String(row?.opportunity_id || '').trim();
        if (!opportunityId) continue;
        recordCounts.set(opportunityId, (recordCounts.get(opportunityId) || 0) + 1);
      }
      const collisions = [...recordCounts.entries()]
        .filter(([, recordCount]) => recordCount > 1)
        .map(([opportunityId, recordCount]) => ({ opportunityId, recordCount }));
      return { healthy: collisions.length === 0, collisions };
    },

    async listDealHunterCrmImports({ limit = 5000 } = {}) {
      const rows = await collectPagedRows(() => client.from('deal_hunter_crm_imports').select('*')
        .order('updated_at', { ascending: false }).order('id'), limit);
      return rows.map(normalizeDealHunterCrmImportRow);
    },

    async claimDealHunterCrmImport(record = {}, { pendingCutoff = '' } = {}) {
      const safeRecord = safeDealHunterCrmImport(record);
      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .insert(safeRecord)
        .select()
        .single();

      if (!error) {
        return {
          claimed: true,
          importRecord: normalizeDealHunterCrmImportRow(data),
        };
      }

      if (!isUniqueViolation(error)) {
        throw error;
      }

      const existingImport = await getDealHunterCrmImportRecord({
        id: safeRecord.id,
        opportunityId: safeRecord.opportunity_id,
        dealKey: safeRecord.deal_key,
        listingIdentity: safeRecord.listing_identity,
      });
      const updatedAt = Date.parse(existingImport?.updated_at || '');
      const staleAt = Date.parse(pendingCutoff || '');
      const reclaimable =
        existingImport?.status === 'failed' ||
        (existingImport?.status === 'pending' && Number.isFinite(updatedAt) && Number.isFinite(staleAt) && updatedAt <= staleAt);

      if (!existingImport || !reclaimable) {
        return {
          claimed: false,
          importRecord: existingImport,
        };
      }

      const reclaimPayload = {
        updated_at: safeRecord.updated_at,
        opportunity_id: safeRecord.opportunity_id || existingImport.opportunity_id,
        listing_identity: safeRecord.listing_identity || existingImport.listing_identity,
        listing_url: safeRecord.listing_url || existingImport.listing_url,
        submission_id: existingImport.submission_id || safeRecord.submission_id,
        status: safeRecord.status,
        source_name: safeRecord.source_name || existingImport.source_name,
        metadata: safeRecord.metadata,
      };
      const { data: claimedData, error: claimError } = await client
        .from('deal_hunter_crm_imports')
        .update(reclaimPayload)
        .eq('id', existingImport.id)
        .eq('status', existingImport.status)
        .eq('updated_at', existingImport.updated_at)
        .select()
        .maybeSingle();

      if (claimError) {
        throw claimError;
      }

      return claimedData
        ? { claimed: true, importRecord: normalizeDealHunterCrmImportRow(claimedData) }
        : {
            claimed: false,
            importRecord: await getDealHunterCrmImportRecord({
              id: existingImport.id,
              opportunityId: safeRecord.opportunity_id,
              dealKey: safeRecord.deal_key,
              listingIdentity: safeRecord.listing_identity,
            }),
          };
    },

    async updateDealHunterCrmImport(id, values = {}) {
      if (!id) {
        return null;
      }

      const payload = {};
      const allowedFields = [
        'updated_at',
        'opportunity_id',
        'listing_identity',
        'listing_url',
        'submission_id',
        'status',
        'source_name',
        'metadata',
      ];

      for (const field of allowedFields) {
        if (Object.hasOwn(values, field)) {
          payload[field] = field === 'metadata'
            ? (typeof values[field] === 'object' && values[field] !== null ? values[field] : {})
            : values[field];
        }
      }

      const { data, error } = await client
        .from('deal_hunter_crm_imports')
        .update(payload)
        .eq('id', id)
        .select()
        .single();

      if (error) {
        throw error;
      }

      return normalizeDealHunterCrmImportRow(data);
    },

    async startDealHunterCrmReconciliationRun(run, items = []) {
      const { data, error } = await client.rpc('start_deal_hunter_crm_reconciliation', {
        p_run: run,
        p_items: Array.isArray(items) ? items : [],
      });
      if (error) throw error;
      return normalizeDealHunterCrmReconciliationRunRow(data);
    },

    async getDealHunterCrmReconciliationRun({ id = '', idempotencyKey = '' } = {}) {
      let query = client.from('deal_hunter_crm_reconciliation_runs').select('*');
      if (id) query = query.eq('id', id);
      else if (idempotencyKey) query = query.eq('idempotency_key', idempotencyKey);
      else return null;
      const { data, error } = await query.limit(1).maybeSingle();
      if (error) throw error;
      return normalizeDealHunterCrmReconciliationRunRow(data);
    },

    // --- Deal Hunter opportunity scoring ---------------------------------
    //
    // Machine scoring and operator decisions are written by separate methods
    // with disjoint column sets, matching the SQLite provider. The score row and
    // its evidence are replaced by a single security-definer function so a
    // reader never sees a score beside evidence from an earlier fingerprint.

    async writeDealHunterOpportunityScore(score = {}, evidence = []) {
      for (const field of dealHunterOperatorOwnedScoreFields) {
        if (Object.hasOwn(score, field)) {
          throw new Error(`Machine score writes must not carry operator-owned field "${field}".`);
        }
      }
      for (const field of dealHunterEligibilityOwnedScoreFields) {
        if (Object.hasOwn(score, field)) {
          throw new Error(`Machine score writes must not carry eligibility-owned field "${field}".`);
        }
      }
      const { data, error } = await client.rpc('write_deal_hunter_opportunity_score', {
        p_score: score,
        p_evidence: Array.isArray(evidence) ? evidence : [],
      });
      if (error) throw error;
      return normalizeDealHunterOpportunityScoreRow(data);
    },

    async passDealHunterOpportunity(command = {}) {
      const opportunityId = String(command.opportunityId || '').trim();
      if (!opportunityId) throw new Error('A canonical opportunity id is required for atomic Pass.');
      if (String(command.submissionId || '').trim()) {
        throw new CrmSupersessionUnavailableError();
      }
      const hasExpected = command.expectedDiscoveryRevision !== undefined
        || command.expectedMaterialRevision !== undefined;
      if (hasExpected && (!Number.isSafeInteger(command.expectedDiscoveryRevision)
        || !Number.isSafeInteger(command.expectedMaterialRevision)
        || command.expectedDiscoveryRevision < 0 || command.expectedMaterialRevision < 0)) {
        throw new Error('Freshness review requires two nonnegative revisions.');
      }
      const { data, error } = await client.rpc(hasExpected
        ? 'pass_deal_hunter_opportunity_freshness_v1' : 'pass_deal_hunter_opportunity', {
        p_command: {
          opportunity_id: opportunityId,
          reason: String(command.reason || '').trim(),
          note: String(command.note || '').trim(),
          actor: String(command.actor || 'admin').trim() || 'admin',
          occurred_at: command.occurredAt || new Date().toISOString(),
          disposition_id: String(command.dispositionId || '').trim(),
          archive_activity_id: String(command.archiveActivityId || '').trim(),
          triage_activity_id: String(command.triageActivityId || '').trim(),
        },
        ...(hasExpected ? { p_expected_discovery_revision: command.expectedDiscoveryRevision,
          p_expected_material_revision: command.expectedMaterialRevision } : {}),
      });
      if (error) {
        if (/FL01_STALE_REVIEW/.test(error.message || '')) {
          const stale = new Error('Freshness changed since this opportunity was shown. Reload before acting.');
          stale.code = 'DEAL_HUNTER_FRESHNESS_STALE'; stale.status = 409; throw stale;
        }
        throw error;
      }
      return normalizeDealHunterPassResult(data);
    },

    async setDealHunterOpportunityOperatorDecision(decision = {}) {
      const opportunityId = String(decision.opportunityId || '').trim();
      if (!opportunityId) throw new Error('A canonical opportunity id is required to record an operator decision.');
      const payload = { operator_updated_at: decision.updatedAt || new Date().toISOString() };
      if (decision.priority !== undefined) payload.operator_priority = String(decision.priority || 'normal');
      if (decision.note !== undefined) payload.operator_note = decision.note === null ? null : String(decision.note);
      if (decision.reviewed) {
        payload.reviewed_at = decision.reviewedAt || payload.operator_updated_at;
        payload.reviewed_by = String(decision.reviewedBy || 'admin');
        payload.reviewed_fingerprint = String(decision.reviewedFingerprint || '');
        payload.reviewed_semantic_digest = decision.reviewedSemanticDigest
          ? String(decision.reviewedSemanticDigest) : null;
      }
      const hasExpected = decision.expectedDiscoveryRevision !== undefined
        || decision.expectedMaterialRevision !== undefined;
      if (hasExpected && (!Number.isSafeInteger(decision.expectedDiscoveryRevision)
        || !Number.isSafeInteger(decision.expectedMaterialRevision)
        || decision.expectedDiscoveryRevision < 0 || decision.expectedMaterialRevision < 0)) {
        throw new Error('Freshness review requires two nonnegative revisions.');
      }
      const { data, error } = await client.rpc(hasExpected
        ? 'set_deal_hunter_operator_decision_freshness_v1'
        : 'set_deal_hunter_opportunity_operator_decision', {
        p_opportunity_id: opportunityId,
        p_decision: payload,
        ...(hasExpected ? { p_expected_discovery_revision: decision.expectedDiscoveryRevision,
          p_expected_material_revision: decision.expectedMaterialRevision } : {}),
      });
      if (error) {
        if (/FL01_STALE_REVIEW/.test(error.message || '')) {
          const stale = new Error('Freshness changed since this opportunity was shown. Reload before acting.');
          stale.code = 'DEAL_HUNTER_FRESHNESS_STALE'; stale.status = 409; throw stale;
        }
        throw error;
      }
      // The RPC locks the row but can't compare, so this comes after the write. What it stored is the
      // version the owner saw: a newer one still reads as changed since the review.
      if (data && decision.expectedScoreFingerprint !== undefined
        && decision.expectedScoreFingerprint !== data.score_fingerprint) throw scoreChangedError();
      return normalizeDealHunterOpportunityScoreRow(data);
    },

    async getDealHunterOpportunityScore(opportunityId) {
      const { data, error } = await client
        .from('deal_hunter_opportunity_scores')
        .select('*')
        .eq('opportunity_id', String(opportunityId || '').trim())
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterOpportunityScoreRow(data);
    },

    /** Warm-up evidence, one row per owner decision; idempotent on decision_event_id. */
    async insertAutoPursueDecisionEvidence(row = {}) {
      const { error } = await client
        .from('deal_hunter_auto_pursue_decision_evidence')
        .upsert({
          decision_event_id: String(row.decision_event_id || ''),
          opportunity_id: String(row.opportunity_id || ''),
          action: String(row.action || ''),
          policy_version: String(row.policy_version || ''),
          criteria_group: row.criteria_group ?? null,
          criteria_profile_version: row.criteria_profile_version ?? null,
          recipient_unchanged: Boolean(row.recipient_unchanged),
          created_at: String(row.created_at || new Date().toISOString()),
        }, { onConflict: 'decision_event_id', ignoreDuplicates: true });
      if (error) throw error;
    },

    async listAutoPursueDecisionEvidence({ policyVersion } = {}) {
      const rows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await client
          .from('deal_hunter_auto_pursue_decision_evidence')
          .select('*')
          .eq('policy_version', String(policyVersion || ''))
          .order('created_at', { ascending: true })
          .order('decision_event_id', { ascending: true })
          .range(from, from + 999);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      // Match the SQLite storage shape so callers compare recipient_unchanged the same way.
      return rows.map((row) => ({ ...row, recipient_unchanged: row.recipient_unchanged ? 1 : 0 }));
    },

    /** Authoritative count of recorded owner decisions under one policy in [since, until). */
    async countOwnerDecisionsByPolicy({ policyVersion, since, until } = {}) {
      const policy = String(policyVersion || '');
      if (!policy || !Number.isFinite(Date.parse(since)) || !Number.isFinite(Date.parse(until))) {
        throw new Error('countOwnerDecisionsByPolicy requires a policy version and an instant range.');
      }
      const { count, error } = await client
        .from('deal_hunter_owner_decision_events')
        .select('id', { count: 'exact', head: true })
        .eq('policy_version', policy)
        .gte('created_at', new Date(since).toISOString())
        .lt('created_at', new Date(until).toISOString());
      if (error) throw error;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('Owner decision count is unavailable.');
      return count;
    },

    /** Recorded owner decisions under one policy in [since, until), newest first. */
    async listOwnerDecisionsByPolicy({ policyVersion, since, until, limit = 10 } = {}) {
      const policy = String(policyVersion || '');
      if (!policy || !Number.isFinite(Date.parse(since)) || !Number.isFinite(Date.parse(until))) {
        throw new Error('listOwnerDecisionsByPolicy requires a policy version and an instant range.');
      }
      const { data, error } = await client
        .from('deal_hunter_owner_decision_events')
        .select('opportunity_id,created_at')
        .eq('policy_version', policy)
        .gte('created_at', new Date(since).toISOString())
        .lt('created_at', new Date(until).toISOString())
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 100));
      if (error) throw error;
      return data || [];
    },

    /**
     * True when any Pursue campaign conversation already targets this recipient address,
     * compared case-insensitively like SQLite's LOWER(recipient_address) = ?. LIKE
     * metacharacters are escaped so the ILIKE is an exact match; PostgREST also reads
     * '*' as a wildcard, which can only over-match and so fails toward prior_outreach.
     */
    async hasPursueCimConversationForRecipient(recipientEmail) {
      const address = String(recipientEmail || '').trim().toLowerCase();
      if (!address) throw new Error('A recipient address is required.');
      const pattern = address.replace(/[\\%_]/g, (character) => `\\${character}`);
      const { data, error } = await client.from('deal_hunter_broker_conversations')
        .select('id').ilike('recipient_address', pattern).limit(1);
      if (error) throw error;
      return Array.isArray(data) && data.length > 0;
    },

    async getGmailConnection() {
      const { data, error } = await client.from('deal_hunter_gmail_connections')
        .select('*').is('revoked_at', null).maybeSingle();
      if (error) throw error;
      return normalizeGmailConnectionRow(data);
    },

    /** Stores a new active connection; the RPC revokes any prior active row in one transaction. */
    async saveGmailConnection(command = {}) {
      const connection = validateSaveGmailConnection(command);
      const { data, error } = await client.rpc('deal_hunter_gmail_save_connection_v1', {
        p_command: { id: randomUUID(), ...connection },
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || typeof data.id !== 'string') {
        throw new Error('Malformed Gmail connection result');
      }
      return normalizeGmailConnectionRow(data);
    },

    async revokeGmailConnection(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_revoke_connection_v1', {
        p_command: validateRevokeGmailConnection(command),
      });
      if (error) throw error;
      return normalizeGmailConnectionRow(data);
    },

    /** A successful check clears the error; a failed one keeps the last good instant. */
    async recordGmailTokenCheck(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_record_token_check_v1', {
        p_command: validateGmailTokenCheck(command),
      });
      if (error) throw error;
      return normalizeGmailConnectionRow(data);
    },

    /** Compare-and-set of the active connection's reply checkpoint. */
    async updateGmailHistoryCheckpoint(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_update_checkpoint_v1', {
        p_command: validateGmailCheckpointUpdate(command),
      });
      if (error) throw error;
      if (typeof data !== 'boolean') throw new Error('Malformed Gmail checkpoint result');
      return data;
    },

    async getGmailSignature() {
      const { data, error } = await client.from('deal_hunter_gmail_signatures')
        .select('*').eq('id', 'current').maybeSingle();
      if (error) throw error;
      return normalizeGmailSignatureRow(data);
    },

    /** Stores a refreshed snapshot, or records a failed attempt and keeps the snapshot. */
    async recordGmailSignatureRefresh(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_record_signature_refresh_v1', {
        p_command: validateGmailSignatureRefresh(command),
      });
      if (error) throw error;
      if (!data || typeof data !== 'object') throw new Error('Malformed Gmail signature result');
      return normalizeGmailSignatureRow(data);
    },

    async getPursueSendControls() {
      const { data, error } = await client.from('deal_hunter_pursue_send_controls').select('*');
      if (error) throw error;
      return normalizeSendControlRows(data || []);
    },

    /** Revisioned write of one send control plus its audit event; a stale revision conflicts. */
    async setPursueSendControl(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_pursue_set_send_control_v1', {
        p_command: validateSetPursueSendControl(command),
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || typeof data.applied !== 'boolean'
        || typeof data.conflict !== 'boolean') {
        throw new Error('Malformed Pursue send control result');
      }
      if (data.conflict) throw sendControlConflictError();
      return normalizeSendControlRow(data.control);
    },

    /** Records a conversation's Gmail thread once; same thread is a replay, another a conflict. */
    async setCimConversationGmailThread(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_set_conversation_thread_v1', {
        p_command: validateConversationGmailThread(command),
      });
      if (error) throw error;
      if (!data || typeof data !== 'object'
        || ['applied', 'replay', 'conflict'].some((key) => typeof data[key] !== 'boolean')) {
        throw new Error('Malformed Pursue CIM conversation thread result');
      }
      return { applied: data.applied, replay: data.replay, conflict: data.conflict };
    },

    async listOpenGmailConversations() {
      const { data, error } = await client.rpc('deal_hunter_gmail_list_open_conversations_v1');
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('Malformed open Gmail conversation list');
      return data.map(normalizeOpenGmailConversationRow);
    },

    /** Every transmission of the given conversations: what makes a thread message "ours". */
    async listGmailConversationSentIdentities(command = {}) {
      const { conversationIds } = validateGmailSentIdentityLookup(command);
      if (conversationIds.length === 0) return [];
      const { data, error } = await client.rpc('deal_hunter_gmail_list_sent_identities_v1', {
        p_command: { conversationIds },
      });
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('Malformed Gmail sent identity list');
      return data.map(normalizeGmailSentIdentityRow);
    },

    /** The processed-message rows among the given Gmail message ids. */
    async listGmailReplyMessages(command = {}) {
      const { gmailMessageIds } = validateGmailReplyMessageLookup(command);
      if (gmailMessageIds.length === 0) return [];
      const { data, error } = await client.from('deal_hunter_gmail_reply_messages').select('*')
        .in('gmail_message_id', gmailMessageIds).order('gmail_message_id', { ascending: true });
      if (error) throw error;
      return (data || []).map(normalizeGmailReplyMessageRow);
    },

    /** Recorded Gmail messages whose effect is not applied yet, oldest first. */
    async listPendingGmailReplyMessages(command = {}) {
      const { limit } = validateGmailPendingReplyLookup(command);
      const { data, error } = await client.from('deal_hunter_gmail_reply_messages').select('*')
        .eq('applied', false).order('processed_at', { ascending: true })
        .order('gmail_message_id', { ascending: true }).limit(limit);
      if (error) throw error;
      return (data || []).map(normalizeGmailReplyMessageRow);
    },

    /**
     * Stores the Message-ID Gmail actually gave an accepted Gmail transmission's sent message
     * as its communication's message id. Never overwrites a different stored id.
     */
    async setCimCommunicationMessageId(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_set_communication_message_id_v1', {
        p_command: validateCimCommunicationMessageId(command),
      });
      if (error) throw error;
      if (!data || typeof data.applied !== 'boolean' || typeof data.replay !== 'boolean'
        || typeof data.conflict !== 'boolean') {
        throw new Error('Malformed Gmail communication Message-ID result');
      }
      return { applied: data.applied, replay: data.replay, conflict: data.conflict };
    },

    /** Every conversation with a Gmail reply whose effect is still pending, distinct, uncapped. */
    async listGmailPendingReplyConversationIds() {
      const { data, error } = await client.rpc('deal_hunter_gmail_list_pending_reply_conversations_v1');
      if (error) throw error;
      if (!Array.isArray(data) || data.some((id) => typeof id !== 'string' || !id)) {
        throw new Error('Malformed Gmail pending reply conversations result');
      }
      return data;
    },

    /** Records a Gmail message once; a pending row is settled by recording it applied. */
    async recordGmailReplyMessage(command = {}) {
      const { data, error } = await client.rpc('deal_hunter_gmail_record_reply_message_v1', {
        p_command: validateGmailReplyMessage(command),
      });
      if (error) throw error;
      if (!data || typeof data.applied !== 'boolean' || typeof data.replay !== 'boolean') {
        throw new Error('Malformed Gmail reply message result');
      }
      return { applied: data.applied, replay: data.replay };
    },

    /**
     * What was sent to each broker address and heard back, across every listing
     * (groupBrokerContacts). One address, or every one the app has a conversation with.
     */
    async listPursueBrokerContacts(command = {}) {
      const { recipientAddress } = validateBrokerContactLookup(command);
      // Every form of the address (normalizeBrokerAddress).
      const ofAddress = async (table, column, columns) => {
        const rows = (pattern) => collectPagedRows(() => {
          const query = client.from(table).select(columns).order('id', { ascending: true });
          return pattern === null ? query : query.ilike(column, pattern);
        }, BROKER_CONTACT_ROWS);
        if (recipientAddress === null) return rows(null);
        const found = new Map();
        for (const pattern of brokerAddressPatterns(recipientAddress)) {
          for (const row of await rows(pattern)) found.set(row.id, row);
        }
        return [...found.values()]
          .filter((row) => normalizeBrokerAddress(row[column]) === recipientAddress)
          .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      };
      const conversations = await ofAddress('deal_hunter_broker_conversations', 'recipient_address',
        'id, recipient_address, gmail_thread_id, state');
      const inChunks = async (table, column, values, columns, orderBy = 'id', narrow = (query) => query) => {
        const rows = [];
        for (let index = 0; index < values.length; index += 100) {
          rows.push(...await collectPagedRows(() => narrow(client.from(table).select(columns)
            .in(column, values.slice(index, index + 100))).order(orderBy, { ascending: true }),
          BROKER_CONTACT_ROWS));
        }
        return rows;
      };
      const ofConversations = (table, columns) =>
        inChunks(table, 'conversation_id', conversations.map((row) => row.id), columns);
      const campaigns = await ofConversations('deal_hunter_cim_campaigns',
        'id, conversation_id, opportunity_id, state, reason_code, terminal_revision, row_version, created_at, enrollment_id');
      const enrollmentCreated = new Map((await inChunks('deal_hunter_pursuit_enrollments', 'id',
        [...new Set(campaigns.map((row) => row.enrollment_id))], 'id, created_at'))
        .map((row) => [row.id, row.created_at]));
      const cimRequests = await ofAddress('deal_hunter_cim_requests', 'recipient_email',
        'id, recipient_email, status, request_state, responded_at, created_at, updated_at, first_requested_at, first_provider_accepted_at, provider_message_id, responded_from_own_mailbox:metadata->>respondedFromOwnMailbox');
      // Inbound CRM emails, with the CRM record's broker for those without a saved sender. For one
      // broker: every email logged by hand, whose typed sender is read in full, and the others
      // from a form of the address.
      const inboundCrmEmails = async () => {
        const rows = (narrow) => collectPagedRows(() => narrow(client.from('crm_communications')
          .select('id, submission_id, direction, channel, from_address, occurred_at, typed_sender:metadata->manualParticipants->>from')
          .eq('direction', 'inbound').eq('channel', 'email')).order('id', { ascending: true }),
        BROKER_CONTACT_ROWS);
        const found = new Map();
        for (const narrow of recipientAddress === null ? [(query) => query]
          : [(query) => query.eq('source', 'manual'), (query) => query.is('from_address', null),
            ...brokerAddressPatterns(recipientAddress).map((pattern) => (query) => query.ilike('from_address', pattern))]) {
          for (const row of await rows(narrow)) found.set(row.id, row);
        }
        const brokerOf = new Map((await inChunks('contact_submissions', 'id',
          [...new Set([...found.values()].filter((row) => row.submission_id && emailAddressesIn(row.from_address).length === 0)
            .map((row) => row.submission_id))], 'id, broker_email')).map((row) => [row.id, row.broker_email]));
        return [...found.values()].map((row) => ({ ...row, broker_email: brokerOf.get(row.submission_id) ?? null }));
      };
      // Outbound CRM emails the provider accepted. For one broker, only those to a form of the
      // address a listing or CIM request used: the only ones that count (groupBrokerContacts).
      const sentCrmEmails = async () => {
        const rows = (form) => collectPagedRows(() => {
          const query = client.from('crm_communications')
            .select('id, direction, channel, delivery_state, to_addresses, occurred_at')
            .eq('direction', 'outbound').eq('channel', 'email')
            .in('delivery_state', [...SENT_COMMUNICATION_STATES]).order('id', { ascending: true });
          // to_addresses is jsonb: PostgREST needs JSON text (cs.["a@b.c"]). An array would be sent
          // as cs.{a@b.c}, which Postgres rejects as invalid JSON.
          return form === null ? query : query.contains('to_addresses', JSON.stringify([form]));
        }, BROKER_CONTACT_ROWS);
        if (recipientAddress === null) return rows(null);
        const forms = [...new Set([recipientAddress, ...conversations.map((row) => row.recipient_address),
          ...cimRequests.map((row) => row.recipient_email)]
          .map((value) => String(value ?? '').trim().toLowerCase()).filter(Boolean))].sort();
        const byId = new Map();
        for (const form of forms) for (const row of await rows(form)) byId.set(row.id, row);
        return [...byId.values()].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      };
      // The address the latest campaign of each of `values` writes to; `column` is the campaign's.
      const recipientsOf = async (column, values) => {
        const found = (await inChunks('deal_hunter_cim_campaigns', column, values,
          `id, ${column}, conversation_id, generation`))
          .sort((left, right) => Number(left.generation) - Number(right.generation));
        const addressOf = new Map((await inChunks('deal_hunter_broker_conversations', 'id',
          [...new Set(found.map((row) => row.conversation_id))], 'id, recipient_address'))
          .map((row) => [row.id, row.recipient_address]));
        return new Map(found.map((row) => [row[column], addressOf.get(row.conversation_id)]));
      };
      // Every broker address the listing of each of `deals` names: its sources', and the owner's
      // latest note when verified.
      const listingBrokersOf = async (deals) => {
        const rows = (table, columns) => inChunks(table, 'opportunity_id', deals, `id, opportunity_id, value${columns}`,
          'id', (query) => query.eq('field', 'broker_email'));
        const notes = new Map((await rows('deal_hunter_opportunity_facts', ', verified, updated_at'))
          .sort((left, right) => Date.parse(left.updated_at) - Date.parse(right.updated_at)
            || (left.id < right.id ? -1 : 1)).map((row) => [row.opportunity_id, row]));
        const found = new Map(deals.map((deal) => [deal, []]));
        for (const row of [...await rows('deal_hunter_opportunity_source_observations', ''),
          ...[...notes.values()].filter((note) => note.verified)]) found.get(row.opportunity_id).push(row.value);
        return found;
      };
      // What the owner said in the tracker, with the deal's broker: the address its campaign writes
      // to, else every one its CRM record and its listing name.
      const trackerEvents = async () => {
        const events = await collectPagedRows(() => client.from('deal_hunter_pursuit_stage_events')
          .select('id, opportunity_id, kind, stage, created_at')
          .in('kind', ['stage-move', 'reply-type']).order('id', { ascending: true }), BROKER_CONTACT_ROWS);
        const deals = [...new Set(events.filter(trackerSaysBrokerReplied).map((row) => row.opportunity_id))];
        const recipientOf = await recipientsOf('opportunity_id', deals);
        const unwritten = deals.filter((deal) => !recipientOf.has(deal));
        const listingOf = await listingBrokersOf(unwritten);
        const recordOf = new Map((await inChunks('deal_hunter_opportunities', 'opportunity_id', unwritten,
          'opportunity_id, primary_submission_id', 'opportunity_id'))
          .filter((row) => row.primary_submission_id).map((row) => [row.opportunity_id, row.primary_submission_id]));
        const brokerOf = new Map((await inChunks('contact_submissions', 'id', [...new Set(recordOf.values())],
          'id, broker_email')).map((row) => [row.id, row.broker_email]));
        return events.map((row) => ({ ...row, broker_address: recipientOf.get(row.opportunity_id)
          ?? [brokerOf.get(recordOf.get(row.opportunity_id)), ...listingOf.get(row.opportunity_id) ?? []].join(' ') }));
      };
      // The CRM records the owner set to a stage that says the broker replied, with that broker.
      const repliedRecords = async () => {
        const records = await collectPagedRows(() => client.from('contact_submissions')
          .select('id, broker_email, updated_at:metadata->acquisitionCommand->>updatedAt')
          .in('metadata->acquisitionCommand->>pipelineStage', BROKER_REPLIED_PIPELINE_STAGES)
          .order('id', { ascending: true }), BROKER_CONTACT_ROWS);
        const recipientOf = await recipientsOf('crm_submission_id', records.map((row) => row.id));
        const linked = await inChunks('deal_hunter_opportunities', 'primary_submission_id',
          records.map((row) => row.id).filter((id) => !recipientOf.has(id)), 'opportunity_id, primary_submission_id',
          'opportunity_id');
        const listingOf = await listingBrokersOf(linked.map((row) => row.opportunity_id));
        return records.map((row) => ({ ...row, broker_address: recipientOf.get(row.id) ?? [row.broker_email,
          ...linked.filter((deal) => deal.primary_submission_id === row.id)
            .flatMap((deal) => listingOf.get(deal.opportunity_id))].join(' ') }));
      };
      const pursuits = [];
      const running = dealsWithOpenCampaign(campaigns);
      for (let index = 0; index < running.length; index += PURSUIT_BUNDLE_MAX_IDS) {
        pursuits.push(...await this.listPursuitBundles({
          opportunityIds: running.slice(index, index + PURSUIT_BUNDLE_MAX_IDS) }));
      }
      return groupBrokerContacts({
        pursuits,
        conversations,
        campaigns: campaigns.map(({ enrollment_id: enrollmentId, ...row }) => ({ ...row,
          enrollment_created_at: enrollmentCreated.get(enrollmentId) ?? null })),
        transmissions: await ofConversations('deal_hunter_cim_transmissions',
          'id, conversation_id, state, created_at, provider_seam_entered_at, provider_invocation_authorized_at'),
        // Broker answers are few; the grouping matches them by conversation and by sender.
        replies: await collectPagedRows(() => client.from('deal_hunter_gmail_reply_messages').select('*')
          .in('classification', ['reply', 'stop']).order('gmail_message_id', { ascending: true }),
        BROKER_CONTACT_ROWS),
        otherAnswers: brokerOtherAnswers({ communications: await inboundCrmEmails(), cimRequests,
          stageEvents: await trackerEvents(), crmRecords: await repliedRecords() }),
        // Emails sent another way (Stage 1 CIM requests, CRM email): the grouping keeps the ones
        // to an address it knows and decides which count as sent.
        priorEmails: conversations.length === 0 ? [] : brokerPriorEmails({
          cimRequests,
          communications: await sentCrmEmails(),
        }),
        address: recipientAddress,
      });
    },

    async getPursuitStageEventByIdempotencyKey(key) {
      const { data, error } = await client.from('deal_hunter_pursuit_stage_events').select('*')
        .eq('idempotency_key', String(key)).maybeSingle();
      if (error) throw error;
      return normalizePursuitStageEventRow(data);
    },

    /**
     * Appends one Pursued deals tracker owner event through the RPC, which locks the
     * opportunity row and then checks the key, membership, predecessor and acknowledged reply.
     */
    async recordPursuitStageEvent(command = {}) {
      const event = validatePursuitStageEventCommand(command);
      if (event.kind === 'sim-intake') throw new TypeError('Invalid kind');
      const { data, error } = await client.rpc('pursuit_tracker_record_event_v1', { p_command: event });
      if (error) throw error;
      if (!data || typeof data.applied !== 'boolean' || typeof data.replay !== 'boolean'
        || !PURSUIT_STAGE_EVENT_CONFLICTS.includes(data.conflict ?? null)
        || (data.applied || data.replay) !== Boolean(data.event)) {
        throw new Error('Malformed pursuit stage event result');
      }
      return { applied: data.applied, replay: data.replay, conflict: data.conflict ?? null,
        event: normalizePursuitStageEventRow(data.event) };
    },

    /**
     * Records a SIM the owner uploaded through the RPC (spec 2026-11-04 §8.4), which takes the CIM
     * terminal lock and then the opportunity row, runs the owner event checks and the campaign
     * submission checks, and inserts the request, document, activity and event in one transaction;
     * the existing triggers converge materials.
     */
    async recordPursuitSimIntake(command = {}) {
      const intake = validatePursuitSimIntakeCommand(command);
      const { data, error } = await client.rpc('pursuit_tracker_record_sim_intake_v1', { p_command: intake });
      if (error) throw error;
      if (!data || typeof data.applied !== 'boolean' || typeof data.replay !== 'boolean'
        || !PURSUIT_SIM_INTAKE_CONFLICTS.includes(data.conflict ?? null)
        || (data.applied || data.replay) !== Boolean(data.event)
        // A replay carries the stored document when it still exists.
        || (data.applied && !data.document) || (!data.applied && !data.replay && data.document)) {
        throw new Error('Malformed pursuit SIM intake result');
      }
      return { applied: data.applied, replay: data.replay, conflict: data.conflict ?? null,
        event: normalizePursuitStageEventRow(data.event), document: normalizePursuitDocumentRow(data.document) };
    },

    /**
     * The evidence each pursued deal's tracker row is folded from (spec 2026-11-04 §4.4), from one
     * read-only RPC statement. Members are every opportunity with a pursue decision, whatever its
     * status now; `opportunityIds` (at most 200) narrows the list.
     */
    async listPursuitBundles(command = {}) {
      const { opportunityIds } = validatePursuitBundleListCommand(command);
      const { data, error } = await client.rpc('pursuit_tracker_list_v1', {
        p_command: opportunityIds === null ? {} : { opportunityIds },
      });
      if (error) throw error;
      if (!Array.isArray(data)) throw new Error('Malformed pursuit bundle list result');
      return data.map(normalizePursuitBundle);
    },

    async getCurrentAutoPursueActivation() {
      const { data, error } = await client.from('deal_hunter_auto_pursue_activations')
        .select('*').eq('status', 'current').maybeSingle();
      if (error) throw error;
      return data ?? null;
    },

    /** Records a new current activation; the RPC supersedes the prior one in one transaction. */
    async createAutoPursueActivation(activation = {}) {
      const { data, error } = await client.rpc('create_deal_hunter_auto_pursue_activation_v1', {
        p_activation: {
          id: String(activation.id || randomUUID()),
          mode: String(activation.mode || ''),
          daily_cap: Number(activation.daily_cap),
          actor: String(activation.actor || ''),
          reason: String(activation.reason || ''),
          confirmation: String(activation.confirmation || ''),
          created_at: String(activation.created_at || new Date().toISOString()),
        },
      });
      if (error) throw error;
      if (!data || typeof data !== 'object' || data.status !== 'current') {
        throw new Error('Malformed automatic Pursue activation result');
      }
      return data;
    },

    /** Exclusive claim of a run key; a second claim of the same key returns claimed false. */
    async claimAutoPursueRun(run = {}) {
      const runKey = String(run.run_key || '');
      const { data, error } = await client.from('deal_hunter_auto_pursue_runs').insert({
        id: String(run.id || randomUUID()), run_key: runKey,
        business_date: String(run.business_date || ''), mode: String(run.mode || ''),
        status: 'running', triggered_by: String(run.triggered_by || ''), commands: 0, items: [],
        created_at: String(run.created_at || new Date().toISOString()),
      }).select('*').single();
      if (!error) return { claimed: true, run: data };
      if (!isUniqueViolation(error)) throw error;
      const existing = await client.from('deal_hunter_auto_pursue_runs').select('*')
        .eq('run_key', runKey).maybeSingle();
      if (existing.error) throw existing.error;
      return { claimed: false, run: existing.data ?? null };
    },

    async completeAutoPursueRun({ id, status = 'completed', commands = 0, items = [], reason = null,
      completedAt } = {}) {
      const { data, error } = await client.from('deal_hunter_auto_pursue_runs').update({
        status: String(status), commands: Math.max(0, Math.trunc(Number(commands)) || 0),
        items: Array.isArray(items) ? items : [],
        reason: reason === null || reason === undefined ? null : String(reason),
        completed_at: String(completedAt || new Date().toISOString()),
      }).eq('id', String(id || '')).is('completed_at', null).select('*').maybeSingle();
      if (error) throw error;
      return data ?? null;
    },

    /** Runs newest first; one business date when given. */
    async listAutoPursueRuns({ businessDate, limit = 100 } = {}) {
      let query = client.from('deal_hunter_auto_pursue_runs').select('*');
      if (businessDate) query = query.eq('business_date', String(businessDate));
      const { data, error } = await query
        .order('created_at', { ascending: false })
        .order('completed_at', { ascending: false, nullsFirst: true })
        .order('id', { ascending: false })
        .limit(Math.max(1, Math.min(Math.trunc(Number(limit)) || 100, 1000)));
      if (error) throw error;
      return (data || []).map((row) => ({ ...row, commands: Number(row.commands || 0),
        items: Array.isArray(row.items) ? row.items : [] }));
    },

    /** The only writer of the runner-owned blocker columns; returns the number of rows changed. */
    async setDealHunterAutoPursueBlockers(entries = []) {
      if (!Array.isArray(entries)) throw new Error('Blocker entries must be an array.');
      const { data, error } = await client.rpc('set_deal_hunter_auto_pursue_blockers_v1', {
        p_entries: entries.map((entry) => ({
          opportunity_id: String(entry.opportunityId || ''),
          blocker: entry.blocker ? String(entry.blocker) : null,
          checked_at: String(entry.checkedAt || new Date().toISOString()),
        })),
      });
      if (error) throw error;
      const changed = typeof data === 'string' ? Number(data) : data;
      if (!Number.isSafeInteger(changed) || changed < 0) throw new Error('Malformed blocker write result');
      return changed;
    },

    async getCurrentDealHunterOpportunityScore(opportunityId) {
      const { data, error } = await client
        .from('deal_hunter_opportunity_scores')
        .select('*,deal_hunter_opportunities!inner(status)')
        .eq('opportunity_id', String(opportunityId || '').trim())
        .eq('current_triage_eligible', true)
        .eq('deal_hunter_opportunities.status', 'active')
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const { deal_hunter_opportunities: _opportunity, ...score } = data;
      return normalizeDealHunterOpportunityScoreRow(score);
    },

    async getCurrentDealHunterOpportunityScoreByDealKey(dealKey) {
      const { data, error } = await client
        .from('deal_hunter_opportunity_scores')
        .select('*,deal_hunter_opportunities!inner(status)')
        .eq('deal_key', String(dealKey || '').trim())
        .eq('current_triage_eligible', true)
        .eq('deal_hunter_opportunities.status', 'active')
        .limit(2);
      if (error) throw error;
      if ((data || []).length > 1) {
        const conflict = new Error('A Deal Hunter key maps to more than one current Inbox opportunity.');
        conflict.code = 'DEAL_HUNTER_CURRENT_DEAL_KEY_CONFLICT';
        throw conflict;
      }
      if (!data?.[0]) return null;
      const { deal_hunter_opportunities: _opportunity, ...score } = data[0];
      return normalizeDealHunterOpportunityScoreRow(score);
    },

    async reconcileDealHunterCurrentScoreEligibility(opportunityIds = []) {
      const { data, error } = await client.rpc('reconcile_deal_hunter_current_score_eligibility', {
        p_opportunity_ids: normalizeList(opportunityIds, 100000),
      });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      return {
        activated: Number(result?.activated || 0),
        deactivated: Number(result?.deactivated || 0),
      };
    },

    async listDealHunterOpportunityScoreFingerprints(opportunityIds = []) {
      const ids = normalizeList(opportunityIds);
      if (ids.length === 0) return [];
      const rows = [];
      for (let index = 0; index < ids.length; index += 500) {
        const batch = ids.slice(index, index + 500);
        const { data, error } = await client
          .from('deal_hunter_opportunity_scores')
          .select(
            'opportunity_id, score_fingerprint, semantic_digest, rules_version, engine_version, '
            + 'profile_version, completeness_policy_version, criteria_profile_version, criteria_group, reviewed_at',
          )
          .in('opportunity_id', batch);
        if (error) throw error;
        rows.push(...(data || []));
      }
      return rows;
    },

    async listDealHunterContradictionEvidence(opportunityIds = []) {
      const ids = normalizeList(opportunityIds);
      if (ids.length === 0) return [];
      const rows = [];
      // The scorer persists at most 50 contradictions per opportunity. Twenty
      // opportunities per request therefore stay within PostgREST's usual
      // 1,000-row response ceiling without truncating evidence.
      for (let index = 0; index < ids.length; index += 20) {
        const batch = ids.slice(index, index + 20);
        const { data, error } = await client
          .from('deal_hunter_score_evidence')
          .select('opportunity_id, evidence_class, field, value, observed_value')
          .eq('evidence_class', 'contradicted')
          .in('opportunity_id', batch);
        if (error) throw error;
        rows.push(...(data || []));
      }
      return rows;
    },

    async listDealHunterScoreEvidence(opportunityId, { limit = 500 } = {}) {
      const { data, error } = await client
        .from('deal_hunter_score_evidence')
        .select('*')
        .eq('opportunity_id', String(opportunityId || '').trim())
        .order('dimension')
        .order('evidence_class')
        .order('rule_id')
        .limit(Math.max(1, Math.min(Number(limit) || 500, 5000)));
      if (error) throw error;
      return (data || []).map(normalizeDealHunterScoreEvidenceRow);
    },

    async listDealHunterOpportunityScores({
      view = 'needs-review', page = 1, pageSize = 25, search = '', sort = 'fit-score', direction = 'desc',
      minScore = null, confidence = '', priority = '', state = '',
    } = {}) {
      const parsedPage = Number(page);
      const parsedPageSize = Number(pageSize);
      const safePage = Number.isFinite(parsedPage) ? Math.max(1, Math.min(Math.trunc(parsedPage), 10000)) : 1;
      const safePageSize = Number.isFinite(parsedPageSize) ? Math.max(1, Math.min(Math.trunc(parsedPageSize), 100)) : 25;
      const requestedSort = String(sort || 'fit-score');
      const safeSort = dealHunterQueueSorts.has(requestedSort) ? requestedSort : 'fit-score';
      const safeDirection = safeSort === 'acquisition-priority'
        ? 'desc'
        : (String(direction || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc');
      const { data, error } = await client.rpc('list_deal_hunter_opportunity_scores', {
        p_view: String(view || 'needs-review'),
        p_page: safePage,
        p_page_size: safePageSize,
        p_search: String(search || ''),
        p_sort: safeSort,
        p_direction: safeDirection,
        p_min_score: minScore === null || minScore === '' ? null : Number(minScore),
        p_confidence: String(confidence || ''),
        p_priority: String(priority || ''),
        p_state: String(state || ''),
      });
      if (error) throw error;
      const total = Number(data?.total || 0);
      return {
        rows: (data?.rows || []).map(normalizeDealHunterOpportunityScoreRow),
        total,
        summary: data?.summary || {},
        page: safePage,
        pageSize: safePageSize,
        totalPages: Math.max(1, Math.ceil(total / safePageSize)),
      };
    },

    async listDealHunterFreshInbox({ area = 'inbox', cursor = null, limit = null,
      search = '', confidence = '', priority = '', state = '', sort = 'acquisition-priority',
      asOf = new Date().toISOString(), autoPursueOnly = false } = {}) {
      if (area !== 'inbox' && !freshInboxAreaIds.includes(area)) {
        throw new Error('Unknown Acquisition Inbox area.');
      }
      const filters = { search: String(search || '').trim().toLowerCase().slice(0, 160),
        confidence: String(confidence || ''), priority: String(priority || ''),
        state: String(state || '').toUpperCase() };
      const effectiveSort = freshInboxExplorationSort(area, sort);
      const filtersKey = createHash('sha256').update(JSON.stringify({ ...filters, sort: effectiveSort })).digest('hex');
      const businessDate = ownerBusinessDate(asOf);
      const stale = () => {
        const error = new Error('Inbox results changed. Refresh this area before continuing.');
        error.code = 'DEAL_HUNTER_STALE_PAGE'; error.status = 409; return error;
      };
      if (cursor && (cursor.area !== area || cursor.businessDate !== businessDate
        || cursor.filtersKey !== filtersKey || !Number.isSafeInteger(cursor.lastOrdinal)
        || cursor.lastOrdinal < 1 || cursor.lastOrdinal > 100000
        || typeof cursor.lastId !== 'string' || cursor.lastId.length > 200)) throw stale();
      const { data, error } = await client.rpc('list_deal_hunter_fresh_inbox_v1', {
        p_area: area, p_offset: cursor?.lastOrdinal || 0, p_limit: limit,
        p_search: filters.search, p_confidence: filters.confidence,
        p_priority: filters.priority, p_state: filters.state, p_as_of: asOf,
        p_sort: effectiveSort,
      });
      if (error) throw error;
      const areas = (data?.areas || []).map((item) => {
        if (cursor && (item.revision !== cursor.revision || item.anchorId !== cursor.lastId)) throw stale();
        return { id: item.id, rows: (item.rows || []).map(normalizeDealHunterOpportunityScoreRow),
          total: Number(item.total || 0), counts: item.counts || {}, revision: item.revision,
          nextCursor: item.nextOffset ? { area: item.id, revision: item.revision,
            businessDate, filtersKey, lastOrdinal: item.nextOffset, lastId: item.lastId } : null };
      });
      // The automatic Pursue runner also checks what every source says now. It filters the rows
      // itself, so unlike SQLite this reads the whole area.
      const pageRows = autoPursueOnly ? areas.flatMap((item) => item.rows) : [];
      if (pageRows.length > 0) {
        const observations = await collectPagedRows(() => client.from('deal_hunter_opportunity_source_observations')
          .select('opportunity_id, field, value').in('opportunity_id', pageRows.map((row) => row.opportunity_id))
          .in('field', ['annual_profit', 'annual_revenue', 'asking_price', 'profit_multiple']).order('id'), 100000);
        for (const row of pageRows) {
          row.limit_observations = observations.filter((item) => item.opportunity_id === row.opportunity_id)
            .map(({ field, value }) => ({ field, value }));
        }
      }
      return { asOf: data?.asOf || asOf, businessDate, areas, counts: data?.counts || {} };
    },

    async listDealHunterCrmReconciliationItems(runId, { limit = 5000 } = {}) {
      const { data, error } = await client.from('deal_hunter_crm_reconciliation_items').select('*')
        .eq('run_id', runId).order('opportunity_id').limit(Math.max(1, Math.min(Number(limit) || 5000, 100000)));
      if (error) throw error;
      return (data || []).map(normalizeDealHunterCrmReconciliationItemRow);
    },

    async updateDealHunterCrmReconciliationItem(id, values = {}) {
      const allowed = ['status', 'submission_id', 'error', 'updated_at', 'metadata'];
      const payload = Object.fromEntries(Object.entries(values).filter(([field]) => allowed.includes(field)));
      const { data, error } = await client.from('deal_hunter_crm_reconciliation_items').update(payload)
        .eq('id', id).select().single();
      if (error) throw error;
      return normalizeDealHunterCrmReconciliationItemRow(data);
    },

    async updateDealHunterCrmReconciliationRun(id, values = {}) {
      const allowed = ['updated_at', 'completed_at', 'status', 'counts', 'results', 'last_error', 'metadata'];
      const payload = Object.fromEntries(Object.entries(values).filter(([field]) => allowed.includes(field)));
      const { data, error } = await client.from('deal_hunter_crm_reconciliation_runs').update(payload)
        .eq('id', id).select().single();
      if (error) throw error;
      return normalizeDealHunterCrmReconciliationRunRow(data);
    },

    async readDealHunterCrmMatchAuthority({ limit = 5000, supersessionLimit = 5000 } = {}) {
      const { data, error } = await client.rpc('read_deal_hunter_crm_match_authority_v2', {
        p_limit: Math.max(1, Math.min(Math.trunc(Number(limit)) || 5000, 5000)),
        p_supersession_limit: Math.max(1, Math.min(Math.trunc(Number(supersessionLimit)) || 5000, 5000)),
      });
      if (error) throw error;
      return normalizeCrmMatchAuthority(data);
    },

    async linkDealHunterCrmSubmissionIfAuthorityCurrent({
      opportunityId, submissionId, expectedAuthorityRevision, updatedAt = '',
    } = {}) {
      const { data, error } = await client.rpc('link_deal_hunter_crm_submission_if_authority_current_v2', {
        p_opportunity_id: String(opportunityId || '').trim(),
        p_submission_id: submissionId,
        p_expected_authority_revision: expectedAuthorityRevision,
        p_updated_at: updatedAt || new Date().toISOString(),
      });
      if (error) throw projectCrmAuthorityRpcError(error, submissionId);
      if (!data || typeof data !== 'object' || Array.isArray(data)
        || typeof data.opportunity_id !== 'string' || data.opportunity_id !== opportunityId
        || data.primary_submission_id !== submissionId) throw incompleteDealHunterCrmMatchAuthorityError();
      return normalizeDealHunterOpportunityRow(data);
    },

    async getDealHunterOpportunity(opportunityId) {
      if (!opportunityId) return null;
      const { data, error } = await client.from('deal_hunter_opportunities').select('*')
        .eq('opportunity_id', String(opportunityId).trim()).maybeSingle();
      if (error) throw error;
      return normalizeDealHunterOpportunityRow(data);
    },

    async getCurrentDealHunterOpportunity(opportunityId) {
      if (!opportunityId) return null;
      const { data, error } = await client.from('deal_hunter_opportunities').select('*')
        .eq('opportunity_id', String(opportunityId).trim())
        .eq('status', 'active')
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterOpportunityRow(data);
    },

    async readCanonicalCrmOwnershipRevision(opportunityId) {
      if (!opportunityId) return null;
      const { data, error } = await client.from('deal_hunter_crm_ownership_revisions')
        .select('revision,submission_id').eq('opportunity_id', String(opportunityId).trim())
        .order('revision', { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async readPursuitCrmMatchAuthorityFingerprint() {
      const { data, error } = await client.rpc('pursue_cim_crm_match_fingerprint_v1');
      if (error) throw error;
      return typeof data === 'string' && /^[a-f0-9]{32}$/.test(data) ? data : null;
    },

    async getLatestDealHunterMaterialChange({ opportunityId, materialRevision } = {}) {
      if (!opportunityId || !Number.isSafeInteger(Number(materialRevision)) || Number(materialRevision) < 1) return null;
      const { data, error } = await client.from('deal_hunter_freshness_evidence')
        .select('field_key,before_value,after_value,currency,period,source_name,accepted_at')
        .eq('current_canonical_id', String(opportunityId))
        .eq('event_type', 'material_change')
        .eq('material_revision', Number(materialRevision))
        .order('accepted_at', { ascending: false }).order('id').limit(1).maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async getCimStage2SubmissionAuthority() {
      throw new CrmSupersessionUnavailableError();
    },

    async listDealHunterOpportunities({ opportunityIds = [], recipientEmails = [], limit = 1000 } = {}) {
      const ids = normalizeList(opportunityIds);
      const recipients = normalizeList(recipientEmails).map((value) => value.toLowerCase());
      const rows = await collectPagedRows(() => {
        let query = client.from('deal_hunter_opportunities').select('*')
          .order('updated_at', { ascending: false }).order('opportunity_id');
        if (ids.length > 0) query = query.in('opportunity_id', ids);
        if (recipients.length > 0) query = query.in('canonical_recipient', recipients);
        return query;
      }, limit);
      return rows.map(normalizeDealHunterOpportunityRow);
    },

    async listCurrentDealHunterOpportunities({ opportunityIds = [], recipientEmails = [], limit = 1000 } = {}) {
      const ids = normalizeList(opportunityIds);
      const recipients = normalizeList(recipientEmails).map((value) => value.toLowerCase());
      const rows = await collectPagedRows(() => {
        let query = client.from('deal_hunter_opportunities').select('*')
          .eq('status', 'active')
          .order('updated_at', { ascending: false }).order('opportunity_id');
        if (ids.length > 0) query = query.in('opportunity_id', ids);
        if (recipients.length > 0) query = query.in('canonical_recipient', recipients);
        return query;
      }, limit);
      return rows.map(normalizeDealHunterOpportunityRow);
    },

    async listCimStage2IdentityOpportunities({ limit = 5000 } = {}) {
      const { data, error } = await client.from('deal_hunter_opportunities')
        .select('opportunity_id,primary_submission_id')
        .eq('status', 'active')
        .order('updated_at', { ascending: false })
        .order('opportunity_id')
        .limit(Math.max(1, Math.min(Number(limit) || 5000, 100000)));
      if (error) throw error;
      return data || [];
    },

    async listCimStage2EvidenceAliases({ limit = 10000 } = {}) {
      const { data, error } = await client.from('deal_hunter_opportunity_aliases')
        .select('alias_type,alias_value,opportunity_id,deal_hunter_opportunities!inner(status)')
        .eq('deal_hunter_opportunities.status', 'active')
        .order('last_observed_at', { ascending: false })
        .order('alias_key')
        .limit(Math.max(1, Math.min(Number(limit) || 10000, 100000)));
      if (error) throw error;
      return (data || []).map(({ deal_hunter_opportunities: _opportunity, ...alias }) => alias);
    },

    async findDealHunterOpportunityByAliases(aliasKeys = []) {
      const owners = await completeCanonicalAliasOwners(client, aliasKeys);
      if (owners.length > 1) {
        throw canonicalAliasOwnershipError(
          'DEAL_HUNTER_OPPORTUNITY_ALIAS_CONFLICT',
          'Conflicting Deal Hunter opportunity aliases require review.',
          owners.map((owner) => owner.opportunity_id),
        );
      }
      return owners[0] || null;
    },

    async findCurrentDealHunterOpportunityByAliases(aliasKeys = []) {
      const owners = await completeCanonicalAliasOwners(client, aliasKeys);
      if (owners.length > 1) {
        throw canonicalAliasOwnershipError(
          'DEAL_HUNTER_OPPORTUNITY_ALIAS_CONFLICT',
          'Conflicting Deal Hunter opportunity aliases require review.',
          owners.map((owner) => owner.opportunity_id),
        );
      }
      if (owners[0] && owners[0].status !== 'active') {
        const nonCurrentError = new Error('Deal Hunter opportunity alias belongs to a non-current canonical opportunity.');
        nonCurrentError.code = 'DEAL_HUNTER_OPPORTUNITY_NOT_CURRENT';
        nonCurrentError.opportunityId = owners[0].opportunity_id;
        throw nonCurrentError;
      }
      return owners[0] || null;
    },

    async createDealHunterOpportunityWithAliases({
      opportunity = {},
      aliases: records = [],
      existingOwnerMode = 'return-current',
      identityException = null,
    } = {}) {
      const aliases = Array.isArray(records)
        ? records.filter((record) => record?.alias_key && record?.opportunity_id)
        : [];
      if (!opportunity.opportunity_id || opportunity.status !== 'active' || aliases.length === 0) {
        throw new Error('Atomic canonical opportunity creation requires one active opportunity and at least one alias.');
      }
      if (!['return-current', 'conflict'].includes(existingOwnerMode)) {
        throw new Error('Atomic canonical opportunity creation received an unsupported existing-owner mode.');
      }
      const proposedOwnerIds = new Set(aliases.map((record) => record.opportunity_id));
      if (proposedOwnerIds.size !== 1 || !proposedOwnerIds.has(opportunity.opportunity_id)) {
        throw new Error('Atomic canonical opportunity aliases must target the proposed opportunity.');
      }
      const { data, error } = await client.rpc('create_deal_hunter_opportunity_with_aliases', {
        p_opportunity: opportunity,
        p_aliases: aliases,
        p_existing_owner_mode: existingOwnerMode,
        p_identity_exception: identityException,
      });
      if (error) throw error;
      return {
        created: Boolean(data?.created),
        linked: Boolean(data?.linked),
        conflict: data?.conflict || null,
        opportunity: normalizeDealHunterOpportunityRow(data?.opportunity),
        aliases: (data?.aliases || []).map(normalizeDealHunterOpportunityAliasRow),
        identityException: normalizeDealHunterIdentityExceptionRow(
          data?.identityException || data?.identity_exception,
        ),
      };
    },

    async markDealHunterOpportunityDiscoveryPending({ opportunityId, createdAt } = {}) {
      const { data, error } = await client.rpc('mark_deal_hunter_opportunity_discovery_pending', {
        p_opportunity_id: String(opportunityId || '').trim(),
        p_created_at: String(createdAt || '').trim(),
      });
      if (error) throw error;
      return normalizeDealHunterOpportunityRow(data);
    },

    async upsertDealHunterOpportunity(record = {}) {
      const payload = {
        ...record,
        canonical_recipient: record.canonical_recipient || null,
        canonical_location: record.canonical_location || null,
        primary_submission_id: record.primary_submission_id || null,
        metadata: typeof record.metadata === 'object' && record.metadata !== null ? record.metadata : {},
      };
      const { data, error } = await client.rpc('upsert_deal_hunter_opportunity', {
        p_record: payload,
      });
      if (error) throw error;
      return normalizeDealHunterOpportunityRow(data);
    },

    async listDealHunterOpportunityFacts(opportunityId, { limit = 500 } = {}) {
      const { data, error } = await client
        .from('deal_hunter_opportunity_facts')
        .select('*')
        .eq('opportunity_id', String(opportunityId || '').trim())
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(Number.isFinite(Number(limit)) ? Math.max(1, Math.min(Math.trunc(Number(limit)), 500)) : 500);
      if (error) throw error;
      return (data || []).map(normalizeDealHunterOpportunityFactRow);
    },

    async upsertDealHunterOpportunityFact(fact = {}) {
      const record = normalizeOperatorOpportunityFactRecord(fact);
      const { data, error } = await client
        .rpc('upsert_deal_hunter_opportunity_fact', {
          p_fact: record,
        });
      if (error) throw error;
      return normalizeDealHunterOpportunityFactRow(data);
    },

    async insertCurrentDealHunterOpportunityFact(fact = {}, {
      expectedCampaignAuthorityRevision,
      expectedPrimarySubmissionId = null,
      expectedSubmissionFactSnapshot = null,
      idempotencyKeyDigest,
      requestDigest,
    } = {}) {
      const record = normalizeOperatorOpportunityFactRecord(fact);
      const expectedRevision = Number(expectedCampaignAuthorityRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw new Error('Opportunity fact expected revision must be a positive integer.');
      }
      const expectedSubmissionId = expectedPrimarySubmissionId === null
        ? null : String(expectedPrimarySubmissionId || '').trim();
      const expectedSnapshot = expectedSubmissionFactSnapshot === null ? null : expectedSubmissionFactSnapshot;
      if ((expectedSubmissionId === null) !== (expectedSnapshot === null)
        || (expectedSnapshot !== null && (
          typeof expectedSnapshot !== 'object' || Array.isArray(expectedSnapshot)
          || Object.keys(expectedSnapshot).sort().join(',') !== [...opportunityFactCrmSnapshotFields].sort().join(',')
          || Object.values(expectedSnapshot).some((value) => value !== null
            && (typeof value !== 'string' || [...value].length > 4000))
        ))) {
        throw new Error('Opportunity fact expected submission revision is invalid.');
      }
      if (![idempotencyKeyDigest, requestDigest].every((digest) =>
        typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest))) {
        throw new Error('Opportunity fact idempotency authority is invalid.');
      }
      const { data, error } = await client.rpc('insert_current_deal_hunter_opportunity_fact', {
        p_fact: record,
        p_expected_campaign_authority_revision: expectedRevision,
        p_expected_primary_submission_id: expectedSubmissionId,
        p_expected_submission_fact_snapshot: expectedSnapshot,
        p_idempotency_key_digest: idempotencyKeyDigest,
        p_request_digest: requestDigest,
      });
      if (error) throw error;
      return normalizeDealHunterOpportunityFactRow(data);
    },

    async listDealHunterOpportunitySourceObservations(opportunityId, { limit = 500 } = {}) {
      const { data, error } = await client
        .from('deal_hunter_opportunity_source_observations')
        .select('*')
        .eq('opportunity_id', String(opportunityId || '').trim())
        .order('observed_at', { ascending: false })
        .order('id')
        .limit(Number.isFinite(Number(limit)) ? Math.max(1, Math.min(Math.trunc(Number(limit)), 500)) : 500);
      if (error) throw error;
      return (data || []).map(normalizeDealHunterOpportunitySourceObservationRow);
    },

    async getDealHunterAnnualProfitEvidence({ opportunityId, acceptedEvidenceId, sourceId, sourceRecordId, value } = {}) {
      const id = String(opportunityId || '').trim();
      const evidenceId = String(acceptedEvidenceId || '').trim();
      const source = String(sourceId || '').trim();
      const record = String(sourceRecordId || '').trim();
      const amount = Number(value);
      if (!id || !evidenceId || !source || !record || !Number.isFinite(amount)) return null;
      const { data: core, error: coreError } = await client
        .from('deal_hunter_freshness_evidence')
        .select('run_id,source_id,source_record_id,event_ordinal,event_type,field_key,current_canonical_id')
        .eq('id', evidenceId)
        .maybeSingle();
      if (coreError) throw coreError;
      if (!core || core.source_id !== source || core.source_record_id !== record
        || core.event_type !== 'accepted_source_record' || core.field_key !== ''
        || core.current_canonical_id !== id || !Number.isSafeInteger(core.event_ordinal)) return null;
      const { data: evidence, error: evidenceError } = await client
        .from('deal_hunter_freshness_evidence')
        .select('metric,period,currency')
        .eq('run_id', core.run_id)
        .eq('source_id', core.source_id)
        .eq('source_record_id', core.source_record_id)
        .eq('event_ordinal', core.event_ordinal)
        .eq('current_canonical_id', id)
        .eq('event_type', 'accepted_source_record')
        .eq('field_key', 'annual_profit')
        .eq('after_value', amount)
        .order('accepted_at', { ascending: false })
        .order('id')
        .limit(1)
        .maybeSingle();
      if (evidenceError) throw evidenceError;
      return evidence || null;
    },

    async bindAcceptedDealHunterFreshness({ importId, opportunityId, sourceRecordId, expectedGeneration, snapshot } = {}) {
      const normalizedSnapshot = normalizeOpportunitySourceObservationSnapshot(snapshot);
      const runId = String(importId || '').trim();
      const canonicalId = String(opportunityId || '').trim();
      const recordId = String(sourceRecordId || '').trim();
      if (!runId || !canonicalId || !recordId || normalizedSnapshot.source_id !== 'deal-os-export'
        || normalizedSnapshot.opportunity_id !== canonicalId || normalizedSnapshot.source_record_id !== recordId
        || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
        throw new Error('Deal OS freshness binding identity does not match the accepted source record.');
      }
      const { data, error } = await client.rpc('bind_accepted_deal_hunter_freshness_v1', {
        p_import_id: runId,
        p_opportunity_id: canonicalId,
        p_source_record_id: recordId,
        p_expected_generation: expectedGeneration,
        p_snapshot: normalizedSnapshot,
      });
      if (error) throw error;
      return data;
    },

    async upsertDealHunterOpportunitySourceObservation(observation = {}) {
      const normalizedObservation = normalizeOpportunitySourceObservation(observation);
      const { data, error } = await client
        .rpc('upsert_deal_hunter_opportunity_source_observation', {
          p_id: normalizedObservation.id,
          p_opportunity_id: normalizedObservation.opportunity_id,
          p_source_id: normalizedObservation.source_id,
          p_source_name: normalizedObservation.source_name,
          p_source_record_id: normalizedObservation.source_record_id,
          p_field: normalizedObservation.field,
          p_value: normalizedObservation.value,
          p_observed_at: normalizedObservation.observed_at,
          p_created_at: normalizedObservation.created_at,
          p_updated_at: normalizedObservation.updated_at,
        });
      if (error) throw error;
      return normalizeDealHunterOpportunitySourceObservationRow(data);
    },

    async replaceDealHunterOpportunitySourceObservationSnapshot(snapshot = {}) {
      const normalizedSnapshot = normalizeOpportunitySourceObservationSnapshot(snapshot);
      const { data, error } = await client
        .rpc('replace_deal_hunter_opportunity_source_observation_snapshot', {
          p_opportunity_id: normalizedSnapshot.opportunity_id,
          p_source_id: normalizedSnapshot.source_id,
          p_source_name: normalizedSnapshot.source_name,
          p_source_record_id: normalizedSnapshot.source_record_id,
          p_observations: normalizedSnapshot.observations,
        });
      if (error) throw error;
      return (data || []).map(normalizeDealHunterOpportunitySourceObservationRow);
    },

    async replaceDealHunterOpportunitySourceSnapshot() {
      throw new Error('Complete per-opportunity source snapshot replacement is not admitted.');
    },

    async replaceDealHunterSourceSnapshot(snapshot = {}) {
      normalizeDealHunterSourceSnapshot(snapshot);
      throw new Error('Complete Google Sheet source snapshot admission is required.');
    },

    async replaceAdmittedCompleteGoogleSheetSourceSnapshot(snapshot = {}) {
      const admission = consumeCompleteGoogleSheetSourceSnapshotAdmission({
        admission: snapshot.admission,
        snapshot,
      });
      const normalizedSnapshot = normalizeCompleteGoogleSheetFreshnessSnapshot(snapshot);
      if (admission.run) {
        const { data, error } = await client.rpc('accept_admitted_complete_google_sheet_freshness_v1', {
          p_admission: admission,
          p_records_text: JSON.stringify(normalizedSnapshot.unresolved.length
            ? { records: normalizedSnapshot.records, unresolved: normalizedSnapshot.unresolved }
            : normalizedSnapshot.records),
        });
        if (error) throw error;
        return data;
      }
      const { data, error } = await client
        .rpc('replace_admitted_complete_google_sheet_source_snapshot', {
          p_admission: admission,
          p_records: normalizedSnapshot.records.map(({ freshness_evidence: _freshnessEvidence, ...record }) => record),
        });
      if (error) throw error;
      return (data || []).map(normalizeDealHunterOpportunitySourceObservationRow);
    },

    async listDealHunterOpportunityAliases({ opportunityIds = [], aliasKeys = [], limit = 5000 } = {}) {
      const ids = normalizeList(opportunityIds);
      const keys = normalizeList(aliasKeys);
      const rows = await collectPagedRows(() => {
        let query = client.from('deal_hunter_opportunity_aliases').select('*')
          .order('last_observed_at', { ascending: false }).order('id');
        if (ids.length > 0) query = query.in('opportunity_id', ids);
        if (keys.length > 0) query = query.in('alias_key', keys);
        return query;
      }, limit);
      return rows.map(normalizeDealHunterOpportunityAliasRow);
    },

    async upsertDealHunterOpportunityAlias(record = {}) {
      const payload = {
        ...record,
        source: record.source || null,
        resolved_by: record.resolved_by || null,
        metadata: record.metadata || {},
      };
      const { data, error } = await client.rpc('link_deal_hunter_opportunity_aliases', {
        p_aliases: [payload],
      });
      if (error) throw error;
      if (data?.linked === false) {
        const conflict = await client.from('deal_hunter_opportunity_aliases').select('*')
          .eq('alias_key', record.alias_key).single();
        if (conflict.error) throw conflict.error;
        return normalizeDealHunterOpportunityAliasRow(conflict.data);
      }
      return normalizeDealHunterOpportunityAliasRow(data?.aliases?.[0]);
    },

    async linkDealHunterOpportunityAliases(records = []) {
      const aliases = Array.isArray(records) ? records.filter((record) => record?.alias_key && record?.opportunity_id) : [];
      if (aliases.length === 0) return { linked: true, conflict: null, aliases: [] };
      const opportunityIds = new Set(aliases.map((record) => record.opportunity_id));
      if (opportunityIds.size !== 1) throw new Error('A canonical alias batch must target exactly one opportunity.');
      const { data, error } = await client.rpc('link_deal_hunter_opportunity_aliases', {
        p_aliases: aliases.map((record) => ({
          ...record,
          source: record.source || null,
          resolved_by: record.resolved_by || null,
          metadata: record.metadata || {},
        })),
      });
      if (error) throw error;
      if (data?.linked === false) {
        return {
          linked: false,
          conflict: {
            opportunity_id: data.conflictOpportunityId || '',
            alias_key: data.conflictAliasKey || '',
          },
          aliases: [],
        };
      }
      return {
        linked: true,
        conflict: null,
        aliases: (data?.aliases || []).map(normalizeDealHunterOpportunityAliasRow),
      };
    },

    async upsertDealHunterIdentityException(record = {}) {
      const payload = {
        ...record,
        candidate_opportunity_ids: Array.isArray(record.candidate_opportunity_ids) ? record.candidate_opportunity_ids : [],
        metadata: record.metadata || {},
      };
      const { data, error } = await client.from('deal_hunter_identity_exceptions')
        .upsert(payload, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return normalizeDealHunterIdentityExceptionRow(data);
    },

    async listDealHunterIdentityExceptions({ statuses = [], limit = 1000 } = {}) {
      const safeStatuses = normalizeList(statuses, 20);
      let query = client.from('deal_hunter_identity_exceptions').select('*')
        .order('updated_at', { ascending: false }).limit(Math.max(1, Math.min(Number(limit) || 1000, 100000)));
      if (safeStatuses.length > 0) query = query.in('status', safeStatuses);
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map(normalizeDealHunterIdentityExceptionRow);
    },

    async listCimStage2IdentityExceptions({ statuses = [], limit = 5000 } = {}) {
      const safeStatuses = normalizeList(statuses, 20);
      let query = client.from('deal_hunter_identity_exceptions')
        .select('id,status,created_at,updated_at')
        .order('updated_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 5000, 100000)));
      if (safeStatuses.length > 0) query = query.in('status', safeStatuses);
      const { data, error } = await query;
      if (error) throw error;
      return data || [];
    },

    async claimDealHunterCimOpportunity({ opportunityId = '', requestId = '', recipientEmail = '', allowedRequestIds = [], nowIso = '', metadata = {} } = {}) {
      if (!opportunityId || !requestId || !recipientEmail || !nowIso) return { claimed: false, reason: 'invalid-claim', claim: null };
      const { data, error } = await client.rpc('claim_deal_hunter_cim_opportunity', {
        p_opportunity_id: opportunityId,
        p_request_id: requestId,
        p_recipient_email: String(recipientEmail).toLowerCase(),
        p_allowed_request_ids: normalizeList(allowedRequestIds),
        p_claimed_at: nowIso,
        p_metadata: metadata || {},
      });
      if (error) throw error;
      return { claimed: Boolean(data?.claimed), reason: data?.reason || '', claim: data?.claim || null };
    },

    async releaseDealHunterCimOpportunityClaim({ opportunityId = '', requestId = '' } = {}) {
      if (!opportunityId || !requestId) return { released: false };
      // Only an exact claim that never produced a request row can be released:
      // a claim backing durable legacy history stays in place.
      const { data: requestRows, error: requestError } = await client.from('deal_hunter_cim_requests')
        .select('id').eq('id', requestId).limit(1);
      if (requestError) throw requestError;
      if ((requestRows || []).length > 0) return { released: false };
      const { data, error } = await client.from('deal_hunter_cim_opportunity_claims').delete()
        .eq('opportunity_id', opportunityId).eq('request_id', requestId).select('opportunity_id');
      if (error) throw error;
      return { released: (data || []).length > 0 };
    },

    async getDealHunterCimOpportunityClaim(opportunityId) {
      if (!opportunityId) return null;
      const { data, error } = await client.from('deal_hunter_cim_opportunity_claims').select('*')
        .eq('opportunity_id', opportunityId).maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async getDealHunterCimRecipientClaim(recipientEmail) {
      const recipient = String(recipientEmail || '').trim().toLowerCase();
      if (!recipient) return null;
      const { data, error } = await client.from('deal_hunter_cim_recipient_claims').select('*')
        .eq('recipient_email', recipient).maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async claimDealHunterCimRecipient({ recipientEmail = '', requestId = '', opportunityId = '', nowIso = '', expiresAt = '', metadata = {} } = {}) {
      if (!recipientEmail || !requestId || !opportunityId || !nowIso || !expiresAt) return { claimed: false, reason: 'invalid-claim' };
      const { data, error } = await client.rpc('claim_deal_hunter_cim_recipient', {
        p_recipient_email: String(recipientEmail).trim().toLowerCase(),
        p_request_id: requestId,
        p_opportunity_id: opportunityId,
        p_claimed_at: nowIso,
        p_expires_at: expiresAt,
        p_metadata: metadata || {},
      });
      if (error) throw error;
      return { claimed: Boolean(data?.claimed), reason: data?.reason || '', claim: data?.claim || null };
    },

    async releaseDealHunterCimRecipientClaim({ recipientEmail = '', requestId = '' } = {}) {
      if (!recipientEmail || !requestId) return false;
      const { data, error } = await client.from('deal_hunter_cim_recipient_claims').delete()
        .eq('recipient_email', String(recipientEmail).trim().toLowerCase()).eq('request_id', requestId).select('recipient_email');
      if (error) throw error;
      return (data || []).length > 0;
    },

    async upsertDealHunterCimRecipientOverride(record = {}) {
      const { data, error } = await client.rpc('upsert_deal_hunter_cim_recipient_override', {
        p_record: {
          ...record,
          recipient_email: String(record.recipient_email || '').toLowerCase(),
          metadata: record.metadata || {},
        },
      });
      if (error) throw error;
      return data;
    },

    async getActiveDealHunterCimRecipientOverride({ opportunityId = '', recipientEmail = '', nowIso = '' } = {}) {
      const { data, error } = await client.from('deal_hunter_cim_recipient_overrides')
        .select('*,deal_hunter_opportunities!inner(status)')
        .eq('opportunity_id', opportunityId).eq('recipient_email', String(recipientEmail).toLowerCase())
        .eq('deal_hunter_opportunities.status', 'active')
        .is('consumed_at', null).gt('expires_at', nowIso).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      if (!data) return null;
      const { deal_hunter_opportunities: _opportunity, ...override } = data;
      return override;
    },

    async consumeDealHunterCimRecipientOverride(id, consumedAt) {
      const { data, error } = await client.from('deal_hunter_cim_recipient_overrides')
        .update({ consumed_at: consumedAt }).eq('id', id).is('consumed_at', null).select().maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async getDealHunterCimSafetySettings() {
      const { data, error } = await client.from('deal_hunter_cim_safety_settings').select('*').eq('id', 'global').maybeSingle();
      if (error) throw error;
      return normalizeDealHunterCimSafetySettingsRow(data);
    },

    async upsertDealHunterCimSafetySettings(settings = {}) {
      const payload = {
        id: 'global',
        updated_at: settings.updated_at || new Date().toISOString(),
        outreach_paused: Boolean(settings.outreach_paused),
        updated_by: settings.updated_by || null,
        metadata: settings.metadata || {},
      };
      const { data, error } = await client.from('deal_hunter_cim_safety_settings')
        .upsert(payload, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return normalizeDealHunterCimSafetySettingsRow(data);
    },

    async upsertDealHunterCimRepairManifest(record = {}) {
      const { data, error } = await client.from('deal_hunter_cim_repair_manifests')
        .upsert({ ...record, manifest: record.manifest || {}, metadata: record.metadata || {} }, { onConflict: 'id' }).select().single();
      if (error) throw error;
      return normalizeDealHunterCimRepairManifestRow(data);
    },

    async listDealHunterCimRepairManifests({ limit = 100 } = {}) {
      const { data, error } = await client.from('deal_hunter_cim_repair_manifests').select('*')
        .order('created_at', { ascending: false }).limit(Math.max(1, Math.min(Number(limit) || 100, 1000)));
      if (error) throw error;
      return (data || []).map(normalizeDealHunterCimRepairManifestRow);
    },

    async applyDealHunterCimIdentityRepair(batch = {}) {
      const { data, error } = await client.rpc('apply_deal_hunter_cim_identity_repair', { repair_batch: batch });
      if (error) throw error;
      return data || {};
    },

    async getDealHunterCimRequestById(id) {
      if (!id) return null;
      const { data, error } = await client
        .from('deal_hunter_cim_requests')
        .select('*')
        .eq('id', String(id).trim())
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterCimRequestRow(data);
    },

    async getDealHunterCimRequestByReplyToAddress(replyToAddress, requestToken = '') {
      const normalizedAddress = String(replyToAddress || '').trim().toLowerCase();
      if (normalizedAddress) {
        const exact = await client
          .from('deal_hunter_cim_requests')
          .select('*')
          .eq('reply_to_address', normalizedAddress)
          .order('created_at', { ascending: true })
          .limit(1)
          .maybeSingle();
        if (exact.error) throw exact.error;
        if (exact.data) return normalizeDealHunterCimRequestRow(exact.data);
      }

      const token = String(requestToken || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64);
      if (!token) return null;
      const { data, error } = await client
        .from('deal_hunter_cim_requests')
        .select('*')
        .ilike('id', `${token}%`)
        .order('created_at', { ascending: true })
        .limit(2);
      if (error) throw error;
      return data?.length === 1 ? normalizeDealHunterCimRequestRow(data[0]) : null;
    },

    async getDealHunterCimRequest({ dealKey = '', recipientEmail = '' } = {}) {
      const normalizedEmail = String(recipientEmail || '').trim().toLowerCase();

      if (!dealKey || !normalizedEmail) {
        return null;
      }

      const { data, error } = await client
        .from('deal_hunter_cim_requests')
        .select('*')
        .eq('deal_key', dealKey)
        .eq('recipient_email', normalizedEmail)
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        throw error;
      }

      return normalizeDealHunterCimRequestRow(data);
    },

    async listDealHunterCimRequests({
      dealKeys = [],
      opportunityIds = [],
      recipientEmails = [],
      statuses = [],
      dueBefore = '',
      detailAuthority = false,
      limit = 1000,
    } = {}) {
      const keys = normalizeList(dealKeys);
      const canonicalIds = normalizeList(opportunityIds);
      const recipients = normalizeList(recipientEmails).map((value) => value.toLowerCase());
      const safeStatuses = normalizeList(statuses);

      const safeLimit = Math.max(1, Math.min(Number(limit) || 1000, 100000));
      if (
        detailAuthority === true
        && canonicalIds.length > 0
        && keys.length === 0
        && recipients.length === 0
        && safeStatuses.length === 0
        && !dueBefore
      ) {
        const { data, error } = await client.rpc('list_deal_hunter_cim_detail_authority', {
          p_opportunity_ids: canonicalIds,
          p_limit: safeLimit,
        });
        if (error) throw error;
        return (data || []).map(normalizeDealHunterCimRequestRow);
      }
      const pageSize = Math.min(1000, safeLimit);
      const rows = [];
      for (let offset = 0; offset < safeLimit; offset += pageSize) {
        let query = client
          .from('deal_hunter_cim_requests')
          .select('*')
          .order('updated_at', { ascending: false, nullsFirst: false })
          .order('id', { ascending: true, nullsFirst: false });
        if (keys.length > 0) query = query.in('deal_key', keys);
        if (canonicalIds.length > 0) query = query.in('opportunity_id', canonicalIds);
        if (recipients.length > 0) query = query.in('recipient_email', recipients);
        if (safeStatuses.length > 0) query = query.in('status', safeStatuses);
        if (dueBefore) query = query.lte('next_follow_up_at', dueBefore);
        const upperBound = Math.min(safeLimit, offset + pageSize) - 1;
        const { data, error } = await query.range(offset, upperBound);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < upperBound - offset + 1) break;
      }
      return rows.map(normalizeDealHunterCimRequestRow);
    },

    async listCimStage2MetricRequests({ limit = 10000 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 10000, 100000));
      const pageSize = Math.min(1000, safeLimit);
      const rows = [];
      for (let offset = 0; offset < safeLimit; offset += pageSize) {
        const upperBound = Math.min(safeLimit, offset + pageSize) - 1;
        const { data, error } = await client.from('deal_hunter_cim_requests')
          .select('id,created_at,updated_at,deal_key,opportunity_id,recipient_email,status,provider_message_id,follow_up_count,last_follow_up_at,next_follow_up_at,responded_at,submission_id,request_state,delivery_state,delivery_state_at,follow_up_state,first_requested_at,first_provider_accepted_at,delivered_at,last_activity_at,initial_communication_id:metadata->>initialCommunicationId,metric_follow_ups:metadata->followUps')
          .order('updated_at', { ascending: false })
          .order('id', { ascending: true })
          .range(offset, upperBound);
        if (error) throw error;
        rows.push(...(data || []).map((request) => ({
          ...request,
          metadata: {
            initialCommunicationId: request.initial_communication_id || '',
            followUps: Array.isArray(request.metric_follow_ups) ? request.metric_follow_ups.map((followUp) => ({
              number: followUp?.number,
              status: followUp?.status,
              communicationId: followUp?.communicationId || '',
              providerMessageId: followUp?.providerMessageId || '',
              acceptedAt: followUp?.acceptedAt || '',
              attemptedAt: followUp?.attemptedAt || '',
            })) : [],
          },
        })));
        if (!data || data.length < upperBound - offset + 1) break;
      }
      return rows;
    },

    async getLatestDealHunterCimRequestForSubmission(submissionId) {
      const normalizedId = String(submissionId || '').trim();
      if (!normalizedId) return null;
      const { data, error } = await client
        .from('deal_hunter_cim_requests')
        .select('*')
        .eq('submission_id', normalizedId)
        .order('updated_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      return normalizeDealHunterCimRequestRow(data);
    },

    async listDealHunterCimRequestHistory({
      page = 1,
      pageSize = 25,
      search = '',
      requestStates = [],
      deliveryStates = [],
      statuses = [],
      replyState = '',
      followUpState = '',
      sort = 'last-activity',
      direction = 'desc',
    } = {}) {
	      const safePage = normalizePage(page);
      const safePageSize = Math.max(1, Math.min(Number(pageSize) || 25, 100));
      const safeDeliveryStates = normalizeList(deliveryStates, 20).map((value) => value.replaceAll('_', '-'));
      const normalizedFollowUpState = String(followUpState || '').trim().toLowerCase().replaceAll('_', '-');
      const { data, error } = await client.rpc('list_deal_hunter_cim_request_history', {
        p_page: safePage,
        p_page_size: safePageSize,
        p_search: String(search || '').trim().slice(0, 500),
        p_request_states: normalizeList(requestStates, 20),
        p_delivery_states: safeDeliveryStates,
        p_statuses: normalizeList(statuses, 20),
        p_reply_state: String(replyState || '').trim().toLowerCase(),
        p_follow_up_state: normalizedFollowUpState,
        p_sort: ['first-request', 'last-activity', 'failure'].includes(sort) ? sort : 'last-activity',
        p_direction: String(direction).toLowerCase() === 'asc' ? 'asc' : 'desc',
      });
      if (error) throw error;
      const result = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      const counts = result.counts && typeof result.counts === 'object' ? result.counts : {};
      return {
        rows: Array.isArray(result.rows) ? result.rows.map(normalizeDealHunterCimRequestRow) : [],
        total: Number(result.total || 0),
        page: Number(result.page || safePage),
        pageSize: Number(result.pageSize || result.page_size || safePageSize),
        counts: {
          ready: Number(counts.ready || 0),
          pending: Number(counts.pending || 0),
          accepted: Number(counts.accepted || 0),
          delivered: Number(counts.delivered || 0),
          deliveryIssue: Number(counts.deliveryIssue || counts.delivery_issue || 0),
          replied: Number(counts.replied || 0),
        },
      };
    },

	    async upsertDealHunterCimRequest(request = {}) {
	      const safeRequest = safeDealHunterCimRequest(request);
	      const { data, error } = await client.rpc('upsert_deal_hunter_cim_request', {
	        p_request: safeRequest,
	      });

	      if (error) {
	        throw error;
	      }

	      return normalizeDealHunterCimRequestRow(data);
	    },

	    async claimDealHunterCimRequest(request = {}, { pendingCutoff = '' } = {}) {
	      const safeRequest = safeDealHunterCimRequest(request);
	      const { data, error } = await client.rpc('claim_deal_hunter_cim_request', {
	        p_request: safeRequest,
	        p_pending_cutoff: pendingCutoff || null,
	      });
	      if (error) throw error;
	      const result = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
	      return {
	        claimed: Boolean(result.claimed),
	        reason: result.reason || '',
	        request: result.request ? normalizeDealHunterCimRequestRow(result.request) : null,
	      };
	    },

      async startDealHunterManualFollowUps({
        requestId = '',
        expectedRequestUpdatedAt = '',
        expectedSubmissionId = '',
        expectedSubmissionUpdatedAt = '',
        marker = {},
        nextFollowUpAt = '',
        activity = null,
      } = {}) {
        if (!requestId || !expectedRequestUpdatedAt || !expectedSubmissionId
          || !expectedSubmissionUpdatedAt || !nextFollowUpAt || !activity) {
          return normalizeDealHunterManualFollowUpResult({ reason: 'invalid-input' });
        }
        const { data, error } = await client.rpc('start_deal_hunter_manual_follow_ups', {
          p_request_id: requestId,
          p_expected_request_updated_at: expectedRequestUpdatedAt,
          p_expected_submission_id: expectedSubmissionId,
          p_expected_submission_updated_at: expectedSubmissionUpdatedAt,
          p_marker: marker,
          p_next_follow_up_at: nextFollowUpAt,
          p_activity: activity,
        });
        if (error) throw error;
        return normalizeDealHunterManualFollowUpResult(data);
      },

      async stopDealHunterManualFollowUps({
        requestId = '',
        expectedRequestUpdatedAt = '',
        expectedSubmissionId = '',
        expectedSubmissionUpdatedAt = '',
        stoppedAt = '',
        stoppedBy = '',
        reason = '',
        activity = null,
      } = {}) {
        if (!requestId || !expectedRequestUpdatedAt || !expectedSubmissionId
          || !expectedSubmissionUpdatedAt || !stoppedAt || !stoppedBy || !activity) {
          return normalizeDealHunterManualFollowUpResult({ reason: 'invalid-input' });
        }
        const { data, error } = await client.rpc('stop_deal_hunter_manual_follow_ups', {
          p_request_id: requestId,
          p_expected_request_updated_at: expectedRequestUpdatedAt,
          p_expected_submission_id: expectedSubmissionId,
          p_expected_submission_updated_at: expectedSubmissionUpdatedAt,
          p_stopped_at: stoppedAt,
          p_stopped_by: stoppedBy,
          p_reason: reason,
          p_activity: activity,
        });
        if (error) throw error;
        return normalizeDealHunterManualFollowUpResult(data);
      },

      async claimDealHunterApprovedFollowUp({
        requestId = '',
        expectedRequestUpdatedAt = '',
        expectedSubmissionId = '',
        expectedSubmissionUpdatedAt = '',
        expectedFollowUpCount = null,
        expectedFollowUpNumber = null,
        expectedNextFollowUpAt = '',
        claimedAt = '',
      } = {}) {
        if (!requestId || !expectedRequestUpdatedAt || !expectedSubmissionId
          || !expectedSubmissionUpdatedAt || !expectedNextFollowUpAt || !claimedAt
          || !Number.isInteger(expectedFollowUpCount) || !Number.isInteger(expectedFollowUpNumber)) {
          return normalizeDealHunterManualFollowUpResult({ reason: 'invalid-input' });
        }
        const { data, error } = await client.rpc('claim_deal_hunter_approved_follow_up', {
          p_request_id: requestId,
          p_expected_request_updated_at: expectedRequestUpdatedAt,
          p_expected_submission_id: expectedSubmissionId,
          p_expected_submission_updated_at: expectedSubmissionUpdatedAt,
          p_expected_follow_up_count: expectedFollowUpCount,
          p_expected_follow_up_number: expectedFollowUpNumber,
          p_expected_next_follow_up_at: expectedNextFollowUpAt,
          p_claimed_at: claimedAt,
        });
        if (error) throw error;
        return normalizeDealHunterManualFollowUpResult(data);
      },

      async finalizeDealHunterApprovedFollowUp({
        requestId = '',
        expectedRequestUpdatedAt = '',
        expectedSubmissionId = '',
        expectedFollowUpNumber = null,
        expectedCommunicationId = '',
        outcome = '',
        acceptedAt = null,
        nextFollowUpAt = null,
        activity = null,
      } = {}) {
        if (!requestId || !expectedRequestUpdatedAt || !expectedSubmissionId
          || !expectedCommunicationId || !Number.isInteger(expectedFollowUpNumber) || !activity) {
          return normalizeDealHunterManualFollowUpResult({ reason: 'invalid-input' });
        }
        const { data, error } = await client.rpc('finalize_deal_hunter_approved_follow_up', {
          p_request_id: requestId,
          p_expected_request_updated_at: expectedRequestUpdatedAt,
          p_expected_submission_id: expectedSubmissionId,
          p_expected_follow_up_number: expectedFollowUpNumber,
          p_expected_communication_id: expectedCommunicationId,
          p_outcome: outcome,
          p_accepted_at: acceptedAt,
          p_next_follow_up_at: nextFollowUpAt,
          p_activity: activity,
        });
        if (error) throw error;
        return normalizeDealHunterManualFollowUpResult(data);
      },

	    async claimDealHunterCimFollowUpRequest({ id = '', dueBefore = '', staleBefore = '', nowIso = '' } = {}) {
	      if (!id || !dueBefore || !nowIso) {
	        return { claimed: false, request: null };
	      }

	      const { data, error } = await client.rpc('claim_deal_hunter_cim_follow_up_request', {
	        p_request_id: id,
	        p_due_before: dueBefore,
	        p_stale_before: staleBefore || null,
	        p_claimed_at: nowIso,
	      });
	      if (error) throw error;
	      const result = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
	      return {
	        claimed: Boolean(result.claimed),
	        reason: result.reason || '',
	        request: result.request ? normalizeDealHunterCimRequestRow(result.request) : null,
	      };
	    },

	    async renewDealHunterCimRequestClaim({ id = '', expectedUpdatedAt = '', expectedStatus = '', nowIso = '' } = {}) {
	      if (!id || !expectedUpdatedAt || !expectedStatus || !nowIso) {
	        return { renewed: false, reason: 'invalid-claim', request: null };
	      }

	      const { data, error } = await client.rpc('renew_deal_hunter_cim_request_claim', {
	        p_request_id: id,
	        p_expected_updated_at: expectedUpdatedAt,
	        p_expected_status: expectedStatus,
	        p_renewed_at: nowIso,
	      });
	      if (error) throw error;
	      const result = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
	      return {
	        renewed: Boolean(result.renewed),
	        reason: result.reason || '',
	        request: result.request ? normalizeDealHunterCimRequestRow(result.request) : null,
	      };
	    },

    async getDealHunterDisposition({ id = '', dealKey = '' } = {}) {
      if (!id && !dealKey) return null;
      let query = client.from('deal_hunter_dispositions').select('*');
      query = id ? query.eq('id', id) : query.eq('deal_key', dealKey);
      const { data, error } = await query.limit(1).maybeSingle();
      if (error) throw error;
      return normalizeDealHunterDispositionRow(data);
    },

    async restoreCurrentUnlinkedOpportunity(input) {
      normalizeCurrentUnlinkedRestore(input);
      const { data, error } = await client.rpc('restore_current_unlinked_opportunity', { p_input: input });
      if (error) throw error;
      return data;
    },

    async upsertDealHunterDisposition(record = {}) {
      const payload = safeDealHunterDisposition(record);
      const { data, error } = await client
        .from('deal_hunter_dispositions')
        .upsert(payload, { onConflict: 'deal_key' })
        .select()
        .single();
      if (error) throw error;
      return normalizeDealHunterDispositionRow(data);
    },

    async listDealHunterDispositions({ dealKeys = [], statuses = [], activeOnly = false, limit = 1000 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 1000, 5000));
      let query = client
        .from('deal_hunter_dispositions')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(safeLimit);
      const keys = normalizeList(dealKeys);
      const safeStatuses = normalizeList(statuses, 20);
      if (keys.length > 0) query = query.in('deal_key', keys);
      if (safeStatuses.length > 0) query = query.in('disposition', safeStatuses);
      else if (activeOnly) query = query.eq('disposition', 'dismissed');
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map(normalizeDealHunterDispositionRow);
    },

    async claimScheduledJob({
      jobKey = '',
      jobName = '',
      triggeredBy = '',
      claimToken = '',
      nowIso = '',
      staleBefore = '',
      retryDueAt = '',
      metadata = {},
    } = {}) {
      if (!jobKey || !jobName || !nowIso) return scheduledJobFailure('missing');
      const legacyMode = !claimToken && !retryDueAt;
      const safeJobKey = normalizeScheduledJobText(jobKey, 'Scheduled-job key', 240);
      const safeJobName = normalizeScheduledJobText(jobName, 'Scheduled-job name', 120);
      const safeTriggeredBy = normalizeScheduledJobText(
        triggeredBy,
        'Scheduled-job trigger',
        200,
        { required: false },
      );
      const safeClaimToken = normalizeScheduledJobToken(claimToken, { generate: true });
      const safeNow = normalizeCanonicalUtcIso(nowIso, 'Scheduled-job claim time');
      const safeStaleBefore = staleBefore
        ? normalizeCanonicalUtcIso(staleBefore, 'Scheduled-job stale cutoff')
        : null;
      const safeRetryDueAt = retryDueAt
        ? normalizeCanonicalUtcIso(retryDueAt, 'Scheduled-job retry cutoff')
        : null;
      const safeMetadata = normalizeScheduledJobMetadata(metadata, 'Scheduled-job claim metadata');
      if (!scheduledJobMetadataFits({
        ...safeMetadata,
        claimToken: safeClaimToken,
        claimedAt: safeNow,
      })) return scheduledJobFailure();
      const { data, error } = await client.rpc('claim_scheduled_job', {
        p_job_key: safeJobKey,
        p_job_name: safeJobName,
        p_triggered_by: safeTriggeredBy || null,
        p_claim_token: safeClaimToken,
        p_now: safeNow,
        p_stale_before: safeStaleBefore,
        p_retry_due_at: safeRetryDueAt,
        p_legacy_mode: legacyMode,
        p_metadata: safeMetadata,
      });
      if (error) throw error;
      return normalizeScheduledJobResult(data, {
        operation: 'claim',
        jobKey: safeJobKey,
        jobName: safeJobName,
        claimToken: safeClaimToken,
      });
    },

    async transitionScheduledJob({
      jobKey = '',
      claimToken = '',
      expectedStatuses = [],
      status = '',
      nowIso = '',
      providerMessageId = '',
      lastError = '',
      metadataPatch = {},
      completedAt = '',
    } = {}) {
      if (!jobKey || !claimToken || !nowIso) return scheduledJobFailure('missing');
      const safeJobKey = normalizeScheduledJobText(jobKey, 'Scheduled-job key', 240);
      const safeClaimToken = normalizeScheduledJobToken(claimToken);
      const safeNow = normalizeCanonicalUtcIso(nowIso, 'Scheduled-job transition time');
      const safeStatus = normalizeScheduledJobText(status, 'Scheduled-job status', 40);
      if (!scheduledJobStatuses.has(safeStatus)) throw new Error('Scheduled-job status is not supported.');
      if (!Array.isArray(expectedStatuses)) throw new Error('Scheduled-job expected statuses must be an array.');
      const safeExpectedStatuses = [...new Set(expectedStatuses.map((value) => (
        normalizeScheduledJobText(value, 'Scheduled-job expected status', 40)
      )))];
      if (safeExpectedStatuses.length === 0 || safeExpectedStatuses.some((value) => !scheduledJobStatuses.has(value))) {
        throw new Error('At least one supported expected scheduled-job status is required.');
      }
      const safeProviderMessageId = providerMessageId
        ? normalizeScheduledJobText(providerMessageId, 'Scheduled-job provider message ID', 500)
        : null;
      const safeLastError = lastError
        ? normalizeScheduledJobText(lastError, 'Scheduled-job error', 1000)
        : null;
      const safeMetadataPatch = normalizeScheduledJobMetadata(metadataPatch, 'Scheduled-job metadata patch');
      const safeCompletedAt = completedAt
        ? normalizeCanonicalUtcIso(completedAt, 'Scheduled-job completion time')
        : null;
      const { data, error } = await client.rpc('transition_scheduled_job', {
        p_job_key: safeJobKey,
        p_claim_token: safeClaimToken,
        p_expected_statuses: safeExpectedStatuses,
        p_status: safeStatus,
        p_now: safeNow,
        p_provider_message_id: safeProviderMessageId,
        p_last_error: safeLastError,
        p_metadata_patch: safeMetadataPatch,
        p_completed_at: safeCompletedAt,
      });
      if (error) throw error;
      return normalizeScheduledJobResult(data, {
        operation: 'transition',
        jobKey: safeJobKey,
        claimToken: safeClaimToken,
        status: safeStatus,
      });
    },

    async completeScheduledJob(jobKey, values = {}) {
      const completedAt = values.completed_at || new Date().toISOString();
      const { data, error } = await client
        .from('scheduled_job_runs')
        .update({
          updated_at: completedAt,
          completed_at: completedAt,
          status: values.status || 'completed',
          provider_message_id: values.provider_message_id || null,
          last_error: values.last_error || null,
          metadata: values.metadata || {},
        })
        .eq('job_key', jobKey)
        .select()
        .single();
      if (error) {
        throw error;
      }
      return data;
    },

    async getScheduledJob(jobKey) {
      const { data, error } = await client.from('scheduled_job_runs').select('*').eq('job_key', jobKey).maybeSingle();
      if (error) {
        throw error;
      }
      return normalizeScheduledJobRow(data);
    },

    /** The latest runs: of `jobName` only, or of every job but `excludeJobName`. */
    async listScheduledJobs({ limit = 100, jobName = '', excludeJobName = '' } = {}) {
      let query = client
        .from('scheduled_job_runs')
        .select('*');
      if (jobName) query = query.eq('job_name', String(jobName));
      else if (excludeJobName) query = query.neq('job_name', String(excludeJobName));
      const { data, error } = await query
        .order('updated_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 100, 500)));
      if (error) throw error;
      return (data || []).map(normalizeScheduledJobRow);
    },

    async getDatabaseStatus() {
      await this.checkHealth();
      return { provider: 'supabase', integrity: 'remote-provider-healthy', journalMode: 'managed', databaseBytes: null };
    },

    async insertAdminAuditEvent(event) {
      const { data, error } = await client.from('admin_audit_events').insert(event).select().single();
      if (error) {
        throw error;
      }
      return data;
    },

    async listAdminAuditEvents({ requestId = '', limit = 100 } = {}) {
      let query = client
        .from('admin_audit_events')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 100, 500)));
      if (requestId) {
        query = query.eq('request_id', requestId);
      }
      const { data, error } = await query;
      if (error) {
        throw error;
      }
      return data || [];
    },

    async insertSourceHealthSnapshot(snapshot) {
      const { data, error } = await client.from('source_health_snapshots').insert(snapshot).select().single();
      if (error) throw error;
      return data;
    },

    async listSourceHealthSnapshots({ limit = 30 } = {}) {
      const { data, error } = await client
        .from('source_health_snapshots')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 30, 365)));
      if (error) throw error;
      return data || [];
    },

    async insertAdminMagicLink(record) {
      const { data, error } = await client.from('admin_magic_links').insert(record).select().single();
      if (error) throw error;
      return data;
    },

    async consumeAdminMagicLink(tokenHash, consumedAt) {
      const { data, error } = await client
        .from('admin_magic_links')
        .update({ consumed_at: consumedAt })
        .eq('token_hash', tokenHash)
        .is('consumed_at', null)
        .gt('expires_at', consumedAt)
        .select()
        .maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async insertAdminSession(session) {
      const { data, error } = await client.from('admin_sessions').insert(session).select().single();
      if (error) throw error;
      return data;
    },

    async getAdminSession(id) {
      const { data, error } = await client.from('admin_sessions').select('*').eq('id', id).maybeSingle();
      if (error) throw error;
      return data || null;
    },

    async listAdminOnboardingProgress(principalId) {
      const { data, error } = await client
        .from('admin_onboarding_progress')
        .select('*')
        .eq('principal_id', principalId)
        .order('updated_at', { ascending: false })
        .order('tour_key', { ascending: true })
        .order('tour_version', { ascending: false });
      if (error) throw error;
      return (data || []).map(normalizeAdminOnboardingProgressRow);
    },

    async upsertAdminOnboardingProgress(record) {
      const { data, error } = await client.rpc('upsert_admin_onboarding_progress', {
        p_principal_id: record.principal_id,
        p_tour_key: record.tour_key,
        p_tour_version: record.tour_version,
        p_status: record.status,
        p_last_completed_step_id: record.last_completed_step_id || null,
        p_step_ids: record.valid_step_ids || [],
        p_started_at: record.started_at,
        p_updated_at: record.updated_at,
        p_completed_at: record.completed_at || null,
        p_skipped_at: record.skipped_at || null,
      });
      if (error) throw error;
      return normalizeAdminOnboardingProgressRow(Array.isArray(data) ? data[0] : data);
    },

    async touchAdminSession(id, lastSeenAt) {
      const { error } = await client.from('admin_sessions').update({ last_seen_at: lastSeenAt }).eq('id', id).is('revoked_at', null).gt('expires_at', lastSeenAt);
      if (error) throw error;
    },

    async revokeAdminSession(id, revokedAt) {
      const { data, error } = await client.from('admin_sessions').update({ revoked_at: revokedAt }).eq('id', id).is('revoked_at', null).select('id');
      if (error) throw error;
      return (data || []).length > 0;
    },

    async revokeAdminSessionsForPrincipal(principalId, revokedAt) {
      const { data, error } = await client.from('admin_sessions').update({ revoked_at: revokedAt }).eq('principal_id', principalId).is('revoked_at', null).select('id');
      if (error) throw error;
      return (data || []).length;
    },

    async cleanupExpiredAuthRecords(nowIso) {
      const [magicLinks, sessions] = await Promise.all([
        client.from('admin_magic_links').delete().or(`expires_at.lte.${nowIso},consumed_at.not.is.null`).select('token_hash'),
        client.from('admin_sessions').delete().or(`expires_at.lte.${nowIso},revoked_at.not.is.null`).select('id'),
      ]);
      if (magicLinks.error) throw magicLinks.error;
      if (sessions.error) throw sessions.error;
      return { magicLinks: magicLinks.data?.length || 0, sessions: sessions.data?.length || 0 };
    },

    async insertSecureDocumentCleanupJob(job) {
      const { data, error } = await client.from('secure_document_cleanup_jobs').insert(job).select().single();
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async updateSecureDocumentCleanupJob(id, values = {}) {
      if (['lease_claimed_at', 'lease_expires_at', 'lease_token'].some((field) => Object.hasOwn(values, field))) {
        throw new Error('Cleanup-job lease fields require a token-fenced update.');
      }
      const { data, error } = await client
        .from('secure_document_cleanup_jobs')
        .update(values)
        .eq('id', id)
        .is('lease_token', null)
        .select()
        .maybeSingle();
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async claimSecureDocumentCleanupJob(id, lease = {}) {
      const { durationMs, leaseToken } = normalizeSecureDocumentCleanupLease(lease);
      const { data, error } = await client.rpc('claim_secure_document_cleanup_job', {
        p_id: id,
        p_lease_duration_ms: durationMs,
        p_lease_token: leaseToken,
      });
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async renewSecureDocumentCleanupJobLease(id, leaseToken, durationMs) {
      const normalizedLeaseToken = normalizeCleanupLeaseToken(leaseToken);
      const normalizedDurationMs = normalizeCleanupLeaseDuration(durationMs);
      const { data, error } = await client.rpc('renew_secure_document_cleanup_job_lease', {
        p_id: id,
        p_lease_token: normalizedLeaseToken,
        p_lease_duration_ms: normalizedDurationMs,
      });
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async updateSecureDocumentCleanupJobIfLeased(id, leaseToken, values = {}) {
      const normalizedLeaseToken = normalizeCleanupLeaseToken(leaseToken);
      const normalizedValues = normalizeSecureDocumentCleanupJobUpdate(values);
      const { data, error } = await client.rpc('update_secure_document_cleanup_job_if_leased', {
        p_id: id,
        p_lease_token: normalizedLeaseToken,
        p_values: normalizedValues,
      });
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async getSecureDocumentCleanupJob(id) {
      const { data, error } = await client.from('secure_document_cleanup_jobs').select('*').eq('id', id).maybeSingle();
      if (error) {
        throw error;
      }
      return normalizeSecureDocumentCleanupJobRow(data);
    },

    async listPendingSecureDocumentCleanupJobs(limit = 100) {
      const { data, error } = await client
        .from('secure_document_cleanup_jobs')
        .select('*')
        .not('status', 'in', '(completed,restored)')
        .order('created_at', { ascending: true })
        .limit(Math.max(1, Math.min(Number(limit) || 100, 500)));
      if (error) {
        throw error;
      }
      return (data || []).map(normalizeSecureDocumentCleanupJobRow);
    },

    async listSecureDocumentCleanupJobs({ limit = 100 } = {}) {
      const { data, error } = await client
        .from('secure_document_cleanup_jobs')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(Math.max(1, Math.min(Number(limit) || 100, 500)));
      if (error) throw error;
      return (data || []).map(normalizeSecureDocumentCleanupJobRow);
    },
	  };
}
