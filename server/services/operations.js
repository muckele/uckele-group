import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig } from '../config.js';
import { getStorage } from '../storage/index.js';
import { getSourceHealth } from './acquisitionCommandCenter.js';
import { getBackupStatus } from './backups.js';
import { getEmailReadiness } from './emailReadiness.js';
import { getCimAutomationStatus } from './cimAutomation.js';
import { getCommunicationOperationsStatus } from './communications.js';
import { getCimIdentityOperationsStatus } from './cimOpportunityIdentity.js';
import { readDailyDealHunterMarker } from './dailyDealHunterReconciliation.js';
import { projectDailyDealHunterJobStatus, shouldRunDailyDealHunterEmail } from './dealHunterScheduler.js';
import { BROKER_SEND_DAY_JOB_NAME } from './pursueBrokerContact.js';
import { getPursueCimOperations, projectPursueCimOperations } from './pursueCimOperations.js';

function safeError(error) {
  return error?.message || 'Status check failed.';
}

async function getDiskStatus(config) {
  const target = path.dirname(config.storage.sqlitePath);
  try {
    await fs.mkdir(target, { recursive: true });
    const stats = await fs.statfs(target);
    const totalBytes = Number(stats.blocks) * Number(stats.bsize);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    return {
      ok: true,
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      freePercent: totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 1000) / 10 : 0,
    };
  } catch (error) {
    return { ok: false, error: safeError(error) };
  }
}

async function getDatabaseStatus(storage, config) {
  try {
    const status = storage.getDatabaseStatus
      ? await storage.getDatabaseStatus()
      : { provider: config.storage.provider, ...(await storage.checkHealth()) };
    let fileBytes = null;
    if (config.storage.provider === 'sqlite') {
      fileBytes = Number((await fs.stat(config.storage.sqlitePath)).size);
    }
    return { ok: true, ...status, fileBytes };
  } catch (error) {
    return { ok: false, provider: config.storage.provider, error: safeError(error) };
  }
}

function sanitizeCleanupJob(job) {
  return {
    id: job.id,
    submissionId: job.submission_id,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    completedAt: job.completed_at,
    status: job.status,
    attemptCount: Number(job.attempt_count || 0),
    fileCount: Array.isArray(job.files) ? job.files.length : 0,
    lastError: job.last_error || '',
  };
}

function sanitizeCommunicationOperations(status = {}) {
  const count = (value) => Math.max(0, Math.floor(Number(value) || 0));
  return {
    pending: count(status.pending),
    failed: count(status.failed),
    unassigned: count(status.unassigned),
  };
}

function boundedText(value, maximum = 240) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, maximum) : '';
}

function boundedTimestamp(value) {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return '';
  return new Date(value).toISOString();
}

function isDailyDealHunterJob(job = {}) {
  return job.job_name === 'daily-deal-hunter-email'
    || String(job.job_key || '').startsWith('daily-deal-hunter-email:');
}

function isSheetSyncJob(job = {}) {
  return job.job_name === 'deal-hunter-sheet-sync'
    || String(job.job_key || '').startsWith('deal-hunter-sheet-sync:');
}

function boundedCount(value) {
  return Math.max(0, Math.trunc(Number(value) || 0));
}

// Job history shows what the daily Sheet sync did without exposing claim tokens or sheet URLs.
function projectSheetSyncMetadata(job = {}) {
  const metadata = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
    ? job.metadata
    : {};
  const pursue = metadata.autoPursue && typeof metadata.autoPursue === 'object' && !Array.isArray(metadata.autoPursue)
    ? metadata.autoPursue
    : {};
  const groupCounts = {};
  if (metadata.groupCounts && typeof metadata.groupCounts === 'object' && !Array.isArray(metadata.groupCounts)) {
    for (const [group, count] of Object.entries(metadata.groupCounts).slice(0, 20)) {
      groupCounts[boundedText(group, 40)] = boundedCount(count);
    }
  }
  return {
    ok: metadata.ok === true,
    scoredCount: boundedCount(metadata.scoredCount),
    durationMs: Number.isFinite(Number(metadata.durationMs)) ? boundedCount(metadata.durationMs) : null,
    requiredSourcesHealthy: metadata.requiredSourcesHealthy === true,
    groupCounts,
    sheets: (Array.isArray(metadata.sheets) ? metadata.sheets : []).slice(0, 20).map((sheet) => ({
      sourceId: boundedText(sheet?.sourceId, 80),
      fetched: sheet?.fetched === true,
      rowCount: boundedCount(sheet?.rowCount),
      error: boundedText(sheet?.error, 300),
    })),
    autoPursue: {
      runKey: boundedText(pursue.runKey, 120),
      status: Number.isFinite(Number(pursue.status)) ? boundedCount(pursue.status) : null,
      mode: boundedText(pursue.mode, 20),
      skipped: boundedText(pursue.skipped, 80),
      error: boundedText(pursue.error, 300),
      reason: boundedText(pursue.reason, 120),
      duplicateInvocation: pursue.duplicateInvocation === true,
      // Decisions the run recorded; null when no run was attempted (sync skipped or threw).
      commands: pursue.commands === undefined || pursue.commands === null || !Number.isFinite(Number(pursue.commands))
        ? null : boundedCount(pursue.commands),
    },
  };
}

