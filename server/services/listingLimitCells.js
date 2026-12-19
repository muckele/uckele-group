// What a limit cell says besides the number that is stored. The import stores the first number it
// finds, so "$1.5M - $2.5M" reads as $1.5M and "<5" as 5. Those numbers stay as they are (a changed
// record is new source evidence), and the question found here sends the listing to the owner. Where
// the stored number is not an amount the cell states ("2024: $2.1M" is stored as 2024), the stated
// amount, or null when there is no single one, goes to the scorer as `scoringAmounts`.
// Keep this module free of storage and configuration imports.

import { acquisitionLimits, businessAgeYears } from './acquisitionCriteria.js';

export const limitCellLabels = Object.freeze({
  annualProfit: 'Annual profit',
  profitMultiple: 'Profit multiple',
  askingPrice: 'Asking price',
  annualRevenue: 'Annual revenue',
  yearsEstablished: 'Years in business',
});

/** What the years field means when it only says "under 5 years": no number, but below the minimum. */
export const youngerThanMinimumYears = acquisitionLimits.minimumYearsEstablished - 0.01;

const scales = { billion: 1e9, bn: 1e9, b: 1e9, million: 1e6, mil: 1e6, mm: 1e6, m: 1e6, thousand: 1e3, k: 1e3 };
const moneyToken = /(\$\s*)?(?<![\d.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(billion|bn|b|million|mil|mm|m|thousand|k)?(?![a-z\d])(\s*%)?/gi;
const rangeBetween = /^\s*(?:-|–|—|−|to|\/)\s*$/i;
const notMoney = /^\s*(?:sq|sf\b|square|acres?\b|customers?\b|clients?\b|accounts?\b|employees?\b|units?\b|miles?\b)/i;
// A bare number below this is a year, a count or a date, and no business is priced that low.
const smallestAmount = 10_000;

// The words a limit cell may hold beside its one number. With any other word ("50% stake", "loss",
// "projected", "minimum bid") the number may mean something else, and the owner decides.
const words = (...list) => new RegExp(`(?<![a-z\\d])(?:${list.flat().join('|')})(?![a-z\\d])`, 'gi');
const monthName = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may'
  + '|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?';
const dates = ['\\d{1,2}/(?:\\d{1,2}/)?(?:\\d{4}|\\d{2})', '(?:19|20)\\d{2}', monthName];
const ordinary = [dates, 'usd?', 'dollars?', 'approx(?:\\.|imately)?', 'about', 'around', 'roughly', 'annual(?:ly)?', 'yearly',
  '(?:per|an?) (?:year|yr|annum)', 'years?', 'yrs?', 'ttm', 't-?12m?', 'ltm', '(?:trailing|last|past) (?:twelve|12) months',
  'fiscal', "fy ?'?(?:\\d{4}|\\d{2})?", '\\d+ locations?', 'as of', 'in', 'for', 'of', 'the', 'is', 'and'].flat();
const earned = ['sde', "sellers?'?s? discretionary earnings", 'ebitda', 'cash ?flow', 'adj(?:\\.|usted)?', 'earnings', 'profit'];
const reported = ['average', 'avg\\.?', 'verified', 'normalized', 'recast', 'p\\.a\\.?', '(?:per )?(?:20\\d{2} )?tax returns?'];
const including = '(?:with|w/|incl(?:\\.|uding|udes)?)';
const ordinaryWords = {
  annualProfit: words(earned, 'net', 'income', "(?:\\+ ?|plus )?owner(?:'?s'?)? (?:perks|benefits?)", '\\d+(?:\\.\\d+)?% margin',
    `${including} ?add-?backs`, 'pre-?tax', 'before tax(?:es)?', reported, ordinary),
  annualRevenue: words('revenues?', 'sales', 'gross', 'net', 'total', 'turnover', reported, ordinary),
  askingPrice: words('asking', 'ask', 'price', 'list(?:ed|ing)?', 'sales?', 'purchase', 'negotiable', 'neg\\.?', 'firm', 'obo', 'or best offer', 'reduced',
    'sba(?: (?:eligible|pre-?qualified|pre-?approved|approved|financing))?(?: available)?',
    `(?:\\+ ?|plus |${including} ?)?(?:inventory|inv\\.?)(?: (?:not )?included| at cost)?`, `${including} ?ff&e`, 'ff&e included',
    `(?:${including} ?)?seller (?:financing|note)(?: available)?(?: for \\d+%)?`, '\\d+% down', `\\d+(?:\\.\\d+)?x (?:${earned.join('|')})`, ordinary),
  profitMultiple: words(earned, 'times', 'multiple', ordinary),
  yearsEstablished: words('in (?:business|operation)', 'established', 'est\\.?', 'founded', 'formed', 'since', 'operating since', 'started', 'opened',
    'incorporated', 'circa', 'c\\.', 'plus', 'over', 'more than', 'old', 'present', 'family[- ]owned(?: (?:and|&) operated)?', 'same owner(?:ship)?', ordinary),
};
const hasOtherWords = (field, rest) => /[^\s.,;:()[\]/|&'"~–—-]/.test(rest.replace(/\s+/g, ' ').replace(ordinaryWords[field], ' '));

const different = (numbers) => [...new Set(numbers)];

function moneyAmounts(text) {
  const tokens = [...text.matchAll(moneyToken)].filter((match) => !match[4]).map((match) => ({
    dollar: Boolean(match[1]), number: Number(match[2].replace(/,/g, '')), scale: scales[(match[3] || '').toLowerCase()] || 0,
    start: match.index, end: match.index + match[0].length,
  }));
  tokens.forEach((token, index) => {
    // "$1.5-2.5M" and "$1.5M - 2.5" give the unit once; "$1.5M - 3 locations" is not a range.
    const next = tokens[index + 1];
    if (!next || !rangeBetween.test(text.slice(token.end, next.start))) return;
    if (!token.scale && next.scale && token.number < 1000) token.scale = next.scale;
    else if (token.scale && !next.scale && next.number < 1000 && /^\s*(?:[,;()/]|$)/.test(text.slice(next.end))) next.scale = token.scale;
  });
  return tokens
    .filter((token) => !notMoney.test(text.slice(token.end)))
    .filter((token) => token.dollar || token.scale || token.number >= smallestAmount)
    .map((token) => ({ ...token, amount: Math.round(token.number * (token.scale || 1)) }));
}

/** The text without its numbers, each `{ start, end }`. */
const without = (text, tokens) => tokens.reduceRight((rest, { start, end }) => `${rest.slice(0, start)} ${rest.slice(end)}`, text);

/** A year to come, or one more than three years back: "$520,000 (2016)", "$520,000 FY27". */
function notRecent(text) {
  const thisYear = new Date().getFullYear();
  return [...text.matchAll(/(?<!\d)((?:19|20)\d{2})(?!\d)|\bfy ?'?(\d{2})(?!\d)|\b\d{1,2}\/\d{1,2}\/(\d{2})(?!\d)/gi)]
    .map(([, year, fiscal, date]) => Number(year ?? `20${fiscal ?? date}`))
    .some((year) => year > thisYear || year < thisYear - 3);
}

function moneyQuestion(field, text, stored, tokens) {
  const amounts = different(tokens.map((token) => token.amount));
  if (amounts.length > 1) return `lists ${amounts.length === 2 ? 'two' : 'several'} amounts`;
  if (amounts.length === 0) return isPlainNumber(text, stored) && !tooSmallPrice(field, stored) ? '' : 'is not one clear amount';
  // "($520,000)", "$520,000-" and "FY 2024 -$520,000" are how a loss is written.
  const negative = tokens.every(({ start, end }) => /\(\s*$/.test(text.slice(0, start)) && /^\s*\)/.test(text.slice(end))) || /[-–−]\s*$/.test(text)
    || tokens.some(({ start }) => /\s[-–−]$/.test(text.slice(0, start)));
  // The screen shows the stored number, so a cell stored as something else ("FY 2024 - $520,000" as 2024) is never clear.
  return amounts[0] !== Math.round(stored) || negative || notRecent(without(text, tokens)) || hasOtherWords(field, without(text, tokens)) ? 'is not one clear amount' : '';
}

const isPlainNumber = (text, stored) => Number(text.replace(/[$,\s]/g, '')) === stored;
const tooSmallPrice = (field, stored) => field === 'askingPrice' && stored > 0 && stored < smallestAmount;
// "$43K/month" is an amount, but not the annual one the limit is about.
const partOfYear = /(?:\bper|\ba|\beach|\/)\s*(?:month|mo|week|wk|quarter|qtr|day)\b|\b(?:monthly|weekly|quarterly|daily)\b/i;
const limitOf = {
  annualProfit: [acquisitionLimits.minimumAnnualProfit, acquisitionLimits.maximumAnnualProfit],
  annualRevenue: [acquisitionLimits.minimumAnnualRevenue, acquisitionLimits.maximumAnnualRevenue],
  askingPrice: [0, acquisitionLimits.maximumAskingPrice],
};

/** The amount to judge a money cell on, null when it states no single one, undefined for the stored number. */
function statedAmount(field, text, stored, tokens) {
  if (field !== 'askingPrice' && partOfYear.test(text)) return null;
  const sign = /^[\s($]*[-–−]\s*\$?\s*\d/.test(text) ? -1 : 1;
  const amounts = different(tokens.map((token) => sign * token.amount));
  if (!amounts.includes(Math.round(stored)) && !isPlainNumber(text, stored)) return amounts.length === 1 ? amounts[0] : null;
  if (tooSmallPrice(field, stored)) return null;
  // "$2.4M reduced to $1.9M": the number read is outside the limit and a comparable one is not.
  const [min, max] = limitOf[field];
  const inside = (amount) => amount >= min && amount <= max;
  return !inside(stored) && amounts.some((amount) => inside(amount) && amount >= stored / 2) ? null : undefined;
}

/** The deal with the numbers its limits are judged on in place of the stored ones. */
export const asJudged = (deal = {}) => ({ ...deal, yearsEstablished: deal.scoringYearsEstablished ?? deal.yearsEstablished,
  ...deal.scoringAmounts });

function multipleQuestion(text, stored) {
  if (stored === null) return '';
  const tokens = [...text.matchAll(/(?<![\d.,$])(\d+(?:\.\d+)?)(?![\d,]|\.\d)\s*(x\b|×)?(?!\s*[%km])/gi)]
    .map((match) => ({ number: Number(match[1]), times: Boolean(match[2]), start: match.index, end: match.index + match[0].length }))
    .filter((token) => token.times || token.number < 100);
  const marked = tokens.filter((token, index) => token.times || (tokens[index + 1]?.times
    && rangeBetween.test(text.slice(token.end, tokens[index + 1].start))));
  const numbers = different((marked.length > 0 ? marked : tokens).map((token) => token.number));
  if (numbers.length > 1) return `lists ${numbers.length === 2 ? 'two' : 'several'} numbers`;
  return numbers[0] !== stored || hasOtherWords('profitMultiple', without(text, marked.length > 0 ? marked : tokens)) ? 'is not one clear number' : '';
}

const underYears = new RegExp('(<(?!=)|\\b(?:under|less than|fewer than|below|younger than)\\b|\\b(?:almost|nearly|not yet|not quite)\\b)'
  + '|(<=|≤|\\b(?:up to|at most|no more than|not more than|max(?:imum)?)\\b)', 'i');
const yearsBound = new RegExp(`(?:${underYears.source})\\s*(?:of\\s+)?(\\d+(?:\\.\\d+)?)\\s*(months?|mos?\\b)?`
  + '|(\\d+(?:\\.\\d+)?)\\s*(months?|mos?\\b|years?|yrs?)?\\s*(?:or|and)\\s+(?:less|fewer|under|younger|below)\\b', 'i');

/**
 * "Under 5 years", "<5", "4 years or less": { rest, young } where `young` says it is surely below
 * the minimum age and `rest` is the text without it. Null when the text gives no upper bound.
 */
export function yearsUpperBound(text) {
  const match = yearsBound.exec(text);
  if (!match) return null;
  const [found, strictWord, , first, firstUnit, second, secondUnit] = match;
  const years = Number(first ?? second) / (/^mo/i.test(firstUnit || secondUnit || '') ? 12 : 1);
  const minimum = acquisitionLimits.minimumYearsEstablished;
  const young = strictWord ? years <= minimum : years < minimum;
  // "Almost 30 years" is an age; "under 30 years" is not.
  if (!young && /^(?:almost|nearly|not)/i.test(strictWord || '')) return null;
  return { young, rest: text.replace(found, ' ') };
}

// How long the present owner has had it says nothing about the age of the business.
const ownersTime = /(?:\d+\+? ?(?:(?:years?|yrs?) ?)?\(?)?(?:(?:acquired|purchased|bought|under|with|by|the) )*(?:(?:current|present) owner(?:s|ship)?(?: (?:since|for))?|owner (?:since|for))(?: \d{4}| \d+ ?(?:years?|yrs?))?/gi;

// "4", "Est. 2023" and "18 months" say the business is young. "Over 2 decades" and "3 generations"
// only start with a small number, and "Apr-04" is a date.
function plainlyYoung(text, age) {
  const kept = yearsUpperBound(text)?.rest ?? text;
  const numbers = [...kept.matchAll(/(\d+(?:\.\d+)?)( ?(?:months?|mos?)\b)?/gi)];
  const rest = without(kept, numbers.map((match) => ({ start: match.index, end: match.index + match[0].length })));
  const young = ([, number, months]) => (businessAgeYears(Number(number)) ?? Infinity) / (months ? 12 : 1) < acquisitionLimits.minimumYearsEstablished;
  return age >= 0 && (numbers.length > 0 || age === youngerThanMinimumYears) && numbers.every(young)
    && !hasOtherWords('yearsEstablished', rest) && !/\b(?:plus|over|more than)\b/i.test(rest)
    && (/\d{4}/.test(text) || !words(monthName).test(rest));
}

function yearsQuestion(cell, age) {
  const minimum = acquisitionLimits.minimumYearsEstablished;
  if (age === null) return '';
  const text = cell.replace(/\s+/g, ' ').replace(ownersTime, ' ')
    // Only the year of a date, and only the number of "3 locations", "1960's" or "25+".
    .replace(/\b\d{1,2}\/(?:\d{1,2}\/)?(?=\d{4}\b)|\b\d+ locations?\b|(?<=\b[a-z]{3,9}\.? )\d{1,2},(?= \d{4}\b)/gi, ' ')
    .replace(/\b(\d{4})(?:-\d{2}-\d{2}\b|'?s\b)/g, '$1')
    // "21 years 3 months" is 21 years, and "Nearly 30" or ">20" is an age when clearly above the minimum.
    .replace(/(?<=\d ?(?:years?|yrs?)),? (?:and )?(?:\d|1[01]) ?(?:months?|mos?)\b/gi, ' ')
    .replace(/(?:\b(?:nearly|almost) |> ?)(?=(\d+))/gi, (bound, number) => (Number(number) > minimum + 1 ? ' ' : bound));
  if (age < minimum) return plainlyYoung(text, age) ? '' : 'is not one clear number';
  const numbers = [...text.matchAll(/(\d+(?:\.\d+)?)(?: ?(?:years?|yrs?))?(?: ?\+)?/gi)];
  const young = numbers.some(([, number]) => businessAgeYears(Number(number)) < minimum);
  const rest = without(text, numbers.map((match) => ({ start: match.index, end: match.index + match[0].length })));
  return young || /-\s*$/.test(text) || hasOtherWords('yearsEstablished', rest) ? 'is not one clear number' : '';
}

/** "No", also with the reason behind it: "No (3 yrs)", "Not yet". "N/A" and "No info" are not answers. */
export const isNoAnswer = (value) => /^\s*(?:(?:no|false|n|0)\s*(?:$|[(,;.:–—-]|\d)|not yet\b)/i.test(String(value ?? ''));

/** "Yes", and also "Yes - resale", "Y (resale)" and "1". "1 location" is not a yes. */
export const isYes = (value) => /^\s*(?:(?:yes|true|y)\b|1\s*$)/i.test(String(value ?? ''));

/** A "5+ years in business?" answer that means no: also "<5", "2 years" and "Opened 2024". A bare "1" is a yes. */
export function saysUnderFiveYears(value) {
  const text = String(value ?? '').trim();
  return isNoAnswer(text) || (Number(text) !== 1 && plainlyYoung(text, yearsUpperBound(text)?.young ? youngerThanMinimumYears : 0));
}

/** One that means yes: also "Yes - 21 years", "Yes (2004)" and "5+". "Yes - 3 years", "Yes/No" and "5+ employees" are neither. */
export function saysFiveYears(value) {
  const answer = /^(?:(?:yes|true|y|5 ?\+)(?![a-z0-9])|1$)(.*)$/is.exec(String(value ?? '').trim());
  return Boolean(answer) && yearsQuestion(answer[1].replace(/^!$/, ''), acquisitionLimits.minimumYearsEstablished) === '';
}

/**
 * `limitQuestions`: why the owner must look at a limit cell, per field ({ askingPrice: 'Asking price
 * lists two amounts' }). `scoringAmounts`: what to judge instead of a stored number the cell does not
 * state. `cells` holds each cell as text, `deal` the numbers read from them, `age` the years.
 */
export function readLimitCells(cells, deal, age) {
  // A whole paragraph in a limit cell is cut short, and the "…" is a question by itself.
  const cell = (field) => String(cells[field] ?? '').trim().replace(/^([^]{300})[^]+$/, '$1…');
  const found = { profitMultiple: multipleQuestion(cell('profitMultiple'), deal.profitMultiple),
    yearsEstablished: yearsQuestion(cell('yearsEstablished'), age) };
  const scoringAmounts = {};
  for (const field of Object.keys(limitOf)) {
    const stored = deal[field];
    if (stored === null) continue;
    const text = cell(field);
    const tokens = moneyAmounts(text);
    found[field] = moneyQuestion(field, text, stored, tokens);
    const amount = statedAmount(field, text, stored, tokens);
    if (amount !== undefined) scoringAmounts[field] = amount;
  }
  if (found.yearsEstablished && age < acquisitionLimits.minimumYearsEstablished) scoringAmounts.yearsEstablished = null;
  return { scoringAmounts, limitQuestions: Object.fromEntries(Object.keys(limitCellLabels).filter((field) => found[field])
    .map((field) => [field, `${limitCellLabels[field]} ${found[field]}`])) };
}
