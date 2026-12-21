import { getConfig } from '../config.js';
import {
  acquisitionLimits, businessAgeYears, foreignPlaceIn, governingMultiple, namesTargetIndustry, namesUpkeepOrWaste, otherUsStateIn,
  targetIndustryIsUnclear, targetIndustryTerms,
} from './acquisitionCriteria.js';
import { asJudged, limitCellLabels, saysFiveYears, saysUnderFiveYears, youngerThanMinimumYears } from './listingLimitCells.js';
import { stateNameCodes, targetStatesIn, trustedTargetStates } from './targetStates.js';

export { stateNameCodes, targetStatesIn };

// The inbox query names this version too: a new one needs a migration that replaces
// list_deal_hunter_fresh_inbox_v1.
export const DEAL_CRITERIA_PROFILE_VERSION = 'uckele-criteria-v2';

const REVIEW_FLOOR = 75;
const AUTOMATIC_FLOOR_MINIMUM = 90;

const OBSERVED_TEXT_LIMIT = 200;

// Strings are trimmed first, so blank or whitespace-only text is unknown rather
// than Number('  ') === 0 (spec 4.2).
function finiteNumber(value) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '') return null;
  const number = Number(text);
  return Number.isFinite(number) ? number : null;
}

// criteria_result is bounded JSON (spec 5): observed text never exceeds the limit.
function boundedObserved(text) {
  // By code point, so a surrogate pair is never cut in half.
  const points = Array.from(text);
  return points.length > OBSERVED_TEXT_LIMIT ? points.slice(0, OBSERVED_TEXT_LIMIT).join('') : text;
}

export function getDealCriteriaProfile(config = getConfig()) {
  const configured = finiteNumber(config?.dealHunter?.criteria?.automaticFloor);
  return Object.freeze({
    version: DEAL_CRITERIA_PROFILE_VERSION,
    ...acquisitionLimits,
    targetStates: trustedTargetStates,
    targetIndustryTerms,
    reviewFloor: REVIEW_FLOOR,
    automaticFloor: Math.max(AUTOMATIC_FLOOR_MINIMUM, configured ?? AUTOMATIC_FLOOR_MINIMUM),
  });
}

function evaluateProfit(deal, profile) {
  const observed = finiteNumber(deal.annualProfit);
  // The limit travels with the result so the inbox words the failed rule from
  // the same profile that decided it.
  const limit = { min: profile.minimumAnnualProfit, max: profile.maximumAnnualProfit };
  if (observed === null) return { id: 'profit', outcome: 'unknown', observed: null, limit };
  const pass = observed >= profile.minimumAnnualProfit && observed <= profile.maximumAnnualProfit;
  return { id: 'profit', outcome: pass ? 'pass' : 'fail', observed, limit };
}

function evaluateMultiple(deal, profile) {
  const observed = governingMultiple({ profitMultiple: finiteNumber(deal.profitMultiple), judgedMultiple: deal.judgedMultiple,
    askingPrice: finiteNumber(deal.askingPrice), annualProfit: finiteNumber(deal.annualProfit) })?.value ?? null;
  const limit = { max: profile.maximumProfitMultiple };
  if (observed === null) return { id: 'multiple', outcome: 'unknown', observed: null, limit };
  const pass = observed > 0 && observed <= profile.maximumProfitMultiple;
  return { id: 'multiple', outcome: pass ? 'pass' : 'fail', observed, limit };
}

function evaluatePrice(deal, profile) {
  let observed = finiteNumber(deal.askingPrice);
  if (observed === null) {
    const multiple = finiteNumber(deal.profitMultiple);
    const annualProfit = finiteNumber(deal.annualProfit);
    if (multiple !== null && annualProfit !== null && multiple > 0 && annualProfit > 0) {
      observed = Math.round(multiple * annualProfit);
    }
  }
  const limit = { max: profile.maximumAskingPrice };
  if (observed === null || observed <= 0) return { id: 'price', outcome: 'unknown', observed: null, limit };
  return { id: 'price', outcome: observed <= limit.max ? 'pass' : 'fail', observed, limit };
}

function evaluateRevenue(deal, profile) {
  const observed = finiteNumber(deal.annualRevenue);
  const limit = { min: profile.minimumAnnualRevenue, max: profile.maximumAnnualRevenue };
  if (observed === null || observed <= 0) return { id: 'revenue', outcome: 'unknown', observed: null, limit };
  const pass = observed >= limit.min && observed <= limit.max;
  return { id: 'revenue', outcome: pass ? 'pass' : 'fail', observed, limit };
}

