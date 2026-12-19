// The owner's acquisition criteria (set 2026-12-16), in one place. The fit scorer and the
// must-have checks both read these, so a limit cannot differ between the two.
// Keep this module free of storage and configuration imports.

import { normalizeListingText, sentencesOf } from './listingSentences.js';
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

// "Cleaning" alone is also a dry cleaner, a product or a machine, so the word needs its trade.
const cleaningTerms = Object.freeze([
  'housecleaning', 'cleaning service', 'cleaning company', 'cleaning business', 'cleaning contractor',
  ...['commercial', 'residential', 'domestic', 'house', 'home', 'office', 'building', 'facility', 'janitorial',
    'industrial', 'construction', 'restaurant', 'kitchen', 'hood', 'exhaust', 'medical', 'hospital', 'school',
    'hotel', 'apartment', 'warehouse', 'carpet', 'rug', 'upholstery', 'floor', 'tile', 'grout', 'window', 'gutter',
    'roof', 'chimney', 'duct', 'vent', 'drain', 'sewer', 'septic', 'tank', 'pool', 'solar panel', 'exterior', 'pressure']
    .flatMap((what) => [`${what} cleaning`, `${what} cleaner`]),
]);
const healthTerms = Object.freeze([
  'home health', 'home healthcare', 'home care', 'healthcare service', 'health care service',
]);

// Trades that say on their own what the business does.
const specificTradeTerms = Object.freeze([
  'hvac', 'heating', 'air conditioning', 'refrigeration', 'plumbing', 'plumber', 'electrical',
  'electrician', 'landscape', 'landscaping',
  'landscaper', 'lawn care', 'lawn service', 'tree service', 'tree care', 'pest control',
  'pest management', 'exterminator', 'exterminating', 'termite', ...cleaningTerms,
  'janitorial', 'janitor', 'custodial', 'housekeeping', 'maid service', 'maintenance', 'repair',
  'restoration', 'field service', 'commercial service', 'environmental', 'waste',
  'property management', 'home health', 'home healthcare', 'home care', 'accounting', 'bookkeeping', 'cpa',
  'engineering service', 'engineering firm',
]);
// Target industries too broad to say what the business does: a "healthcare services" listing
// may still be a dental practice, so its description keeps deciding the category gate.
const broadIndustryTerms = Object.freeze([
  'electric', 'pet', 'veterinary', 'healthcare service', 'health care service', 'professional service', 'home service',
]);
// The broadest of them cover physical therapy, architects and pet shops: the owner decides.
const ownerDecidesTerms = Object.freeze(broadIndustryTerms.filter((term) => !['electric', 'home service'].includes(term)));
export const targetIndustryTerms = Object.freeze([...specificTradeTerms, ...broadIndustryTerms]);

// A body shop, a hair clinic and a paper broker use these words too. Like "cleaning", they say what
// the business does only with a fitting word; alone, the owner decides.
const upkeepTerms = Object.freeze(['repair', 'maintenance', 'restoration', 'field service', 'commercial service']);
const wasteTerms = Object.freeze(['waste', 'environmental']);
// Fitting anywhere in the name or industry: "Elevator Pros / Building Maintenance".
const upkeepOf = Object.freeze([
  'roof', 'roofing', 'gutter', 'siding', 'chimney', 'garage door', 'overhead door', 'concrete', 'masonry', 'stucco', 'drywall', 'insulation',
  'flooring', 'hardwood', 'carpet', 'tile', 'grout', 'countertop', 'asphalt', 'paving', 'pavement', 'parking lot', 'elevator', 'escalator',
  'boiler', 'furnace', 'chiller', 'water heater', 'water treatment', 'duct', 'generator', 'equipment', 'machinery', 'appliance', 'forklift',
  'drain', 'sewer', 'septic', 'pipeline', 'grease trap', 'backflow', 'irrigation', 'sprinkler', 'fire protection', 'fire alarm', 'fire safety',
  'playground', 'handyman', 'mold', 'disaster', 'biohazard',
  '(?:water|fire|flood|smoke|storm)(?: (?:&|and) (?:water|fire|flood|smoke|mold))* (?:damage|loss|restoration)',
]);
const wasteOf = Object.freeze([
  'septic', 'sewer', 'grease', 'portable toilet', 'portable restroom', 'dumpster', 'roll-?off', 'hauling', 'hauler', 'junk', 'trash', 'garbage',
  'refuse', 'removal', 'disposal', 'collection', 'pick-?up', 'pumping', 'sanitation', 'hazardous', 'hazmat', 'spill', 'clean-?up',
  'remediation', 'abatement', 'asbestos', 'mold',
]);
// Fitting only right beside the word: "Commercial Maintenance", but not "Commercial Truck Repair".
const besideUpkeep = '(?:home|house|building|facility|facilities|property|grounds|commercial|residential|industrial|office|apartment|hoa|school'
  + '|hospital|hotel|restaurant|warehouse|plant|door|window|gate|fence|deck|floor|stone|brick|foundation|kitchen|bathroom|pool|lawn|garden|yard'
  + '|lighting|sign|solar|alarm|pump|compressor|crane|dock|pipe)s?';

