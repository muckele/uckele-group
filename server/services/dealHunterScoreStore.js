// Fingerprint-gated persistence for Deal Hunter opportunity scores.
//
// Scoring runs incrementally. An opportunity whose scoring inputs and scoring
// versions are unchanged is skipped entirely: no score write, no evidence
// replacement, and no activity event. Only a genuine change costs anything.
//
// Machine scoring is written through the ownership-separated storage method, so
// no path in this module can touch an operator decision.

import { recordCrmActivity } from './activity.js';
import { DEAL_CRITERIA_PROFILE_VERSION, evaluateDealCriteria } from './dealCriteriaProfile.js';
import { collectScoredOpportunities, isBuilderProducedScoredSet } from './dealHunter.js';
import { getStorage } from '../storage/index.js';
import { createEventLoopSlicer } from '../utils/eventLoopSlices.js';
import { withDealReviewLockHeld } from './dealReviewLock.js';
import {
  DEAL_SCORING_ENGINE_VERSION,
  DEAL_SCORING_PROFILE_VERSION,
  DEAL_SCORING_RULES_VERSION,
  DEAL_SCORING_RULES_VERSION_PREVIOUS,
} from './dealHunterScoringPolicy.js';
import {
  canonicalDealHunterContradictionValue,
  scoreOpportunity,
} from './dealHunterScoring.js';

export const fullRebuildConfirmation = 'REBUILD ALL SCORES';

const maxRefreshBatch = 5000;

function normalizeText(value = '', maxLength = 400) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function requiredStorageMethods(storage) {
  return [
    'writeDealHunterOpportunityScore',
    'getDealHunterOpportunityScore',
    'listDealHunterOpportunityScoreFingerprints',
  ].filter((method) => typeof storage[method] !== 'function');
}

function deferredScoringError(review) {
  return review?.scoringDeferredReason
    || 'Scoring is deferred until every required Google Sheet is healthy.';
}

const maxIdentityHeldListings = 100;

// A candidate whose identity is ambiguous and that the review's open identity
// exceptions account for is held for an owner decision rather than treated as
// an unexplained gap in the canonical set.
function openIdentityExceptionIds(review) {
  return new Set((Array.isArray(review?.identityExceptions) ? review.identityExceptions : [])
    .map((item) => normalizeText(item?.id, 160))
    .filter(Boolean));
}

function isIdentityHeldCandidate(deal, openExceptionIds) {
  const exceptionId = normalizeText(deal?.identityExceptionId, 160);
  return deal?.identityStatus === 'ambiguous'
    && !deal?.opportunityId
    && Boolean(exceptionId)
    && openExceptionIds.has(exceptionId);
}

function identityHeldListings(review, candidates = []) {
  const openExceptionIds = openIdentityExceptionIds(review);
  const held = new Map();
  for (const deal of candidates) {
    if (!isIdentityHeldCandidate(deal, openExceptionIds)) continue;
    const exceptionId = normalizeText(deal.identityExceptionId, 160);
    if (!held.has(exceptionId)) {
      held.set(exceptionId, { exceptionId, name: normalizeText(deal.name, 160) || 'Unnamed listing' });
    }
  }
  return [...held.values()]
    .sort((left, right) => left.name.localeCompare(right.name) || left.exceptionId.localeCompare(right.exceptionId))
    .slice(0, maxIdentityHeldListings);
}

export function identityHeldReviewWarning(scoreRefresh) {
  const count = Array.isArray(scoreRefresh?.identityHeld) ? scoreRefresh.identityHeld.length : 0;
  if (count === 0) return '';
  return count === 1
    ? '1 listing is held for an identity decision and was left out of scoring. Every other listing was scored.'
    : `${count} listings are held for an identity decision and were left out of scoring. Every other listing was scored.`;
}