function evaluateAge(deal, profile) {
  const observed = businessAgeYears(finiteNumber(deal.yearsEstablished));
  const limit = { min: profile.minimumYearsEstablished };
  const flag = String(deal.fiveYearsFlag ?? '').trim();
  const flaggedYoung = saysUnderFiveYears(flag);
  if (observed !== null) {
    const pass = observed >= limit.min;
    return { id: 'age', outcome: pass ? 'pass' : 'fail', observed: observed === youngerThanMinimumYears ? null : observed, limit,
      ...(pass && flaggedYoung ? { ownerDecides: true, note: 'Years in business and the 5+ years answer disagree' } : {}) };
  }
  // Some sources only answer "5+ years?" yes or no.
  if (saysFiveYears(flag)) return { id: 'age', outcome: 'pass', observed: null, limit };
  return { id: 'age', outcome: flaggedYoung ? 'fail' : 'unknown', observed: null, limit };
}

const limitChecks = Object.freeze([
  ['annualProfit', evaluateProfit],
  ['profitMultiple', evaluateMultiple],
  ['askingPrice', evaluatePrice],
  ['annualRevenue', evaluateRevenue],
  ['yearsEstablished', evaluateAge],
]);

function evaluateLimit(evaluate, deal, profile) {
  const result = evaluate(asJudged(deal), profile);
  // Unknown only because a cell it is worked out from could not be read, not because nothing was said.
  const unread = result.outcome === 'unknown' && evaluate(asJudged({ ...deal, scoringAmounts: null }), profile).outcome !== 'unknown';
  return unread ? { ...result, ownerDecides: true } : result;
}

/** The questions of both, field by field. Where both ask about the same field, the owner sees both. */
export function joinQuestions(first, second) {
  const joined = { ...first };
  for (const [field, text] of Object.entries(second ?? {})) {
    joined[field] = [...new Set([joined[field], text].filter(Boolean).flatMap((question) => question.split(' · ')))].join(' · ');
  }
  return joined;
}

/**
 * The limits of one listing found in two source records, where `merged` is the record kept for both:
 * { limitQuestions, scoringAmounts }. The questions are those of both records, and every limit the
 * records disagree on where the other record's number is on the other side of it. Such a limit is the
 * owner's to decide, so when the number kept is the one that fails, the listing is judged on the other.
 */