const termsPattern = (terms, flags = 'i') => new RegExp(
  `(?<![a-z0-9])(?:${terms.map((term) => term.replace(/\s+/g, '\\s+')).join('|')})(?:s|es)?(?![a-z0-9])`, flags);
const specificTradePattern = termsPattern(specificTradeTerms);
const upkeepPattern = termsPattern(upkeepTerms);
const wastePattern = termsPattern(wasteTerms);
const upkeepOfPattern = termsPattern(upkeepOf);
const wasteOfPattern = termsPattern(wasteOf);
const besideUpkeepPattern = new RegExp(`\\b${besideUpkeep}\\s+(?:(?:improvement|remodeling|renovation|construction|installation|service|cleaning)s?\\s+)?`
  + `(?:(?:and|&)\\s+(?:${besideUpkeep}\\s+)?)?(?:repair|maintenance|restoration|field\\s+service)s?\\b`
  + '|\\b(?:building|facility|facilities|property)\\s+services?\\s*$', 'i');
const damageRestored = /\b(?:water|fire|flood|smoke|storm|mold)\s+(?:damage|loss|remediation)\b/i;
const vehicles = /\b(?:auto|automotive|car|truck|trucking|vehicle|rv|boat|marine|aircraft|aviation)s?\b/i;
const targetIndustryPattern = termsPattern(targetIndustryTerms);
const settledIndustryPattern = termsPattern(targetIndustryTerms
  .filter((term) => ![...ownerDecidesTerms, ...upkeepTerms, ...wasteTerms].includes(term)));
const healthPattern = termsPattern(healthTerms, 'gi');
// Marketplaces list these under "Home Care" too. Within one line: the name "Senior Care" beside
// the industry "Home Care" is not a care home.
const careHomeOrDaycare = /\brcfes?\b|\b(?:\d+|four|five|six)[ -]*beds?\b|\bcare +homes?\b|\bboard +and +care\b|\bday[ -]*care\b|\bchild[ -]*care\b|\bpre-?schools?\b/i;
const schoolOrClinic = /\bacadem(?:y|ies)\b|\bpa?ediatrics?\b|\btherap(?:y|ies|ists?)\b/i;
const cleaningPattern = termsPattern(cleaningTerms, 'gi');

// Businesses that share a word or a marketplace category with a target industry: a dry cleaner under
// "Cleaning Services", a pharmacy under "Healthcare Services", a heating-oil dealer. Where the text
// names one, that word does not count; another trade it names ("Laundry Equipment Repair") does.
const lookalikes = [
  { named: /dry[\s-]*clean|laundr|\bwash\s*(?:&|and)\s*fold\b|\bsalons?\b/i, words: cleaningPattern },
  { named: /\bpharmac|\bdrug\s*stores?\b|\bassisted\s+living\b|\bresidential\s+care\b|\bboard\s+and\s+care\b|\bmemory\s+care\b|\bnursing\s+homes?\b|\bsenior\s+living\b|\bsalons?\b/i,
    words: healthPattern },
  { named: careHomeOrDaycare, words: healthPattern },
  { named: /\b(?:heating|fuel)\s+(?:oil|fuel)|\boil\s+(?:heat|dealer|delivery)|\bfuels?\b|\bpropane\b/i, words: /\bheating\b/gi },
];

function withoutLookalikes(text) {
  // "Health Care & Fitness" is a marketplace category that is mostly gyms and salons.
  let kept = String(text || '').replace(/health\s*care\s*(?:&|and)\s*fitness/gi, ' ');
  for (const { named, words } of lookalikes) if (named.test(kept)) kept = kept.replace(words, ' / ');
  // "Elite Cleaners" under "Cleaning Services" is most likely a dry cleaner; "House Cleaners" is not.
  return /\bcleaners?\b/i.test(kept.replace(cleaningPattern, ' ')) ? kept.replace(cleaningPattern, ' ') : kept;
}

/** True when the text names a target industry, singular or plural. */
export function namesTargetIndustry(text = '') {
  return targetIndustryPattern.test(withoutLookalikes(text));
}

/** True for "Automotive Repair" or "Waste & Recycling": the work is named, but maybe not a target industry. */
export const namesUpkeepOrWaste = (text) => upkeepPattern.test(text) || wastePattern.test(text);