function sanitizeScheduledJob(job = {}) {
  const daily = isDailyDealHunterJob(job) ? projectDailyDealHunterJobStatus(job) : null;
  return {
    ...(isSheetSyncJob(job) ? { sheetSync: projectSheetSyncMetadata(job) } : {}),
    job_key: boundedText(job.job_key, 240),
    job_name: boundedText(job.job_name, 120),
    status: boundedText(daily?.status || job.status, 40),
    created_at: boundedTimestamp(job.created_at),
    updated_at: boundedTimestamp(job.updated_at),
    completed_at: boundedTimestamp(daily?.completedAt || job.completed_at),
    attempt_count: daily?.attemptCount ?? Math.max(0, Math.trunc(Number(job.attempt_count) || 0)),
    last_error: (daily?.errorCategory || job.last_error) ? 'Scheduled job needs attention.' : '',
  };
}

function sourceAuthorityStatus(sourceHealth = {}, sourceError = '') {
  const issues = Array.isArray(sourceHealth.issues) ? sourceHealth.issues : [];
  const blockingIssueCount = issues.filter((issue) => issue?.affectsHealth !== false).length;
  const optionalWarningCount = issues.filter((issue) => issue?.affectsHealth === false).length;
  const requiredHealthy = !sourceError && sourceHealth.healthy === true && blockingIssueCount === 0;
  const status = !requiredHealthy
    ? 'required-source-action-required'
    : optionalWarningCount > 0
      ? 'optional-degraded'
      : 'healthy';
  return {
    status,
    requiredHealthy,
    blockingIssueCount,
    optionalWarningCount,
    checkedAt: boundedTimestamp(sourceHealth.generatedAt),
  };
}

function currentAttemptTimestamp(job = {}) {
  const metadata = job.metadata && typeof job.metadata === 'object' && !Array.isArray(job.metadata)
    ? job.metadata
    : {};
  for (const candidate of [metadata.claimedAt, job.started_at, job.updated_at, job.created_at]) {
    const timestamp = boundedTimestamp(candidate);
    if (timestamp) return timestamp;
  }
  return '';
}

async function markerStatus({ projected, raw, markerDir, businessDate } = {}) {
  if (projected?.errorCategory === 'marker-mismatch'
    || projected?.reconciliation?.errorCategory === 'marker-mismatch') return 'mismatch';
  if (!projected || !raw) return 'not-recorded';
  const result = await readDailyDealHunterMarker({ markerDir, businessDate });
  if (result.status === 'missing') return 'not-recorded';
  if (result.status !== 'valid') return 'mismatch';
  const marker = result.marker;
  const payloadDigest = boundedText(raw.metadata?.payloadDigest, 64);
  return marker.jobKey === boundedText(raw.job_key, 240)
    && marker.businessDate === projected.businessDate
    && marker.notificationType === projected.notificationType
    && marker.payloadDigest === payloadDigest
    && marker.providerMessageId === projected.providerMessageId
    ? 'agreed'
    : 'mismatch';
}