export function mergedLimits(deal = {}, other = {}, merged = deal) {
  const profile = getDealCriteriaProfile();
  const own = { ...asJudged(deal), scoringAmounts: null, scoringYearsEstablished: null };
  const { annualProfit, annualRevenue, askingPrice, profitMultiple, judgedMultiple, yearsEstablished, fiveYearsFlag } = asJudged(other);
  const theirs = Object.entries({
    annualProfit, annualRevenue, askingPrice, profitMultiple, judgedMultiple, yearsEstablished, fiveYearsFlag,
  }).filter(([, value]) => value !== null && value !== undefined && value !== '');
  const filled = { ...Object.fromEntries(theirs), ...Object.fromEntries(Object.entries(own)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')) };
  const allTheirs = { ...filled, ...Object.fromEntries(theirs) };
  const readings = [filled, ...theirs.map(([field, value]) => ({ ...filled, [field]: value })), allTheirs];
  const limitQuestions = joinQuestions(deal.limitQuestions, other.limitQuestions);
  const disagree = (field) => `Sources disagree on ${limitCellLabels[field].toLowerCase()}`;
  for (const [field, evaluate] of limitChecks) {
    if (limitQuestions[field]) continue;
    const results = readings.map((reading) => evaluate(reading, profile));
    if (results.some((result) => result.outcome === 'pass')
      && results.some((result) => result.outcome === 'fail' || result.ownerDecides)) limitQuestions[field] = disagree(field);
  }

  const scoringAmounts = { ...merged.scoringAmounts };
  // The multiple comes last: it is worked out from the price and the profit judged here.
  const multipleLast = [...limitChecks.filter(([field]) => field !== 'profitMultiple'), ['profitMultiple', evaluateMultiple]];
  for (const [field, evaluate] of multipleLast) {
    const judge = (record) => evaluate(asJudged(record), profile);
    if (judge({ ...merged, scoringAmounts }).outcome !== 'fail') continue;
    const unread = (record) => record.scoringAmounts?.[field] === null;
    const inside = [deal, other, allTheirs].find((record) => ['pass', unread(record) && 'unknown'].includes(judge(record).outcome));
    if (!inside) continue;
    if (field === 'yearsEstablished') {
      const judged = asJudged(inside);
      Object.assign(scoringAmounts, { yearsEstablished: judged.yearsEstablished ?? null, fiveYearsFlag: judged.fiveYearsFlag ?? '' });
    } else {
      scoringAmounts[field === 'profitMultiple' ? 'judgedMultiple' : field] = unread(inside) ? null : judge(inside).observed;
    }
    limitQuestions[field] ||= disagree(field);
  }
  return { limitQuestions, scoringAmounts };
}

function evaluateGeography(deal, profile) {
  const fields = [deal.location, deal.state].map((value) => String(value || '').trim()).filter(Boolean);
  const targetStates = [...profile.targetStates];
  if (fields.length === 0) return { id: 'geography', outcome: 'unknown', observed: null, targetStates };
  const observed = boundedObserved(fields.join(' | '));
  // Outside the United States is out, even where a part reads like a target state ("Toronto, ON,
  // CA" or "Baja California").
  if (foreignPlaceIn(deal)) return { id: 'geography', outcome: 'fail', observed, targetStates };
  // A strong deal in another US state is acceptable, but the owner decides on each one. "Nevada,
  // MO" names a target state too, so another state is looked for first.
  if (otherUsStateIn(deal)) {
    return { id: 'geography', outcome: 'pass', observed, targetStates, ownerDecides: true };
  }
  const pass = fields.some((field) => targetStatesIn(field, profile.targetStates).length > 0);
  return { id: 'geography', outcome: pass ? 'pass' : 'fail', observed, targetStates };
}

function evaluateIndustry(deal) {
  const observed = `${deal.name || ''} ${deal.industry || ''}`.replace(/\s+/g, ' ').trim();
  if (!observed) return { id: 'industry', outcome: 'unknown', observed: null };
  const identity = `${deal.name || ''}\n${deal.industry || ''}`;
  if (!namesTargetIndustry(identity)) return { id: 'industry', outcome: 'fail', observed: boundedObserved(observed) };
  const passed = { id: 'industry', outcome: 'pass', observed: boundedObserved(observed) };
  if (!targetIndustryIsUnclear(identity, deal.scoringDescription ?? deal.description)) return passed;
  const label = deal.industry || deal.name;
  return { ...passed, ownerDecides: true, note: `"${Array.from(label).slice(0, 60).join('')}" ${namesUpkeepOrWaste(label)
    ? 'may not be a target industry' : 'does not say what the business does'}` };
}

function evaluateGates(deal) {
  const gates = Array.isArray(deal.gates) ? deal.gates : [];
  return { id: 'gates', outcome: gates.length > 0 ? 'fail' : 'pass', observed: gates.length };
}

export function evaluateDealCriteria(deal = {}, { profile = getDealCriteriaProfile() } = {}) {
  // What a cell or another copy of the listing leaves open is the owner's to decide (see
  // readLimitCells and otherCopyQuestions).
  const asked = (field, entry) => (deal.limitQuestions?.[field]
    ? { ...entry, ownerDecides: true, note: deal.limitQuestions[field] } : entry);
  const mustHaves = [
    ...limitChecks.map(([field, evaluate]) => asked(field, evaluateLimit(evaluate, deal, profile))),
    evaluateGeography(deal, profile),
    asked('industry', evaluateIndustry(deal)),
    asked('gates', evaluateGates(deal)),
  ];
  const failed = mustHaves.filter((entry) => entry.outcome === 'fail').map((entry) => entry.id);
  const unknown = mustHaves.filter((entry) => entry.outcome === 'unknown').map((entry) => entry.id);
  const score = finiteNumber(deal.fitScore) ?? finiteNumber(deal.score) ?? 0;

  let group;
  if (score < profile.reviewFloor) group = 'below-review';
  else if (failed.length > 0) group = 'near-miss';
  // Something the source did not say is asked for; a cell that says it unclearly is the owner's to read.
  else if (mustHaves.some((entry) => entry.outcome === 'unknown' && !entry.ownerDecides)) group = 'needs-info';
  else if (score >= profile.automaticFloor && !mustHaves.some((entry) => entry.ownerDecides)) group = 'auto';
  else group = 'review';

  return { profileVersion: profile.version, group, mustHaves, failed, unknown };
}