/** True when repair, restoration, waste and the like come with what they are done to. */
function namesWhatIsServiced(text, description) {
  const upkeep = upkeepPattern.test(text) && !vehicles.test(text) && (upkeepOfPattern.test(text) || besideUpkeepPattern.test(text)
    || (/\brestoration\b/i.test(text) && damageRestored.test(description)));
  return upkeep || (wastePattern.test(text) && wasteOfPattern.test(text));
}

/**
 * True when a target industry is named only by a word too broad to say what the business does, or
 * by "home care" beside a word for a school, a clinic, a care home or a daycare.
 */
export function targetIndustryIsUnclear(text = '', description = '') {
  const notHomeCare = careHomeOrDaycare.test(description) || schoolOrClinic.test(text);
  const kept = notHomeCare ? withoutLookalikes(text).replace(healthPattern, ' / ') : withoutLookalikes(text);
  return !settledIndustryPattern.test(kept) && !namesWhatIsServiced(kept, description);
}

/**
 * The profit multiple to judge a deal by: the stated one, or price over profit when that is
 * higher. A listing that states 2x while asking $2M for $350K of profit is a 5.7x deal.
 * `judgedMultiple` is the one to judge where two sources disagree (see mergedLimits).
 * Returns { value, stated } or null.
 */
export function governingMultiple({ profitMultiple, askingPrice, annualProfit, judgedMultiple } = {}) {
  const known = (value) => value !== null && value !== undefined;
  if (known(judgedMultiple)) return { value: judgedMultiple, stated: true };
  const implied = known(askingPrice) && known(annualProfit) && askingPrice > 0 && annualProfit > 0
    ? askingPrice / annualProfit : null;
  if (known(profitMultiple) && (implied === null || profitMultiple >= implied)) return { value: profitMultiple, stated: true };
  return implied === null ? null : { value: implied, stated: false };
}

/** Years in business. Some sources put the founding year in that field; null when unusable. */
export function businessAgeYears(value, thisYear = new Date().getFullYear()) {
  if (value === null || value === undefined || value <= 250) return value ?? null;
  return value >= 1750 && value <= thisYear ? thisYear - value : null;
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
  return specificTradePattern.test(withoutLookalikes(businessIdentityText(deal)));
}

/**
 * True when every mention of `term` in the name or industry is followed, within three words, by a
 * specific trade: "Restaurant Hood Cleaning" and "Dental Office Cleaning" name who they serve.
 */
export function namesCustomerOfTrade(identityText, term) {
  const target = term.toLowerCase().split(/\s+/);
  let found = false;
  for (const words of sentencesOf(normalizeListingText(identityText))) {
    const list = words.map((item) => item.word);
    for (let at = 0; at + target.length <= list.length; at += 1) {
      if (!target.every((part, offset) => list[at + offset].startsWith(part))) continue;
      const rest = list.slice(at + target.length, at + target.length + 4).join(' ');
      // Here "cleaning" alone is enough: "Restaurant Cleaning" names who the cleaner serves.
      if (!specificTradePattern.test(rest) && !/\bcleaning\b/i.test(rest)) return false;
      found = true;
    }
  }
  return found;
}

const relationWords = new Set([
  'client', 'clients', 'customer', 'customers', 'account', 'accounts', 'serve', 'serves', 'served',
  'serving', 'servicing', 'for', 'use', 'uses', 'used', 'using', 'utilizes', 'utilizing', 'via',
  'referral', 'referrals', 'supports', 'supporting',
]);

/**
 * True when the text has the term and every mention follows a word such as "clients", "serves" or
 * "uses", so it names a customer or a tool. "This dental practice" names the business.
 */
