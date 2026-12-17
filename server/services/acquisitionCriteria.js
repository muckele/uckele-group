// The owner's acquisition criteria (set 2026-12-16), in one place. The fit scorer and the
// must-have checks both read these, so a limit cannot differ between the two.
// Keep this module free of storage and configuration imports.

import { stateNameCodes, trustedTargetStates } from './targetStates.js';

export const acquisitionLimits = Object.freeze({
  minimumAnnualProfit: 350_000,
  maximumAnnualProfit: 1_250_000,
  maximumAskingPrice: 2_000_000,
  maximumProfitMultiple: 4,
  minimumYearsEstablished: 5,
  minimumAnnualRevenue: 1_000_000,
  maximumAnnualRevenue: 5_000_000,
});

// Trades that say on their own what the business does.
const specificTradeTerms = Object.freeze([
  'hvac', 'plumbing', 'plumber', 'electrical', 'electrician', 'landscape', 'landscaping',
  'landscaper', 'pest control', 'cleaning', 'janitorial', 'maintenance', 'repair', 'restoration',
  'field service', 'commercial service', 'environmental', 'waste', 'property management',
]);
// Target industries too broad to say what the business does: a "healthcare services" listing
// may still be a dental practice, so its description keeps deciding the category gate.
const broadIndustryTerms = Object.freeze([
  'electric', 'pet', 'veterinary', 'healthcare service', 'professional service', 'home service',
]);
export const targetIndustryTerms = Object.freeze([...specificTradeTerms, ...broadIndustryTerms]);

function namesTerm(text, terms) {
  return terms.some((term) => new RegExp(
    `(^|[^a-z0-9])${term.replace(/\s+/g, '\\s+')}(?:s|es)?([^a-z0-9]|$)`, 'i').test(text));
}

/** True when the text names a target industry, singular or plural. */
export function namesTargetIndustry(text = '') {
  return namesTerm(String(text || ''), targetIndustryTerms);
}

// "HVAC Service for Restaurants" is an HVAC business: drop who a name says it serves.
function withoutCustomers(value) {
  return String(value || '').replace(/(^|[^a-z0-9])(?:for|serving|servicing)\s.*$/i, '$1');
}

/** What the listing says the business is: its name and industry, without who it serves. */
export function businessIdentityText({ name, industry } = {}) {
  return `${withoutCustomers(name)} | ${withoutCustomers(industry)}`;
}

/** True when the name or industry names a trade specific enough to outweigh description words. */
export function namesSpecificTrade(deal = {}) {
  return namesTerm(businessIdentityText(deal), specificTradeTerms);
}

// Conditions on who may own the business. They exclude a listing wherever they appear.
export const ownershipConditionTerms = Object.freeze([
  'must be a physician', 'licensed physician required', 'physician-owned', 'doctor-owned',
]);

const otherStateNames = Object.freeze({
  ALABAMA: 'AL', ALASKA: 'AK', ARKANSAS: 'AR', COLORADO: 'CO', DELAWARE: 'DE',
  'DISTRICT OF COLUMBIA': 'DC', FLORIDA: 'FL', GEORGIA: 'GA', HAWAII: 'HI', IDAHO: 'ID',
  ILLINOIS: 'IL', INDIANA: 'IN', IOWA: 'IA', KANSAS: 'KS', KENTUCKY: 'KY', LOUISIANA: 'LA',
  MAINE: 'ME', MARYLAND: 'MD', MASSACHUSETTS: 'MA', MICHIGAN: 'MI', MINNESOTA: 'MN',
  MISSISSIPPI: 'MS', MISSOURI: 'MO', MONTANA: 'MT', NEBRASKA: 'NE', 'NEW HAMPSHIRE': 'NH',
  'NEW MEXICO': 'NM', 'NORTH CAROLINA': 'NC', 'NORTH DAKOTA': 'ND', OHIO: 'OH', OKLAHOMA: 'OK',
  OREGON: 'OR', PENNSYLVANIA: 'PA', 'RHODE ISLAND': 'RI', 'SOUTH CAROLINA': 'SC',
  'SOUTH DAKOTA': 'SD', TENNESSEE: 'TN', TEXAS: 'TX', UTAH: 'UT', VERMONT: 'VT', VIRGINIA: 'VA',
  WASHINGTON: 'WA', 'WEST VIRGINIA': 'WV', WISCONSIN: 'WI', WYOMING: 'WY',
});
const otherStateCodes = new Set(Object.values(otherStateNames));

/**
 * The US state outside the target list that a deal's state or location names, or ''. A code
 * counts only as the whole state field or after a comma ("Austin, TX"), because codes such as
 * IN, OR and ME are also ordinary words.
 */
export function otherUsStateIn({ state, location } = {}) {
  const stateText = String(state || '').trim().toUpperCase();
  if (otherStateCodes.has(stateText)) return stateText;
  if (otherStateNames[stateText]) return otherStateNames[stateText];
  // A state field that names anywhere else (a province, say) is not overruled by the location.
  if (stateText && !trustedTargetStates.includes(stateText) && !stateNameCodes[stateText]) return '';
  for (const part of String(location || '').split(/[,|]/).slice(1)) {
    const text = part.trim().replace(/\s+\d{5}(?:-\d{4})?$/, '').toUpperCase();
    if (otherStateCodes.has(text)) return text;
    if (otherStateNames[text]) return otherStateNames[text];
  }
  return otherStateNames[String(location || '').trim().toUpperCase()] || '';
}

const southernCaliforniaPlaces = [
  'southern california', 'socal', 'inland empire', 'coachella valley', 'san fernando valley',
  'san gabriel valley', 'los angeles', 'orange', 'san diego', 'riverside', 'san bernardino',
  'ventura', 'santa barbara', 'imperial', 'long beach', 'santa monica', 'pasadena', 'burbank',
  'glendale', 'torrance', 'pomona', 'santa clarita', 'palmdale', 'lancaster', 'anaheim', 'irvine',
  'santa ana', 'huntington beach', 'costa mesa', 'fullerton', 'garden grove', 'newport beach',
  'chula vista', 'oceanside', 'carlsbad', 'escondido', 'el cajon', 'corona', 'temecula',
  'murrieta', 'palm springs', 'palm desert', 'ontario', 'rancho cucamonga', 'fontana', 'oxnard',
  'thousand oaks', 'simi valley',
];
const southernCaliforniaPattern = new RegExp(`(^|[^a-z])(?:${southernCaliforniaPlaces.join('|')})([^a-z]|$)`, 'i');

/** True for a California deal whose city, county or location is in Southern California. */
export function isSouthernCalifornia({ state, city, county, location } = {}) {
  return String(state || '').trim().toUpperCase() === 'CA'
    && [city, county, location].some((value) => southernCaliforniaPattern.test(String(value || '')));
}
