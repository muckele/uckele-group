// What a limit cell says besides the number that is stored. The import stores the first number it
// finds, so "$1.5M - $2.5M" reads as $1.5M and "<5" as 5. Those numbers stay as they are (a changed
// record is new source evidence), and the question found here sends the listing to the owner.
// Keep this module free of storage and configuration imports.

import { acquisitionLimits } from './acquisitionCriteria.js';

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
const rangeBetween = /^\s*(?:-|–|—|to|\/)\s*$/i;
const notMoney = /^\s*(?:sq|sf\b|square|acres?\b|customers?\b|clients?\b|accounts?\b|employees?\b|units?\b|miles?\b)/i;
// A bare number below this is a year, a count or a date, and no business is priced that low.
const smallestAmount = 10_000;

// "Under $2M", "from 3x", "$1.9M+": one number, but not the amount itself.
const boundWords = 'under|over|above|below|from|starting at|starts at|at least|at most|up to|more than|less than'
  + '|minimum|min|maximum|max|north of|upwards of';
const bound = new RegExp(`(?:\\b(?:${boundWords})\\b|[<>≤≥])[\\s:.=]*(?:of\\s+)?(?:usd\\s*)?\\$?\\s*\\d`
  + '|\\d\\s*(?:k|mm?|mil|million|thousand|x)?\\s*(?:\\+\\s*(?:$|[,;)/])|(?:and|or)\\s+(?:up|more|less|above|under|over)\\b)', 'i');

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
  return different(tokens
    .filter((token) => !notMoney.test(text.slice(token.end)))
    .filter((token) => token.dollar || token.scale || token.number >= smallestAmount)
    .map((token) => Math.round(token.number * (token.scale || 1))));
}

function moneyQuestion(field, value, stored) {
  if (stored === null) return '';
  const text = String(value ?? '');
  const amounts = moneyAmounts(text);
  if (amounts.length > 1) return `lists ${amounts.length === 2 ? 'two' : 'several'} amounts`;
  const unread = amounts.length === 0
    ? stored >= smallestAmount || (field === 'askingPrice' && stored > 0)
    : amounts[0] !== Math.round(stored);
  return unread || bound.test(text) || (field === 'askingPrice' && stored > 0 && stored < smallestAmount)
    ? 'is not one clear amount' : '';
}

function multipleQuestion(value, stored) {
  if (stored === null) return '';
  const text = String(value ?? '');
  const tokens = [...text.matchAll(/(?<![\d.,$])(\d+(?:\.\d+)?)(?![\d,]|\.\d)\s*(x\b|×)?(?!\s*[%km])/gi)]
    .map((match) => ({ number: Number(match[1]), times: Boolean(match[2]), start: match.index, end: match.index + match[0].length }))
    .filter((token) => token.times || token.number < 100);
  const marked = tokens.filter((token, index) => token.times || (tokens[index + 1]?.times
    && rangeBetween.test(text.slice(token.end, tokens[index + 1].start))));
  const numbers = different((marked.length > 0 ? marked : tokens).map((token) => token.number));
  if (numbers.length > 1) return `lists ${numbers.length === 2 ? 'two' : 'several'} numbers`;
  return numbers[0] !== stored || bound.test(text) ? 'is not one clear number' : '';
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

function yearsQuestion(value, age) {
  const text = String(value ?? '');
  if (age === null || age < acquisitionLimits.minimumYearsEstablished) return '';
  // A founding year settles the age, whatever else the cell says about its owner.
  if (/\b(?:established|founded|est\.?|opened|incorporated)\b/i.test(text)) return '';
  const young = [...text.matchAll(/(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi)]
    .some((match) => Number(match[1]) < acquisitionLimits.minimumYearsEstablished);
  return young || yearsUpperBound(text) ? 'is not one clear number' : '';
}

/**
 * Why the owner must look at a limit cell, per field: { askingPrice: 'Asking price lists two
 * amounts' }. `cells` holds each cell as text, `deal` the numbers read from them, `age` the years.
 */
export function limitCellQuestions(cells, deal, age) {
  const found = {
    annualProfit: moneyQuestion('annualProfit', cells.annualProfit, deal.annualProfit),
    profitMultiple: multipleQuestion(cells.profitMultiple, deal.profitMultiple),
    askingPrice: moneyQuestion('askingPrice', cells.askingPrice, deal.askingPrice),
    annualRevenue: moneyQuestion('annualRevenue', cells.annualRevenue, deal.annualRevenue),
    yearsEstablished: yearsQuestion(cells.yearsEstablished, age),
  };
  return Object.fromEntries(Object.entries(found).filter(([, question]) => question)
    .map(([field, question]) => [field, `${limitCellLabels[field]} ${question}`]));
}
