import { getConfig } from '../config.js';
import {
  acquisitionLimits, businessAgeYears, foreignPlaceIn, governingMultiple, namesTargetIndustry, otherUsStateIn,
  targetIndustryTerms,
} from './acquisitionCriteria.js';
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
  const observed = governingMultiple({ profitMultiple: finiteNumber(deal.profitMultiple),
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
  const observed = businessAgeYears(finiteNumber(deal.scoringYearsEstablished ?? deal.yearsEstablished));
  const limit = { min: profile.minimumYearsEstablished };
  if (observed !== null) {
    return { id: 'age', outcome: observed >= limit.min ? 'pass' : 'fail', observed, limit };
  }
  // Some sources only answer "5+ years?" yes or no.
  const flag = String(deal.fiveYearsFlag ?? '').trim();
  if (/^(yes|true|y|1)$/i.test(flag)) return { id: 'age', outcome: 'pass', observed: null, limit };
  return { id: 'age', outcome: /^(no|false|n|0)$/i.test(flag) ? 'fail' : 'unknown', observed: null, limit };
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
  return { id: 'industry', outcome: namesTargetIndustry(observed) ? 'pass' : 'fail', observed: boundedObserved(observed) };
}

function evaluateGates(deal) {
  const gates = Array.isArray(deal.gates) ? deal.gates : [];
  return { id: 'gates', outcome: gates.length > 0 ? 'fail' : 'pass', observed: gates.length };
}

export function evaluateDealCriteria(deal = {}, { profile = getDealCriteriaProfile() } = {}) {
  const mustHaves = [
    evaluateProfit(deal, profile),
    evaluateMultiple(deal, profile),
    evaluatePrice(deal, profile),
    evaluateRevenue(deal, profile),
    evaluateAge(deal, profile),
    evaluateGeography(deal, profile),
    evaluateIndustry(deal),
    evaluateGates(deal),
  ];
  const failed = mustHaves.filter((entry) => entry.outcome === 'fail').map((entry) => entry.id);
  const unknown = mustHaves.filter((entry) => entry.outcome === 'unknown').map((entry) => entry.id);
  const score = finiteNumber(deal.fitScore) ?? finiteNumber(deal.score) ?? 0;

  let group;
  if (score < profile.reviewFloor) group = 'below-review';
  else if (failed.length > 0) group = 'near-miss';
  else if (unknown.length > 0) group = 'needs-info';
  else if (score >= profile.automaticFloor && !mustHaves.some((entry) => entry.ownerDecides)) group = 'auto';
  else group = 'review';

  return { profileVersion: profile.version, group, mustHaves, failed, unknown };
}