function authoritativeFullBackfillProblems(review, candidates = []) {
  const requiredSheets = (review?.sources || []).filter(
    (source) => source?.required === true && source?.sourceRole === 'required-primary',
  );
  const problems = [];
  if (review?.reviewMode !== 'full-backfill') problems.push('review mode is not full-backfill');
  if (review?.scoringDeferred) problems.push('scoring is deferred');
  if (review?.selection?.strategy !== 'all-canonical-listings') problems.push('selection is not the complete canonical set');
  if (requiredSheets.length === 0) problems.push('no required Google Sheet was reviewed');
  if (requiredSheets.some((source) => !source.fetched || source.error || Number(source.rowCount || 0) < 1)) {
    problems.push('a required Google Sheet is unhealthy or empty');
  }
  // Multiple reviewed source rows may collapse to one canonical opportunity.
  // The inverse (more canonical candidates than reviewed deals) would indicate
  // that this is not the builder's complete reviewed set.
  if (Number(review?.totals?.reviewedDeals ?? -1) < candidates.length) {
    problems.push('the canonical candidate count exceeds the reviewed full-backfill count');
  }
  const openExceptionIds = openIdentityExceptionIds(review);
  if (candidates.some((deal) => (!deal?.opportunityId || deal.identityStatus !== 'resolved')
    && !isIdentityHeldCandidate(deal, openExceptionIds))) {
    problems.push('the canonical candidate set contains an unresolved identity');
  }
  return problems;
}