async function dailyDigestOperationsStatus({ scheduledJobs = [], sourceHealth = {}, sourceError = '', now, config } = {}) {
  const schedule = config.dealHunter?.dailyEmail || {};
  const { dateKey: businessDate } = shouldRunDailyDealHunterEmail({
    now,
    timezone: schedule.timezone || 'America/Los_Angeles',
    scheduleTime: schedule.time || '08:00',
  });
  const dailyJobs = scheduledJobs.filter(isDailyDealHunterJob).map((run) => ({
    raw: run,
    projected: projectDailyDealHunterJobStatus(run),
  })).filter((item) => item.projected);
  const todayJob = dailyJobs.find((item) => item.projected.businessDate === businessDate
    || item.raw.job_key === `daily-deal-hunter-email:${businessDate}`) || null;
  const today = todayJob?.projected || null;
  const pendingSince = todayJob ? currentAttemptTimestamp(todayJob.raw) : '';
  const stale = today?.status === 'pending'
    && Boolean(pendingSince)
    && now.getTime() - Date.parse(pendingSince) >= 60 * 60 * 1000;
  const sourceAuthority = sourceAuthorityStatus(sourceHealth, sourceError);

  return {
    businessDate,
    status: today?.status || 'not-recorded',
    notificationType: today?.notificationType || '',
    prepared: Boolean(today?.prepared),
    attemptCount: today?.attemptCount || 0,
    completedAt: today?.completedAt || '',
    failedAt: today?.failedAt || '',
    nextRetryAt: today?.nextRetryAt || '',
    provider: today?.provider || '',
    providerMessageId: today?.providerMessageId || '',
    errorCategory: today?.errorCategory || '',
    reconciliation: today?.reconciliation || { checkedAt: '', source: '', errorCategory: '', severity: '' },
    markerStatus: await markerStatus({
      projected: today,
      raw: todayJob?.raw,
      markerDir: schedule.markerDir,
      businessDate,
    }),
    stale,
    attentionRequired: Boolean(today?.attentionRequired),
    sourceAuthority,
    failedCount: dailyJobs.filter((item) => item.projected.status === 'failed').length,
    ambiguousCount: dailyJobs.filter((item) => item.projected.status === 'ambiguous').length,
  };
}

function sanitizeViewerCimAutomation(status = {}) {
  const sourceMetrics = status.metrics || {};
  const metrics = Object.fromEntries([
    'reviewed', 'canonicalHumanReviews', 'rawHumanReviewRows', 'compatibleEvidence', 'legacyUnversionedEvidence',
    'incompatibleEvidence', 'unlinkedEvidence', 'ambiguousEvidence', 'unsupportedActorEvidence',
    'remainingStage2Reviews', 'stage2EligibleCohort', 'stage2UnchangedApprovals',
    'stage2CohortIdentityProblems', 'stage2UnchangedApprovalRate', 'automatedReviews',
    'approved', 'rejected', 'approvalRate', 'rejectionRate', 'recipientEdits',
    'recipientEditRate', 'requests', 'sent', 'logicalInitialMessages', 'rawLifecycleEvents',
    'delivered', 'bounced', 'complained', 'failed', 'adverseInitials', 'adverseEventWindowDays', 'explicitOptOuts',
    'activeSuppressions', 'deliveryRate', 'bounceRate', 'replies', 'replyRate',
    'positiveResponses', 'positiveResponseRate', 'duplicateListingRate', 'incorrectRecipientRate',
  ].map((key) => [key, sourceMetrics[key]]));
  const activation = status.activation ? {
    id: status.activation.id,
    mode: status.activation.mode,
    createdAt: status.activation.createdAt,
    expiresAt: status.activation.expiresAt,
    policyHash: status.activation.policyHash,
    sourcePolicyHash: status.activation.sourcePolicyHash,
    evidenceChecksum: status.activation.evidenceChecksum,
  } : null;
  const sourcePolicy = status.policy?.sourcePolicy || {};
  const policy = {
    configuredStage: status.policy?.configuredStage ?? status.configuredStage ?? 1,
    stage2MinimumReviews: status.policy?.stage2MinimumReviews,
    stage2MinimumEligibleCohort: status.policy?.stage2MinimumEligibleCohort,
    stage2MinimumUnchangedApprovalRate: status.policy?.stage2MinimumUnchangedApprovalRate,
    shadowFreshnessHours: status.policy?.shadowFreshnessHours,
    activationMaxAgeHours: status.policy?.activationMaxAgeHours,
    adverseEventWindowDays: status.policy?.adverseEventWindowDays,
    rules: status.policy?.rules || {},
    sourcePolicy: {
      version: sourcePolicy.version || '',
      allowedSourceIds: sourcePolicy.allowedSourceIds || [],
      exclusiveProvenanceRequired: Boolean(sourcePolicy.exclusiveProvenanceRequired),
      blockingCoverageWarnings: Boolean(sourcePolicy.blockingCoverageWarnings),
      maximumAgeHours: sourcePolicy.maximumAgeHours,
    },
    sourcePolicyHash: status.policy?.sourcePolicyHash || '',
    window: status.policy?.window || {},
    caps: status.policy?.caps || {},
    compliance: status.policy?.compliance || {},
    policyHash: status.policy?.policyHash || '',
  };
  return {
    ...status,
    metrics,
    policy,
    activation,
    latestShadowRun: status.latestShadowRun ? {
      id: status.latestShadowRun.id,
      mode: status.latestShadowRun.mode,
      status: status.latestShadowRun.status,
      created_at: status.latestShadowRun.created_at,
      completed_at: status.latestShadowRun.completed_at,
      considered_count: status.latestShadowRun.considered_count,
      eligible_count: status.latestShadowRun.eligible_count,
      would_send_count: status.latestShadowRun.would_send_count,
      blocked_counts: status.latestShadowRun.blocked_counts,
    } : null,
    latestLiveRun: status.latestLiveRun ? {
      id: status.latestLiveRun.id,
      mode: status.latestLiveRun.mode,
      status: status.latestLiveRun.status,
      created_at: status.latestLiveRun.created_at,
      completed_at: status.latestLiveRun.completed_at,
      attempted_count: status.latestLiveRun.attempted_count,
      accepted_count: status.latestLiveRun.accepted_count,
      failed_count: status.latestLiveRun.failed_count,
      ambiguous_count: status.latestLiveRun.ambiguous_count,
      deferred_count: status.latestLiveRun.deferred_count,
    } : null,
  };
}