export function onlyNamesCustomersOrTools(text, term) {
  const normalized = normalizeListingText(text);
  const target = term.toLowerCase();
  const wholeWord = /^[a-z0-9]{1,4}$/.test(target);
  let found = false;
  for (const words of sentencesOf(normalized)) {
    const last = words.at(-1).end;
    for (let at = normalized.indexOf(target, words[0].start); at !== -1 && at < last; at = normalized.indexOf(target, at + 1)) {
      const end = at + target.length;
      if (wholeWord && (/[a-z0-9]/.test(normalized[at - 1] || '') || /[a-z0-9]/.test(normalized[end] || ''))) continue;
      const index = words.findIndex((item) => item.end > at);
      const before = words.slice(Math.max(0, index - 10), index).map((item) => item.word);
      if (/^(?:this|our)$/.test(before.at(-1) || '')) return false;
      const related = before.some((word, position) => relationWords.has(word)
        || (word === 'with' && /^work/.test(before[position - 1] || '')));
      if (!related) return false;
      found = true;
    }
  }
  return found;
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

const countryPattern = /^(?:USA?|U\.S\.(?:A\.)?|UNITED STATES(?: OF AMERICA)?|\d{5}(?:-\d{4})?)$/;
// Counties and towns in target states that share a name with another state.
const sharedPlaceNames = new Set(['WASHINGTON', 'DELAWARE', 'WYOMING']);

const otherStateCode = (text) => (otherStateCodes.has(text) ? text : otherStateNames[text] || '');

const canadianProvinces = Object.freeze({
  AB: 'ALBERTA', BC: 'BRITISH COLUMBIA', MB: 'MANITOBA', NB: 'NEW BRUNSWICK', NL: 'NEWFOUNDLAND AND LABRADOR',
  NS: 'NOVA SCOTIA', NT: 'NORTHWEST TERRITORIES', NU: 'NUNAVUT', ON: 'ONTARIO', PE: 'PRINCE EDWARD ISLAND',
  QC: 'QUEBEC', SK: 'SASKATCHEWAN', YT: 'YUKON',
});
const provinceNames = new Set([...Object.values(canadianProvinces), 'NEWFOUNDLAND']);
const foreignCountries = new Set([
  'CANADA', 'MEXICO', 'UK', 'UNITED KINGDOM', 'ENGLAND', 'SCOTLAND', 'WALES', 'IRELAND', 'AUSTRALIA',
  'NEW ZEALAND', 'CAN', 'MEX', 'GBR', 'AUS', 'NZL', 'GERMANY', 'FRANCE', 'SPAIN', 'ITALY', 'NETHERLANDS', 'INDIA', 'PHILIPPINES',
  'COSTA RICA', 'DOMINICAN REPUBLIC', 'BAHAMAS', 'JAMAICA', 'BAJA CALIFORNIA', 'BAJA CALIFORNIA SUR',
  'BRAZIL', 'ARGENTINA', 'CHILE', 'COLOMBIA', 'PERU', 'CHINA', 'JAPAN', 'SOUTH AFRICA', 'ISRAEL',
  'UNITED ARAB EMIRATES', 'UAE', 'PORTUGAL', 'GREECE', 'BELIZE', 'PANAMA', 'GUATEMALA', 'HONDURAS',
]);

/**
 * The place outside the United States a deal names, or ''. The country field decides when it
 * names a known foreign country; anything else there ("U.S.", "N/A", or a state code such as
 * "CA") is not read as foreign. A
 * province code counts after a comma ("Toronto, ON"); a province or country name counts as the
 * last part of the location ("Tijuana, Baja California, Mexico"), since Ontario, CA is a city.
 */
export function foreignPlaceIn({ state, location, country } = {}) {
  // Only a country known to be foreign counts: "U.S.", "America", "N/A" or "-" are not.
  const countryText = String(country || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
  if (foreignCountries.has(countryText) || foreignCountries.has(countryText.replace(/\./g, ''))) return countryText;
  const stateText = String(state || '').trim().toUpperCase();
  if (canadianProvinces[stateText] || provinceNames.has(stateText) || foreignCountries.has(stateText)) return stateText;
  const parts = String(location || '').split(/[,|/;()]/)
    .map((part) => part.trim().replace(/\s+\d{5}(?:-\d{4})?$/, '').toUpperCase())
    .filter(Boolean);
  const last = parts.at(-1) || '';
  if (foreignCountries.has(last) || provinceNames.has(last)) return last;
  return parts.slice(1).find((part) => canadianProvinces[part]) || '';
}

/** The target state a state field names exactly, as a code, or ''. */
export function targetStateCode(state) {
  const text = String(state || '').trim().toUpperCase();
  return trustedTargetStates.includes(text) ? text : stateNameCodes[text] || '';
}

/**
 * The US state outside the target list that a deal's state or location names, or ''. The state
 * field decides when it names one state. A code in a location counts only after a comma
 * ("Austin, TX"), because codes such as IN, OR and ME are also ordinary words.
 */
export function otherUsStateIn({ state, location } = {}) {
  const stateText = String(state || '').trim().toUpperCase();
  if (stateText) {
    if (targetStateCode(stateText)) return '';
    const named = stateText.split(/[,/&|;()-]|\bAND\b|\bOR\b/).map((part) => otherStateCode(part.trim())).find(Boolean);
    // A state field that names anywhere else (a province, say) is not overruled by the location.
    return otherStateCode(stateText) || named || '';
  }
  const parts = String(location || '').split(/[,|/;()]/)
    .map((part) => part.trim().replace(/\s+\d{5}(?:-\d{4})?$/, '').replace(/\s+USA?$/i, '').toUpperCase())
    .filter((part) => part && !countryPattern.test(part));
  if (parts.length === 1) return otherStateNames[parts[0]] || '';
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const last = index === parts.length - 1;
    const code = otherStateCode(parts[index]);
    if (code && (last || !sharedPlaceNames.has(parts[index]))) return code;
  }
  return '';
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
  return targetStateCode(state) === 'CA'
    && [city, county, location].some((value) => southernCaliforniaPattern.test(String(value || '')));
}