function contradictionCoreSignature(evidence = []) {
  return JSON.stringify(evidence
    .filter((row) => (row.evidenceClass || row.evidence_class) === 'contradicted')
    .map((row) => ({
      field: canonicalDealHunterContradictionValue(row.field) || '',
      canonicalValue: canonicalDealHunterContradictionValue(row.value),
      observedValue: canonicalDealHunterContradictionValue(row.observedValue ?? row.observed_value),
    }))
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
}

function semanticDigestIsCurrent(stored, result, storedContradictions = null) {
  if (!stored) return false;
  if (stored.semantic_digest === result.semanticDigest) return true;
  return Boolean(result.legacySemanticDigest)
    && stored.semantic_digest === result.legacySemanticDigest
    && Array.isArray(storedContradictions)
    && contradictionCoreSignature(storedContradictions) === contradictionCoreSignature(result.evidence || []);
}

async function loadLegacyContradictions(storage, evaluated, storedByOpportunity) {
  if (typeof storage.listDealHunterContradictionEvidence !== 'function') return new Map();
  const opportunityIds = evaluated
    .filter(({ deal, result }) => {
      const stored = storedByOpportunity.get(deal.opportunityId);
      return stored
        && stored.semantic_digest !== result.semanticDigest
        && stored.semantic_digest === result.legacySemanticDigest;
    })
    .map(({ deal }) => deal.opportunityId);
  if (opportunityIds.length === 0) return new Map();
  const byOpportunity = new Map(opportunityIds.map((opportunityId) => [opportunityId, []]));
  for (const row of await storage.listDealHunterContradictionEvidence(opportunityIds)) {
    const rows = byOpportunity.get(row.opportunity_id);
    if (rows) rows.push(row);
  }
  return byOpportunity;
}

// A stored score is reusable only when both its input/version identity and its
// human-relevant conclusions match the already-computed fresh result.
function storedScoreIsCurrent(stored, result, storedContradictions = null) {
  if (!stored) return false;
  const semanticCurrent = semanticDigestIsCurrent(stored, result, storedContradictions);
  const unreviewedLegacyEncoding = semanticCurrent
    && stored.semantic_digest !== result.semanticDigest
    && !stored.reviewed_at;
  return stored.score_fingerprint === result.fingerprint
    && semanticCurrent
    // Migrate an unreviewed equivalent legacy digest silently so a strict audit
    // converges. A reviewed row keeps the encoding its operator acknowledged
    // until its core evidence genuinely changes.
    && !unreviewedLegacyEncoding
    && stored.engine_version === result.engineVersion
    && stored.rules_version === result.rulesVersion
    && stored.profile_version === result.profileVersion
    && stored.completeness_policy_version === result.completenessPolicyVersion
    // A new owner-criteria profile regroups every stored score, so rows
    // written under an older profile (or before criteria were stored) rewrite.
    && stored.criteria_profile_version === DEAL_CRITERIA_PROFILE_VERSION;
}

function machineScoreRow(deal, result) {
  // Only the fields the must-haves read are passed, so scoring inputs are not
  // re-enumerated (and a malformed peer field is not re-read) here.
  const criteria = evaluateDealCriteria({
    name: deal.name,
    industry: deal.industry,
    description: deal.scoringDescription ?? deal.description,
    location: deal.location,
    state: deal.state,
    annualProfit: deal.annualProfit,
    profitMultiple: deal.profitMultiple,
    askingPrice: deal.askingPrice,
    annualRevenue: deal.annualRevenue,
    yearsEstablished: deal.yearsEstablished,
    scoringYearsEstablished: deal.scoringYearsEstablished,
    fiveYearsFlag: deal.fiveYearsFlag,
    limitQuestions: deal.limitQuestions,
    scoringAmounts: deal.scoringAmounts,
    fitScore: result.fitScore,
    gates: result.gates,
  });
  return {
    opportunity_id: deal.opportunityId,
    scored_at: new Date().toISOString(),
    deal_key: deal.dealKey || null,
    name: deal.name || null,
    state: deal.state || null,
    listing_url: deal.listingUrl || null,
    fit_score: result.fitScore,
    score_status: result.scoreStatus,
    confidence: result.confidence,
    completeness_score: result.completenessScore,
    contradiction_count: result.contradictionCount,
    missing_evidence_count: result.missingEvidence.length,
    should_remove: result.shouldRemove,
    high_fit: result.actionEligibility?.highFit === true,
    gate_count: result.gates.length,
    score_fingerprint: result.fingerprint,
    semantic_digest: result.semanticDigest,
    engine_version: result.engineVersion,
    rules_version: result.rulesVersion,
    profile_version: result.profileVersion,
    completeness_policy_version: result.completenessPolicyVersion,
    dimensions: result.dimensions,
    gates: result.gates,
    applied_caps: result.appliedCaps,
    missing_evidence: result.missingEvidence,
    confidence_reasons: result.confidenceReasons,
    criteria_profile_version: criteria.profileVersion,
    criteria_group: criteria.group,
    criteria_result: {
      mustHaves: criteria.mustHaves,
      failed: criteria.failed,
      unknown: criteria.unknown,
    },
    summary: {
      recommendation: result.recommendation,
      strengths: result.strengths.slice(0, 6),
      concerns: result.concerns.slice(0, 7),
    },
  };
}

function meaningfulDimensionChanges(previousDimensions = [], nextDimensions = []) {
  const previousById = new Map(previousDimensions.map((dimension) => [dimension.id, dimension]));
  return nextDimensions
    .map((dimension) => {
      const previous = previousById.get(dimension.id);
      if (!previous || previous.contribution === dimension.contribution) return null;
      return {
        dimension: dimension.id,
        previousContribution: previous.contribution,
        contribution: dimension.contribution,
        previousVerdict: previous.verdict,
        verdict: dimension.verdict,
      };
    })
    .filter(Boolean);
}

async function emitRescoreEvent({ storage, deal, previous, row, actor }) {
  // Activity events hang off a CRM record. A sourced opportunity with no linked
  // submission has nothing to attach to; its score row and fingerprint are the
  // durable audit trail in that case. The lookup happens here, and only for an
  // opportunity whose human-relevant score conclusions or core evidence
  // changed, so a large rebuild does not pay it per candidate.
  const opportunity = storage.getCurrentDealHunterOpportunity
    ? await storage.getCurrentDealHunterOpportunity(deal.opportunityId)
    : null;
  const submissionId = opportunity?.primary_submission_id || '';
  if (!submissionId) return null;
  const scoreMoved = Boolean(previous) && previous.fit_score !== row.fit_score;
  const changeKind = !previous ? 'initial' : scoreMoved ? 'score' : 'semantic-evidence';

  return recordCrmActivity({
    storage,
    submissionId,
    opportunityId: deal.opportunityId,
    eventType: 'opportunity.rescored',
    summary: !previous
      ? `Deal Hunter scored this opportunity at ${row.fit_score}.`
      : scoreMoved
        ? `Deal Hunter score moved from ${previous.fit_score} to ${row.fit_score}.`
        : `Deal Hunter score evidence changed while the fit score remained ${row.fit_score}.`,
    actor: normalizeText(actor, 160) || 'deal-hunter',
    role: 'system',
    metadata: {
      previousScore: previous ? previous.fit_score : null,
      score: row.fit_score,
      previousFingerprint: previous ? previous.score_fingerprint : null,
      fingerprint: row.score_fingerprint,
      previousConfidence: previous ? previous.confidence : null,
      confidence: row.confidence,
      rulesVersion: row.rules_version,
      engineVersion: row.engine_version,
      changeKind,
      dimensionChanges: meaningfulDimensionChanges(previous?.dimensions, row.dimensions).slice(0, 12),
    },
  });
}

// The most opportunities whose stored rows one read fetches before they are written.
const scoreReadBatchSize = 250;

/**
 * Refresh persisted scores for the supplied canonical listings.
 *
 * Idempotent and resumable: an unchanged opportunity is skipped without any
 * write, and a failed opportunity is reported without stopping the batch, so a
 * retry only redoes the work that did not land.
 *
 * One refresh or review build runs at a time (see dealReviewLock.js); `reviewLock` is the
 * caller's token when it already holds the lock. The work returns to the event loop between
 * opportunities.
 */
export function refreshOpportunityScores({ reviewLock = null, ...options } = {}) {
  return withDealReviewLockHeld(reviewLock, (token) => refreshOpportunityScoresLocked(options, token));
}

async function refreshOpportunityScoresLocked({
  deals = null,
  authoritativeReview = null,
  opportunityIds = [],
  force = false,
  reviewMode = 'full-backfill',
  actor = 'deal-hunter',
  recordActivity = true,
  storage = getStorage(),
} = {}, reviewLock = null) {
  const slicer = createEventLoopSlicer();
  const missingMethods = requiredStorageMethods(storage);
  if (missingMethods.length > 0) {
    return {
      ok: false,
      status: 503,
      error: 'Durable opportunity scoring storage is unavailable.',
      missingMethods,
    };
  }

  const callerSuppliedDeals = Array.isArray(deals);
  const requested = new Set(opportunityIds.map((id) => String(id || '').trim()).filter(Boolean));
  let candidates = callerSuppliedDeals ? deals : null;
  let authoritativeOpportunityIds = null;
  if (!candidates) {
    const collected = await collectScoredOpportunities({ reviewMode, storage, reviewLock });
    authoritativeReview = collected.review || null;
    if (collected.review?.scoringDeferred) {
      return {
        ok: false,
        status: 503,
        scoringDeferred: true,
        error: deferredScoringError(collected.review),
        review: collected.review,
        counts: { considered: 0, scored: 0, skipped: 0, failed: 0, changed: 0, versionOnly: 0 },
        currentFingerprints: {},
        errors: [],
        rulesVersion: DEAL_SCORING_RULES_VERSION,
        engineVersion: DEAL_SCORING_ENGINE_VERSION,
        profileVersion: DEAL_SCORING_PROFILE_VERSION,
      };
    }
    candidates = collected.scoredDeals || [];
  }
  if (reviewMode === 'full-backfill' && requested.size === 0
    && (!callerSuppliedDeals || isBuilderProducedScoredSet(authoritativeReview, candidates))) {
    const authorityProblems = authoritativeFullBackfillProblems(authoritativeReview, candidates);
    if (authorityProblems.length > 0) {
      if (!callerSuppliedDeals) {
        return {
          ok: false,
          status: 409,
          error: 'The canonical full-backfill review could not prove a complete authoritative opportunity set.',
          authorityProblems,
          review: authoritativeReview,
          counts: { considered: 0, scored: 0, skipped: 0, failed: 0, changed: 0, versionOnly: 0 },
          errors: [],
          rulesVersion: DEAL_SCORING_RULES_VERSION,
          engineVersion: DEAL_SCORING_ENGINE_VERSION,
          profileVersion: DEAL_SCORING_PROFILE_VERSION,
        };
      }
    } else if (typeof storage.reconcileDealHunterCurrentScoreEligibility !== 'function') {
      if (!callerSuppliedDeals) {
        return {
          ok: false,
          status: 503,
          error: 'Durable current-triage eligibility reconciliation is unavailable.',
          missingMethods: ['reconcileDealHunterCurrentScoreEligibility'],
          review: authoritativeReview,
        };
      }
    } else {
      // Capture the complete builder-owned set before the per-run score-write
      // batch limit. Existing scores outside this run's write slice must not be
      // deactivated merely because the scorer writes in bounded batches.
      // Identity-held listings have no canonical opportunity yet, so they are
      // absent from the current set until the owner resolves the exception.
      authoritativeOpportunityIds = Array.from(new Set(candidates
        .filter((deal) => deal?.opportunityId && deal.identityStatus === 'resolved')
        .map((deal) => deal.opportunityId)));
    }
  }

  const scoped = candidates
    .filter((deal) => deal?.opportunityId && deal.identityStatus === 'resolved')
    .filter((deal) => requested.size === 0 || requested.has(deal.opportunityId))
    .slice(0, maxRefreshBatch);
  const counts = { considered: scoped.length, scored: 0, skipped: 0, failed: 0, changed: 0, versionOnly: 0 };
  const errors = [];
  const evaluated = [];
  // The fingerprint of each considered deal as built from live sources now. It cannot be
  // recomputed from stored rows, so automatic Pursue compares its stored fingerprint to this.
  const currentFingerprints = {};
  for (const deal of scoped) {
    if (slicer.due()) await slicer.yield();
    try {
      const result = scoreOpportunity(deal);
      evaluated.push({ deal, result });
      currentFingerprints[deal.opportunityId] = result.fingerprint;
    } catch (error) {
      counts.failed += 1;
      errors.push({ opportunityId: deal.opportunityId, error: normalizeText(error.message, 500) });
    }
  }

  // Stored rows are read in batches of up to `scoreReadBatchSize` opportunities. When the loop
  // returns to the event loop, an operator may review a score before the next write, so the
  // rest of the batch is dropped and read again from the next opportunity: every write is
  // decided from a row read since the last yield, as in the single block this replaced.
  let index = 0;
  while (index < evaluated.length) {
    const batch = evaluated.slice(index, index + scoreReadBatchSize);
    // One batched read instead of a lookup per opportunity.
    const storedByOpportunity = new Map(
      (await storage.listDealHunterOpportunityScoreFingerprints(batch.map(({ deal }) => deal.opportunityId)))
        .map((row) => [row.opportunity_id, row]),
    );
    // Only deployed contradiction digests need the compatibility evidence, and
    // those rows are loaded together rather than through an N+1 query.
    const legacyContradictions = await loadLegacyContradictions(storage, batch, storedByOpportunity);
    let processed = 0;
    for (const { deal, result } of batch) {
      // Yield before the next opportunity once the slice is spent; the rest of the batch is
      // read again afterwards. At least one opportunity is written per read.
      if (processed > 0 && slicer.due()) break;
      processed += 1;
      index += 1;
      try {
        const stored = storedByOpportunity.get(deal.opportunityId);
        const storedContradictions = legacyContradictions.get(deal.opportunityId);
        if (!force && storedScoreIsCurrent(stored, result, storedContradictions)) {
          counts.skipped += 1;
          continue;
        }
        // An event describes a change in conclusions, not a change in version
        // metadata, so it is gated on the semantic digest rather than the
        // fingerprint. A rules bump that reproduces the same score is silent.
        // The batched read already carries the stored digest, so deciding this
        // costs no extra query.
        const semanticallyChanged = !semanticDigestIsCurrent(stored, result, storedContradictions);
        // A forced or version-only refresh over a reviewed, semantically
        // equivalent v111 digest keeps the exact digest the operator
        // acknowledged. Otherwise changing only the digest encoding would make
        // the derived review state falsely stale.
        const row = machineScoreRow(deal, result);
        if (!semanticallyChanged
          && stored?.reviewed_at
          && stored.semantic_digest !== result.semanticDigest) {
          row.semantic_digest = stored.semantic_digest;
        }
        // Keep the score/currentness data flow identical when activity recording
        // is suppressed; only the operator-facing event emission is optional.
        const previous = semanticallyChanged
          ? await storage.getDealHunterOpportunityScore(deal.opportunityId)
          : null;
        await storage.writeDealHunterOpportunityScore(row, result.evidence);
        if (semanticallyChanged && recordActivity) {
          await emitRescoreEvent({ storage, deal, previous, row, actor });
        }
        if (semanticallyChanged) {
          counts.changed += 1;
        } else {
          counts.versionOnly += 1;
        }
        counts.scored += 1;
      } catch (error) {
        counts.failed += 1;
        errors.push({ opportunityId: deal.opportunityId, error: normalizeText(error.message, 500) });
      }
    }
    if (slicer.due()) await slicer.yield();
  }

  await slicer.maybeYield();
  let eligibilityReconciliation = null;
  if (authoritativeOpportunityIds && counts.failed === 0) {
    try {
      eligibilityReconciliation = await storage.reconcileDealHunterCurrentScoreEligibility(authoritativeOpportunityIds);
    } catch (error) {
      return {
        ok: false,
        status: 503,
        error: `Current-triage eligibility could not be reconciled: ${normalizeText(error.message, 500)}`,
        review: authoritativeReview,
        counts,
        errors: [],
        rulesVersion: DEAL_SCORING_RULES_VERSION,
        engineVersion: DEAL_SCORING_ENGINE_VERSION,
        profileVersion: DEAL_SCORING_PROFILE_VERSION,
      };
    }
  }

  return {
    ok: counts.failed === 0,
    status: counts.failed > 0 ? 207 : 200,
    ...(authoritativeReview ? { review: authoritativeReview } : {}),
    ...(authoritativeOpportunityIds ? { identityHeld: identityHeldListings(authoritativeReview, candidates) } : {}),
    ...(authoritativeReview?.outreachCreated !== undefined ? {
      outreachCreated: authoritativeReview.outreachCreated,
      touchesScheduled: authoritativeReview.touchesScheduled,
      providerSeamEntries: authoritativeReview.providerSeamEntries,
      providerCalls: authoritativeReview.providerCalls,
    } : {}),
    counts,
    currentFingerprints,
    errors: errors.slice(0, 100),
    eligibilityReconciliation,
    rulesVersion: DEAL_SCORING_RULES_VERSION,
    engineVersion: DEAL_SCORING_ENGINE_VERSION,
    profileVersion: DEAL_SCORING_PROFILE_VERSION,
  };
}

/**
 * Preview what a refresh would do, writing nothing.
 *
 * This exists because a rules-version bump stales every stored fingerprint. The
 * preview separates opportunities whose conclusions actually move from those
 * whose only difference is version metadata, so an operator can see before
 * executing whether a rebuild will flood the review queue.
 */
export async function previewOpportunityScoreRefresh({
  deals = null,
  opportunityIds = [],
  reviewMode = 'full-backfill',
  storage = getStorage(),
} = {}) {
  if (typeof storage.getDealHunterOpportunityScore !== 'function') {
    return { ok: false, status: 503, error: 'Durable opportunity scoring storage is unavailable.' };
  }

  let candidates = Array.isArray(deals) ? deals : null;
  if (!candidates) {
    const collected = await collectScoredOpportunities({ reviewMode, storage });
    if (collected.review?.scoringDeferred) {
      return {
        ok: false,
        status: 503,
        preview: true,
        scoringDeferred: true,
        error: deferredScoringError(collected.review),
        review: collected.review,
        counts: {
          considered: 0,
          newlyScored: 0,
          unchanged: 0,
          versionOnly: 0,
          semanticChange: 0,
          scoreChange: 0,
          classificationChange: 0,
          gateChange: 0,
          evidenceOnlyChange: 0,
          highFitToWatchlist: 0,
          watchlistToHighFit: 0,
          newlyGated: 0,
          gateLifted: 0,
          operatorPrioritized: 0,
          reviewedAffected: 0,
          reviewedFlaggedChanged: 0,
          estimatedWrites: 0,
        },
        samples: [],
        confirmationRequired: fullRebuildConfirmation,
      };
    }
    candidates = collected.scoredDeals || [];
  }
  const requested = new Set(opportunityIds.map((id) => String(id || '').trim()).filter(Boolean));
  const scoped = candidates
    .filter((deal) => deal?.opportunityId && deal.identityStatus === 'resolved')
    .filter((deal) => requested.size === 0 || requested.has(deal.opportunityId))
    .slice(0, maxRefreshBatch);
  const evaluated = [];
  for (const deal of scoped) {
    evaluated.push({
      deal,
      result: scoreOpportunity(deal),
      stored: await storage.getDealHunterOpportunityScore(deal.opportunityId),
    });
  }
  const storedByOpportunity = new Map(
    evaluated.filter(({ stored }) => stored).map(({ deal, stored }) => [deal.opportunityId, stored]),
  );
  const legacyContradictions = await loadLegacyContradictions(storage, evaluated, storedByOpportunity);

  const counts = {
    considered: scoped.length,
    newlyScored: 0,
    unchanged: 0,
    versionOnly: 0,
    semanticChange: 0,
    scoreChange: 0,
    classificationChange: 0,
    gateChange: 0,
    evidenceOnlyChange: 0,
    highFitToWatchlist: 0,
    watchlistToHighFit: 0,
    newlyGated: 0,
    gateLifted: 0,
    operatorPrioritized: 0,
    reviewedAffected: 0,
    reviewedFlaggedChanged: 0,
    estimatedWrites: 0,
  };
  const samples = [];

  for (const { deal, result, stored } of evaluated) {
    if (!stored) {
      counts.newlyScored += 1;
      counts.estimatedWrites += 1;
      continue;
    }

    const semanticChange = stored.semantic_digest !== result.semanticDigest;
    const storedContradictions = legacyContradictions.get(deal.opportunityId);
    if (storedScoreIsCurrent(stored, result, storedContradictions)) {
      counts.unchanged += 1;
      continue;
    }
    counts.estimatedWrites += 1;
    if (!semanticChange || semanticDigestIsCurrent(stored, result, storedContradictions)) {
      // Same conclusions, different version metadata. This is the case a
      // version bump produces and the case that must not flood review.
      counts.versionOnly += 1;
      continue;
    }

    counts.semanticChange += 1;
    const scoreMoved = stored.fit_score !== result.fitScore;
    const statusMoved = stored.score_status !== result.scoreStatus;
    const gatesMoved = JSON.stringify((stored.gates || []).map((gate) => gate.ruleId).sort())
      !== JSON.stringify(result.gates.map((gate) => gate.ruleId).sort());
    if (scoreMoved) counts.scoreChange += 1;
    if (statusMoved) counts.classificationChange += 1;
    if (gatesMoved) counts.gateChange += 1;
    if (!scoreMoved && !statusMoved && !gatesMoved) counts.evidenceOnlyChange += 1;
    if (stored.high_fit && !(result.actionEligibility?.highFit === true)) counts.highFitToWatchlist += 1;
    if (!stored.high_fit && result.actionEligibility?.highFit === true) counts.watchlistToHighFit += 1;
    if (!stored.should_remove && result.shouldRemove) counts.newlyGated += 1;
    if (stored.should_remove && !result.shouldRemove) counts.gateLifted += 1;
    if (stored.operator_priority && stored.operator_priority !== 'normal') counts.operatorPrioritized += 1;
    if (stored.reviewed_at) {
      counts.reviewedAffected += 1;
      counts.reviewedFlaggedChanged += 1;
    }
    if (samples.length < 25) {
      samples.push({
        opportunityId: deal.opportunityId,
        previousScore: stored.fit_score,
        score: result.fitScore,
        previousStatus: stored.score_status,
        status: result.scoreStatus,
        reviewed: Boolean(stored.reviewed_at),
        operatorPriority: stored.operator_priority || 'normal',
      });
    }
  }

  return {
    ok: true,
    status: 200,
    preview: true,
    currentRulesVersion: DEAL_SCORING_RULES_VERSION_PREVIOUS,
    proposedRulesVersion: DEAL_SCORING_RULES_VERSION,
    engineVersion: DEAL_SCORING_ENGINE_VERSION,
    profileVersion: DEAL_SCORING_PROFILE_VERSION,
    counts,
    samples,
    confirmationRequired: fullRebuildConfirmation,
  };
}

/**
 * Admin-triggered refresh. A narrow refresh runs unguarded; a forced rebuild of
 * every score requires the typed confirmation, matching the reconciliation and
 * CRM sync conventions.
 */
export async function requestOpportunityScoreRefresh({
  opportunityIds = [],
  force = false,
  confirmation = '',
  requestedBy = '',
  storage = getStorage(),
} = {}) {
  const scoped = opportunityIds.map((id) => String(id || '').trim()).filter(Boolean);
  if (force && scoped.length === 0 && normalizeText(confirmation, 80) !== fullRebuildConfirmation) {
    return {
      ok: false,
      status: 400,
      error: `Type ${fullRebuildConfirmation} to force a rebuild of every opportunity score.`,
    };
  }
  return refreshOpportunityScores({
    opportunityIds: scoped,
    force: Boolean(force),
    actor: normalizeText(requestedBy, 160) || 'admin',
    storage,
  });
}