function sanitizeViewerCimIdentity(status = {}) {
  return {
    pause: {
      paused: Boolean(status.pause?.paused),
      source: status.pause?.source || '',
      configurationPaused: Boolean(status.pause?.configurationPaused),
      persistedPaused: Boolean(status.pause?.persistedPaused),
      updatedAt: status.pause?.updatedAt || '',
    },
    followUpWindow: status.followUpWindow || {},
    recipientPolicy: status.recipientPolicy || {},
    storageHealthy: Boolean(status.storageHealthy),
    canonicalOpportunities: Number(status.canonicalOpportunities || 0),
    unresolvedIdentityExceptions: Number(status.unresolvedIdentityExceptions || 0),
    duplicateActiveSequences: Number(status.duplicateActiveSequences || 0),
    recipientsAtCap: Number(status.recipientsAtCap || 0),
    recipientCapDeferrals: status.recipientCapDeferrals ?? null,
    outOfWindowDeferrals: status.outOfWindowDeferrals ?? null,
    missingOpportunityLinks: Number(status.missingOpportunityLinks || 0),
    linkageMismatches: Number(status.linkageMismatches || 0),
    rawLifecycleEvents: Number(status.rawLifecycleEvents || 0),
    logicalMessages: Number(status.logicalMessages || 0),
    lastAudit: status.lastAudit ? {
      mode: status.lastAudit.mode || '',
      generatedAt: status.lastAudit.generatedAt || '',
      counts: status.lastAudit.counts || {},
    } : null,
    lastRepair: status.lastRepair ? {
      id: status.lastRepair.id || '',
      status: status.lastRepair.status || '',
      createdAt: status.lastRepair.createdAt || '',
      checksum: status.lastRepair.checksum || '',
    } : null,
    error: status.error || '',
  };
}

function projectBrowserEmailReadinessEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return null;
  return {
    createdAt: String(event.createdAt || '').slice(0, 100),
    eventType: String(event.eventType || '').slice(0, 80),
    source: String(event.source || '').slice(0, 100),
  };
}

export function projectBrowserEmailReadiness(readiness = {}) {
  const source = readiness && typeof readiness === 'object' && !Array.isArray(readiness)
    ? readiness
    : {};
  const recipientConfigured = Boolean(
    source.testRecipient
    || (Array.isArray(source.allowedTestRecipients) && source.allowedTestRecipients.some(Boolean)),
  );

  return {
    provider: source.provider || 'unknown',
    recipientConfigured,
    recipientPresent: recipientConfigured,
    recipientValid: recipientConfigured,
    senderConfigured: Boolean(source.fromAddress),
    replyToConfigured: Boolean(source.replyToAddress),
    followUpSenderConfigured: Boolean(source.followUpSenderAddress),
    followUpReplyToConfigured: Boolean(source.followUpReplyToAddress),
    inboundDomain: source.inboundDomain || '',
    webhookEndpoint: source.webhookEndpoint || '',
    outboundConfigured: Boolean(source.outboundConfigured),
    webhookConfigured: Boolean(source.webhookConfigured),
    webhookVerified: Boolean(source.webhookVerified),
    deliveryTrackingConfigured: Boolean(source.deliveryTrackingConfigured),
    deliveryTrackingVerified: Boolean(source.deliveryTrackingVerified),
    replyTrackingConfigured: Boolean(source.replyTrackingConfigured),
    replyTrackingVerified: Boolean(source.replyTrackingVerified),
    replyAddressMatchesInboundDomain: Boolean(source.replyAddressMatchesInboundDomain),
    cimFollowUpsEnabled: Boolean(source.cimFollowUpsEnabled),
    genericFollowUpsEnabled: Boolean(source.genericFollowUpsEnabled),
    genericFollowUpsSafe: Boolean(source.genericFollowUpsSafe),
    followUpSenderMatchesDelivery: Boolean(source.followUpSenderMatchesDelivery),
    followUpReplyToMatchesDelivery: Boolean(source.followUpReplyToMatchesDelivery),
    physicalPostalAddressConfigured: Boolean(source.physicalPostalAddressConfigured),
    replyOptOutConfigured: Boolean(source.replyOptOutConfigured),
    optOutLinkConfigured: Boolean(source.optOutLinkConfigured),
    oneClickOptOutVerified: Boolean(source.oneClickOptOutVerified),
    optOutConfigured: Boolean(source.optOutConfigured),
    suppressionOperational: Boolean(source.suppressionOperational),
    aiEnabled: Boolean(source.aiEnabled),
    deterministicRecommendationsAvailable: Boolean(source.deterministicRecommendationsAvailable),
    aiModel: source.aiModel || '',
    aiModelConfigured: Boolean(source.aiModelConfigured),
    aiApiKeyConfigured: Boolean(source.aiApiKeyConfigured),
    aiReady: Boolean(source.aiReady),
    aiReadiness: structuredClone(source.aiReadiness || {}),
    domainAuthentication: structuredClone(source.domainAuthentication || {}),
    followUpsEnabled: Boolean(source.followUpsEnabled),
    followUpsSafe: Boolean(source.followUpsSafe),
    latestWebhookEvent: projectBrowserEmailReadinessEvent(source.latestWebhookEvent),
    latestDeliveryEvent: projectBrowserEmailReadinessEvent(source.latestDeliveryEvent),
    latestReplyEvent: projectBrowserEmailReadinessEvent(source.latestReplyEvent),
    latestVerifiedReplyEvent: projectBrowserEmailReadinessEvent(source.latestVerifiedReplyEvent),
    latestTestEvent: projectBrowserEmailReadinessEvent(source.latestTestEvent),
    metricsAvailable: Boolean(source.metricsAvailable),
    metrics: structuredClone(source.metrics || {}),
    issues: Array.isArray(source.issues) ? [...source.issues] : [],
    error: source.error ? 'Email readiness is temporarily unavailable.' : '',
  };
}

export function sanitizeViewerOperations(operations = {}) {
  const dailyDigest = operations.dailyDigest ? { ...operations.dailyDigest } : operations.dailyDigest;
  if (dailyDigest) delete dailyDigest.providerMessageId;
  return {
    ...operations,
    dailyDigest,
    scheduler: {
      ...operations.scheduler,
      runs: (operations.scheduler?.runs || []).map((run) => ({
        job_key: run.job_key,
        job_name: run.job_name,
        status: run.status,
        created_at: run.created_at,
        updated_at: run.updated_at,
        attempt_count: run.attempt_count,
      })),
      error: operations.scheduler?.error ? 'Scheduler history is temporarily unavailable.' : '',
    },
    audit: { events: [], error: operations.audit?.error ? 'Audit history is temporarily unavailable.' : '' },
    cleanup: {
      jobs: [],
      failures: [],
      failureCount: (operations.cleanup?.failures || []).length,
      error: operations.cleanup?.error ? 'Secure-document cleanup history is temporarily unavailable.' : '',
    },
    email: {
      ...projectBrowserEmailReadiness(operations.email),
      testRecipient: '',
      allowedTestRecipients: [],
    },
    cimAutomation: sanitizeViewerCimAutomation(operations.cimAutomation),
    cimIdentity: sanitizeViewerCimIdentity(operations.cimIdentity),
    pursueCim: operations.pursueCim ? {
      ...projectPursueCimOperations(operations.pursueCim, {
        now: operations.pursueCim.projectedAt || new Date(0).toISOString(),
      }),
      error: operations.pursueCim.error || '',
    } : operations.pursueCim,
    viewerAggregateOnly: true,
  };
}

function settledPanel(result, fallback, error) {
  return result.status === 'fulfilled'
    ? { value: result.value, error: '' }
    : { value: fallback, error };
}

export async function getOperationsCenter({ storage = getStorage(), config = getConfig(), checks = {}, now = new Date() } = {}) {
  const sourceHealthCheck = checks.sourceHealth || getSourceHealth;
  const diskStatusCheck = checks.disk || getDiskStatus;
  const databaseStatusCheck = checks.database || getDatabaseStatus;
  const backupStatusCheck = checks.backup || getBackupStatus;
  const emailReadinessCheck = checks.emailReadiness || getEmailReadiness;
  const cimAutomationCheck = checks.cimAutomation || getCimAutomationStatus;
  const communicationOperationsCheck = checks.communications || getCommunicationOperationsStatus;
  const cimIdentityCheck = checks.cimIdentity || getCimIdentityOperationsStatus;
  const pursueCimCheck = checks.pursueCim || getPursueCimOperations;
  const tasks = [
    // Not the sender's one-a-day claims: they are bookkeeping, stored as failed once given back.
    () => storage.listScheduledJobs?.({ limit: 50, excludeJobName: BROKER_SEND_DAY_JOB_NAME }) || [],
    () => storage.listAdminAuditEvents?.({ limit: 100 }) || [],
    () => storage.listSecureDocumentCleanupJobs?.({ limit: 100 }) || storage.listPendingSecureDocumentCleanupJobs?.(100) || [],
    () => storage.listSourceHealthSnapshots?.({ limit: 30 }) || [],
    () => sourceHealthCheck(storage, { persistSnapshot: false, refresh: false }),
    () => diskStatusCheck(config),
    () => databaseStatusCheck(storage, config),
    () => backupStatusCheck(config),
    () => emailReadinessCheck({ storage, config }),
    () => cimAutomationCheck({ storage, config }),
    () => communicationOperationsCheck({ storage }),
    () => cimIdentityCheck({ storage, config }),
    () => pursueCimCheck({ storage, now: now.toISOString() }),
  ];
  const results = await Promise.allSettled(tasks.map((task) => Promise.resolve().then(task)));
  const scheduledPanel = settledPanel(results[0], [], 'Scheduler history is temporarily unavailable.');
  const auditPanel = settledPanel(results[1], [], 'Audit history is temporarily unavailable.');
  const cleanupPanel = settledPanel(results[2], [], 'Secure-document cleanup history is temporarily unavailable.');
  const sourceHistoryPanel = settledPanel(results[3], [], 'Source-health history is temporarily unavailable.');
  const sourceHealthPanel = settledPanel(results[4], {
    generatedAt: new Date().toISOString(), healthy: false, issues: [], sources: [], totals: {},
  }, 'Current source health is temporarily unavailable.');
  const diskPanel = settledPanel(results[5], { ok: false, error: 'Disk status is temporarily unavailable.' }, 'Disk status is temporarily unavailable.');
  const databasePanel = settledPanel(results[6], {
    ok: false, provider: config.storage.provider, error: 'Database status is temporarily unavailable.',
  }, 'Database status is temporarily unavailable.');
  const backupPanel = settledPanel(results[7], {
    status: 'error', message: 'Backup status is temporarily unavailable.', latest: null,
  }, 'Backup status is temporarily unavailable.');
  const emailPanel = settledPanel(results[8], {
    provider: config.delivery?.provider || 'unknown',
    outboundConfigured: false,
    webhookConfigured: false,
    webhookVerified: false,
    deliveryTrackingConfigured: false,
    deliveryTrackingVerified: false,
    replyTrackingConfigured: false,
    replyTrackingVerified: false,
    genericFollowUpsEnabled: Boolean(config.followUp?.emailEnabled),
    genericFollowUpsSafe: false,
    suppressionOperational: false,
    physicalPostalAddressConfigured: false,
    optOutConfigured: false,
    aiEnabled: Boolean(config.followUp?.aiEnabled),
    aiReady: false,
    metricsAvailable: false,
    metrics: {},
    followUpsEnabled: Boolean(config.dealHunter?.cimFollowUp?.enabled),
    followUpsSafe: false,
    issues: ['Email readiness is temporarily unavailable.'],
  }, 'Email readiness is temporarily unavailable.');
  const cimAutomationPanel = settledPanel(results[9], {
    configuredStage: 1, effectiveStage: 1, paused: true, stage2Ready: false, stage3Ready: false, metrics: {}, policy: {},
  }, 'CIM automation status is temporarily unavailable.');
  const communicationsPanel = settledPanel(results[10], {
    pending: 0, failed: 0, unassigned: 0,
  }, 'Communication ingestion status is temporarily unavailable.');
  const cimIdentityPanel = settledPanel(results[11], {
    pause: { paused: true, source: 'status-unavailable' },
    storageHealthy: false,
    canonicalOpportunities: 0,
    unresolvedIdentityExceptions: 0,
    duplicateActiveSequences: 0,
    recipientCapDeferrals: null,
    outOfWindowDeferrals: null,
    linkageMismatches: null,
    lastAudit: null,
    lastRepair: null,
  }, 'CIM identity and outreach safety status is temporarily unavailable.');
  const pursueCimPanel = settledPanel(results[12], {
    projectedAt: now.toISOString(), counts: {}, stateCounts: {}, reasonCounts: {},
    providerPending: { count: 0, oldestAt: '', oldestAgeSeconds: 0 },
    activations: { current: 0, expired: 0, nearestExpiryAt: '', modes: {} },
    legacy: { total: 0, active: 0, ambiguous: 0, writerInvocations: 0, classifications: {} },
    boundary: { accepts: 0, rejects: 0, byWriterPath: {} },
    pause: { paused: true, source: 'status-unavailable' }, alerts: [], containmentRequired: true,
  }, 'Pursue CIM operations status is temporarily unavailable.');

  const scheduledJobs = Array.isArray(scheduledPanel.value) ? scheduledPanel.value : [];
  const sanitizedScheduledJobs = scheduledJobs.map(sanitizeScheduledJob);
  const auditEvents = Array.isArray(auditPanel.value) ? auditPanel.value : [];
  const cleanupJobs = Array.isArray(cleanupPanel.value) ? cleanupPanel.value : [];
  const sourceHistory = Array.isArray(sourceHistoryPanel.value) ? sourceHistoryPanel.value : [];

  const cleanup = cleanupJobs.map(sanitizeCleanupJob);
  const communicationCounts = sanitizeCommunicationOperations(communicationsPanel.value);
  return {
    generatedAt: new Date().toISOString(),
    scheduler: {
      runs: sanitizedScheduledJobs,
      failures: sanitizedScheduledJobs.filter((job) => job.status === 'failed').length,
      pending: sanitizedScheduledJobs.filter((job) => job.status === 'pending').length,
      error: scheduledPanel.error,
    },
    dailyDigest: await dailyDigestOperationsStatus({
      scheduledJobs,
      sourceHealth: sourceHealthPanel.value,
      sourceError: sourceHealthPanel.error,
      now,
      config,
    }),
    sources: {
      current: sourceHealthPanel.value,
      history: sourceHistory,
      currentError: sourceHealthPanel.error,
      historyError: sourceHistoryPanel.error,
    },
    audit: { events: auditEvents, error: auditPanel.error },
    cleanup: {
      jobs: cleanup,
      failures: cleanup.filter((job) => !['completed', 'restored'].includes(job.status)),
      error: cleanupPanel.error,
    },
    storage: {
      disk: diskPanel.value,
      database: databasePanel.value,
      diskError: diskPanel.error,
      databaseError: databasePanel.error,
    },
    backup: { ...backupPanel.value, error: backupPanel.error },
    email: { ...emailPanel.value, error: emailPanel.error },
    cimAutomation: { ...cimAutomationPanel.value, error: cimAutomationPanel.error },
    communications: { ...communicationCounts, error: communicationsPanel.error },
    cimIdentity: { ...cimIdentityPanel.value, error: cimIdentityPanel.error },
    pursueCim: { ...projectPursueCimOperations(pursueCimPanel.value, {
      now: pursueCimPanel.value.projectedAt || now.toISOString(),
    }), error: pursueCimPanel.error },
  };
}
