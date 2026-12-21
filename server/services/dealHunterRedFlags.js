// Problems the owner will not accept in a business (2026-12-16): a lawsuit, a turnaround or
// distressed sale, and falling revenue or profit, in whatever words the broker uses.
//
// Two answers, because text can only be read so far:
// - `blocking`: the listing plainly says it. The scorer keeps the deal out of high fit.
// - `unclear`: the words are there but may mean something else. The deal is capped just below
//   automatic outreach, so the owner decides on it.
// When adding a word, prefer `unclear` if it has an innocent meaning in listings: a clean deal held
// for the owner costs a minute, a hidden good deal or a missed problem costs more.

import {
  answerLeftOpen, denialOf, deniesListBelow, isNegator, namesOnlyProblems, normalizeListingText, sentencesOf,
} from './listingSentences.js';

const set = (words) => new Set(words.split(/\s+/).filter(Boolean));

const moneyWords = set(`revenue revenues sales profit profits profitability earnings sde ebitda income
  billings margin margins cashflow topline bottomline receipts`);
// The business itself: "volume has declined" probably means revenue, "the company declined" may not.
const businessWords = set('business company volume volumes demand performance orders bookings growth results trend trends');
// Things that may fall without it being bad news.
const otherWords = set(`cost costs cogs expense expenses overhead debt debts payroll rent tax taxes price prices
  pricing payment payments churn turnover concentration seasonality inventory receivable receivables payables
  dso health involvement
  hours rate rates complaints emissions energy consumption usage competition crime downtime risk risks
  liability attrition errors unemployment interest owner owners seller sellers buyer buyers partner
  accidents injuries waste temperature temperatures pressure team teams manager managers staff rep reps person
  people force office department cycle cycles trees leads calls`);

const fallingWords = set(`decline declines declined declining decrease decreases decreased decreasing dropped
  dropping fell fallen falling shrank shrunk shrink shrinks shrinking slipped slipping slump slumped slumping
  dip dips dipped dipping downturn downward plummeted tumbled plunged eroded eroding deteriorated
  deteriorating worsened worsening halved softened softening`);
const fallingNouns = set('decline declines decrease decreases drop drops dip dips downturn slump erosion reduction loss');
const maybeFallingWords = set(`slowed slowing slowdown slower lower less reduced weaker weakened weak lost losing
  struggling struggled stagnant soft softer softness slid slide sliding tapered tapering peaked suffered
  suffering hurt hurting`);
// Between a subject and the noun that falls: "revenue saw a 12% decline".
const nounLead = set(`has have had saw seen experienced shown showed suffered posted recorded a an slight small
  modest significant sharp steep notable noticeable marked`);
// Between "not", "never" or "no" and the word it denies: "revenue has not really declined".
const fallGaps = set(`has have had is are was were been be being did does do it they really significantly
  materially meaningfully substantially much ever yet seen experienced shown saw any a an single`);
// Whose revenue it is: "competitors saw their sales fall" is not about this business.
const rivalWords = set('competitor competitors competition peers rivals industry');
// A seasonal dip is normal: "only a small dip each January".
const seasonWords = set(`seasonal seasonally winter winters summer summers holiday holidays january february
  march december season seasons`);
const betweenWords = set(`has have had been is are was were be being it they which that also then both all did does do
  still now only just recently steadily slowly slightly gradually sharply significantly modestly consistently
  somewhat in over the last past year years by this since each every quarter month months trended trending
  going gone went began begun started continued continues to not never no`);
const clauseWords = set(`and but while as despite though although whereas when because since after before until
  however yet so`);
const beWords = set('is are was were been trending trended went gone going being slightly significantly currently');

const serviceWords = set(`support consulting consultant consultants services service funding attorney attorneys
  lawyer lawyers law firm firms practice department team cleanout cleanouts cleaning cleanup work maintenance
  property properties home homes house houses preservation rehab clients client court`);
const clientWords = set(`client clients customer customers helps help handles handle resolves resolve assists assist
  attorney attorneys lawyer lawyers insurers adjusters`);

const cut = (words, from, to) => words.slice(from, to + 1).map((item) => item.word).join(' ').slice(0, 80);

/** What a word is as the thing that falls: 'money', 'business', 'other' or ''. */
function subjectKind(words, index) {
  const { word, breakAfter } = words[index];
  const next = breakAfter ? '' : words[index + 1]?.word || '';
  if (moneyWords.has(word)) {
    // "sales tax", "sales team", "revenue concentration", "cost of sales".
    if (otherWords.has(next)) return 'other';
    if (words[index - 1]?.word === 'of' && /^costs?$/.test(words[index - 2]?.word || '')) return 'other';
    return 'money';
  }
  if (otherWords.has(word)) return 'other';
  return businessWords.has(word) ? 'business' : '';
}

/** 'falling', 'maybe' or '' for the word at `index`. */
function fallingKind(words, index) {
  const { word, breakAfter } = words[index];
  const previous = index > 0 && !words[index - 1].breakAfter ? words[index - 1].word : '';
  const next = breakAfter ? '' : words[index + 1]?.word || '';
  // Water softening, soft washing and sliding doors are services.
  if (/^soft/.test(word) && (previous === 'water'
    || /^(?:water|wash|washing|washes|skills|close|launch|goods|drinks|serve|tissue|systems?|salt|equipment|units?)$/.test(next))) return '';
  if (/^slid/.test(word) && /^(?:doors?|scales?|gates?|glass|windows?|panels?)$/.test(next)) return '';
  // "Revenue erosion" is a fall; "erosion control" is a service.
  if (word === 'erosion') {
    return moneyWords.has(previous) || ((next === 'of' || next === 'in') && moneyWords.has(words[index + 2]?.word || ''))
      ? 'falling' : '';
  }
  // "Steady in a downturn" is a strength.
  if (/^downturns?$/.test(word) && [previous, words[index - 2]?.word, words[index - 3]?.word].some((item) => (
    /^(?:in|during|through|despite|weathered|survived|withstood|withstand|any|economic|recession|recessions|every|resistant|proof)$/.test(item || '')))) return '';
  // "Demand holds up in a weak economy" is a strength.
  if (/^(?:weak|weaker|soft|softer|slow|slower|slowing|slowdown)$/.test(word) && /^(?:economy|economies|markets?|housing|times)$/.test(next)) return '';
  if (fallingWords.has(word)) return 'falling';
  const percentNext = /^\d+(?:\.\d+)?%$/.test(next)
    || (/^\d+(?:\.\d+)?$/.test(next) && words[index + 2]?.word === 'percent');
  if (/^peaks?$/.test(word)) {
    return /^(?:its|their|from|below|off|since)$/.test(previous)
      && !/^(?:season|seasons|seasonal|hours|times|demand|months|periods|summer|winter|performance|of)$/.test(next) ? 'maybe' : '';
  }
  if (word === 'down') {
    // "10% down" and "down payment" are financing terms.
    if (/%$/.test(previous) || previous === 'percent' || next === 'payment') return '';
    return beWords.has(previous) || percentNext || moneyWords.has(previous)
      || /^(?:from|compared|versus|vs|since|yoy|year-over-year|slightly)$/.test(next) ? 'falling' : '';
  }
  // "Sales were off 20%", "business is off from prior years", "revenue off roughly $300,000".
  if (word === 'off') {
    if (!beWords.has(previous) && !moneyWords.has(previous)) return '';
    return percentNext || amountOf(next) !== null
      || /^(?:from|compared|versus|vs|roughly|about|approximately|nearly|almost|over|by|slightly|significantly|sharply|considerably|substantially)$/.test(next)
      ? 'falling' : '';
  }
  // "Fall" is also a season and "drop" a verb with other uses.
  if (/^(?:drops?|falls?)$/.test(word)) {
    // "A drop in revenue", "sales fall in 2024"; not "when limbs drop in a storm".
    if (next === 'in' && (moneyWords.has(previous) || businessWords.has(previous)
      || /^(?:a|sharp|steep|significant|big|large|slight|small|modest|notable|\d+(?:\.\d+)?%)$/.test(previous))) return 'falling';
    return moneyWords.has(previous) || previous === 'to' ? 'maybe' : '';
  }
  if (word === 'reduction' || word === 'loss') return next === 'in' || next === 'of' ? 'falling' : '';
  if (word === 'cut') return next === 'in' && words[index + 2]?.word === 'half' ? 'falling' : '';
  // "Contracted revenue" is revenue under contract; "sales contracted in 2024" is a fall.
  if (word === 'contracted') return moneyWords.has(previous) && /^(?:in|by|last|during)$/.test(next) ? 'maybe' : '';
  if ((word === 'lower' || word === 'less' || word === 'weaker') && next === 'than') return comparedTo(words, index + 2);
  return maybeFallingWords.has(word) ? 'maybe' : '';
}

/**
 * What "lower than" compares with: a past year is a fall ("lower than last year"), a number or a
 * norm is not ("less than 8% of revenue", "less than three times earnings", "lower than average").
 */
function comparedTo(words, at) {
  const after = words[at]?.word || '';
  const ahead = words.slice(at, at + 6).map((item) => item.word);
  const pastWord = (word = '') => /^(?:19|20)\d{2}$/.test(word)
    || /^(?:ago|last|prior|previous|before|pre-covid|pre-pandemic|peak|levels?)$/.test(word);
  const normWord = (word = '') => /^(?:average|averages|industry|benchmarks?|sector|market|median|norm|normal|typical|typically|usual|usually|comparable|similar|national|local|area|regional|peers?|competitors?|others?|most|many|any)$/.test(word);
  if (/^\d+(?:\.\d+)?%$/.test(after) || after === 'percent' || ahead[1] === 'percent' || normWord(after)) return '';
  // "Lower than only one prior year" ranks it near the top.
  if (/^(?:only|just)$/.test(after) && /^(?:one|two|a|an|\d+)$/.test(ahead[1] || '')) return '';
  // "Lower than the $2.6M posted in 2023"; not "less than $40K, all documented in the 2024 return".
  if (/^\$\d/.test(after)) return ahead.slice(1, 4).some(pastWord) ? 'falling' : '';
  // "A year ago", "three years ago", "half of 2021 levels", "the prior year", "at its peak";
  // not "the 2024 average", "a third of revenue" or "3.1x".
  if (/^(?:\d[\d,.]*[kmx]?|one|two|three|four|five|six|seven|eight|nine|ten|half|a|an|the|at)$/.test(after)) {
    const window = ahead.slice(1, 5);
    if (window.some(normWord)) return '';
    if (/^\$\d/.test(window[0] || '')) return ahead.slice(2, 5).some(pastWord) ? 'falling' : '';
    return window.some(pastWord) ? 'falling' : '';
  }
  if (pastWord(after) || /^(?:it|they|its|their|in|during)$/.test(after)) return 'falling';
  return 'maybe';
}

/** The subject after the word: "declining annual revenue", "a drop in sales". */
function subjectAfter(words, index) {
  if (words[index].breakAfter) return null;
  let at = index + 1;
  if (/^(?:in|of)$/.test(words[at]?.word || '')) at += 1;
  for (const limit = at + 3; at < words.length && at <= limit; at += 1) {
    const kind = subjectKind(words, at);
    if (kind) return { kind, at };
    const { word, breakAfter } = words[at];
    if (breakAfter || clauseWords.has(word) || beWords.has(word)
      || /^(?:to|by|from|for|with|or|has|have|had|in|of|over|than|\d{4})$/.test(word)) return null;
  }
  return null;
}

function subjectBefore(words, index) {
  for (let at = index - 1; at >= 0 && at >= index - 14; at -= 1) {
    const kind = subjectKind(words, at);
    if (kind) return { kind, at };
  }
  return null;
}

/** Where the clause holding `index` starts, looking back no further than `from`. */
function clauseStart(words, from, index) {
  for (let at = index - 1; at > from; at -= 1) {
    if (clauseWords.has(words[at].word) || words[at].breakAfter) return at + 1;
  }
  return from + 1;
}

/** True when "not", "never" or "no" governs the falling word itself: "revenue has not declined". */
function negatedFall(words, from, index) {
  for (let at = index - 1; at >= from; at -= 1) {
    const { word } = words[at];
    if (isNegator(word)) return words[at + 1]?.word !== 'only';
    if (!fallGaps.has(word)) return false;
  }
  return false;
}

/** True when the subject belongs to someone else: "competitors saw their sales fall". */
function rivalSubject(words, at) {
  const near = (count) => (words.slice(Math.max(0, at - count), at).some((item) => item.breakAfter) ? '' : words[at - count]?.word || '');
  // "Industry revenue fell", "competitors' total revenue", "competitors saw their sales fall";
  // not "like many competitors, our revenue declined".
  return rivalWords.has(near(1)) || rivalWords.has(near(2))
    || (near(1) === 'their' && [near(2), near(3), near(4)].some((item) => rivalWords.has(item)));
}

// "Has not declined as much as the industry" says it declined.
function comparativeAfter(words, index) {
  return words[index + 1]?.word === 'as'
    && /^(?:much|sharply|fast|quickly|badly|steeply|far|significantly|severely|dramatically|hard)$/.test(words[index + 2]?.word || '');
}

/**
 * Read once per sentence: `normal` when it says the dip is the usual season ("as it does every
 * year", "which is normal for HVAC"; not "every crew lost hours" or "as they usually do not"),
 * `lasting` when it says the dip stayed ("have not recovered", "still down").
 */
// A named time of year: a month, a season, a holiday, Q1-Q4 or "the first quarter". Not "last
// quarter" or "the past few months", which say when, not that it recurs.
const timeOfYear = /^(?:jan|january|feb|february|apr|april|june?|july?|aug|august|sept?|september|oct|october|nov|november|dec|spring|fall|autumn|q[1-4]|year-end|christmas|thanksgiving|off-season|offseason|off-peak|peak-season|slow-season)\.?$/;
const namesTimeOfYear = (words) => words.some((item, at) => seasonWords.has(item.word) || timeOfYear.test(item.word)
  || (/^quarters?$/.test(item.word) && /^(?:first|second|third|fourth)$/.test(words[at - 1]?.word || ''))
  || (item.word === 'may' && /^(?:in|during|each|every|through|until|since|early|late|mid)$/.test(words[at - 1]?.word || '')));

const growthWord = /^(?:grow|grows|grew|grown|growing|increase|increases|increased|increasing|risen|rose|climbed)$/;

function seasonOf(words) {
  // "Which is normal" excuses a dip only when the sentence names a time of year: "dipped in
  // January, which is normal", not "dipped 12% in 2024, which is normal for a business between owners".
  const timed = namesTimeOfYear(words);
  const normal = words.some((item, at) => {
    const next = words[at + 1]?.word || '';
    const ends = item.breakAfter || at + 1 >= words.length;
    if (words.slice(at + 1, at + 3).some((entry) => isNegator(entry.word))) return false;
    if (/^(?:seasonal|seasonally|annually|predictable|predictably)$/.test(item.word)) return true;
    // "As is typical for HVAC", "which is normal", "as usual"; not "our usual rebate program" or
    // "below normal".
    // Not "double what is normal" or "far more than is typical": those compare with the norm.
    if (/^(?:typical|usual|normal)$/.test(item.word)) {
      return timed && (ends || next === 'for') && /^(?:as|is|was|which|that)$/.test(words[at - 1]?.word || '')
        && !words.slice(Math.max(0, at - 4), at).some((entry) => /^(?:what|than|double|twice|triple|more|less|deeper|steeper|sharper|bigger|larger|worse|below|above|beyond|outside|exceeds?|exceeded)$/.test(entry.word));
    }
    // "As it typically does"; not "normally 15% of sales".
    if (/^(?:typically|usually|normally|always)$/.test(item.word)) {
      return ends || /^(?:does|do|did|happens|happen|is|are|was|were|dips|dip|slows|slow)$/.test(next);
    }
    // "Every year since" and "grew every year" count years, not seasons.
    return /^(?:each|every)$/.test(item.word) && (/^(?:years?|seasons?|months?)$/.test(next) || seasonWords.has(next))
      && words[at + 2]?.word !== 'since' && !growthWord.test(words[at - 1]?.word || '');
  });
  const lasting = words.some((item, at) => (/^(?:recovered|recover|rebounded|rebound)$/.test(item.word)
      && words.slice(Math.max(0, at - 3), at).some((back) => isNegator(back.word) || back.word === 'yet'))
    || (item.word === 'still' && /^(?:down|lower|below|declining|soft|weak|off)$/.test(words[at + 1]?.word || '')));
  return { normal, lasting };
}

/**
 * True when the sentence says the same thing grew after the fall and kept growing: "dipped in 2020,
 * then grew every year since". Not "declined in 2020 and debt has grown since", nor a later fall.
 */
function grewSince(words, index) {
  // Stops at the first word that names something else, so a long text is not read again per fall.
  let at = index + 1;
  while (at < words.length && !growthWord.test(words[at].word)) {
    const { word } = words[at];
    if (isNegator(word) || !(betweenWords.has(word) || clauseWords.has(word) || /^[\d$%.,-]+[km]?$/.test(word))) return false;
    at += 1;
  }
  if (at >= words.length) return false;
  // "Increased costs since" is something else growing.
  const next = words[at].breakAfter ? '' : words[at + 1]?.word || '';
  if (next && next !== 'since' && !betweenWords.has(next) && !/^\d/.test(next)) return false;
  const since = [-3, -2, -1, 1, 2, 3].some((step) => at + step > index && words[at + step]?.word === 'since'
    && !/^\d/.test(words[at + step + 1]?.word || ''));
  return since && !words.some((_item, position) => position > at && fallingKind(words, position));
}

function fallingMoney(words, report) {
  const season = seasonOf(words);
  for (let index = 0; index < words.length; index += 1) {
    const falling = fallingKind(words, index);
    if (!falling) continue;
    const fallWord = words[index].word;
    // "A small dip each January" and "sales dip in winter" are the season; "sales dipped 15% last
    // winter and have not recovered" is not.
    const around = words.slice(Math.max(0, index - 3), index + 5);
    if (/^(?:dip|dips|dipped|dipping|slowdown|slows|slower)$/.test(fallWord) && !season.lasting
      && (season.normal || around.some((item) => seasonWords.has(item.word)))) continue;
    const after = subjectAfter(words, index);
    if (after) {
      if (after.kind === 'other' || rivalSubject(words, after.at)) continue;
      const denial = denialOf(words, index, after.at);
      report(words, index, after.at, falling === 'falling' && after.kind === 'money' && !grewSince(words, index),
        denial === 'denied' && comparativeAfter(words, index) ? 'unclear' : denial);
      continue;
    }
    const before = subjectBefore(words, index);
    if (!before || before.kind === 'other' || rivalSubject(words, before.at)) continue;
    // "Revenue grew 9% while the industry declined": the industry is what declined. "Revenue
    // tracked the industry decline" is still about revenue.
    // "But the industry declined" names a rival; "but followed the industry downturn" does not.
    if (rivalSubject(words, index) && !fallingNouns.has(fallWord)
      && (words.slice(Math.max(0, index - 5), index).some((item, at, list) => /^(?:while|whereas|though|although)$/.test(item.word)
          || (item.word === 'as' && list[at - 1]?.word === 'even'))
        || words.slice(Math.max(0, index - 3), index).some((item) => item.word === 'but'))) continue;
    // The subject carries across a comma or "but" ("revenue grew until 2022 but has declined
    // since"), unless something else is named in between.
    const start = clauseStart(words, before.at, index);
    const clause = words.slice(start, index).map((item) => item.word);
    const carried = start === before.at + 1
      || clause.every((word) => betweenWords.has(word) || isNegator(word) || /^[\d$%.,-]+[km]?$/.test(word));
    // "Did decline" is a verb.
    const noun = fallingNouns.has(fallWord) && !/^(?:did|does|do|will|would|could|can|may|might|to)$/.test(words[index - 1]?.word || '');
    const named = noun && /^(?:the|this|that|its|recent)$/.test(clause.at(-1) || '');
    let denial = '';
    if (!named && negatedFall(words, start, index)) denial = comparativeAfter(words, index) ? 'unclear' : 'denied';
    // "No revenue decline": the denial sits before the subject.
    if (!denial && noun && before.at === index - 1) denial = denialOf(words, before.at, index);
    // A falling noun far from its subject may be about something else.
    const direct = !noun || words.slice(before.at + 1, index)
      .every((item) => nounLead.has(item.word) || /^\d+(?:\.\d+)?%$/.test(item.word));
    report(words, before.at, index,
      falling === 'falling' && before.kind === 'money' && carried && direct && !grewSince(words, index), denial);
  }
}

function amountOf(word = '') {
  const match = /^\$?(\d[\d,]*(?:\.\d+)?)(k|m|mm)?$/.exec(word);
  if (!match) return null;
  return Number(match[1].replaceAll(',', '')) * (match[2] === 'k' ? 1e3 : match[2] ? 1e6 : 1);
}

/** A money amount at words[index] ("$2.1M", "$2.1 million", "2,100,000"), or null below $10,000. */
function amountAt(words, index) {
  const value = amountOf(words[index]?.word);
  if (value === null || /^(?:19|20)\d{2}$/.test(words[index].word)) return null;
  const unit = words[index].breakAfter ? '' : words[index + 1]?.word || '';
  const scaled = /^(?:million|mil|mm)$/.test(unit) ? value * 1e6 : /^(?:thousand|k)$/.test(unit) ? value * 1e3 : value;
  return scaled >= 10_000 ? scaled : null;
}

const revenueFamily = set('revenue revenues sales receipts billings topline gross');
/** 'revenue' or 'profit' for a money subject at words[at], or ''. */
function familyAt(words, at) {
  if (subjectKind(words, at) !== 'money') return '';
  return revenueFamily.has(words[at].word) ? 'revenue' : 'profit';
}

// Amounts that are not a full year's actual results.
const notActual = set(`ytd year-to-date through thru projected projection projections forecast forecasted
  expected budget budgeted estimated est proforma pro-forma annualized target goal run-rate partial
  q1 q2 q3 q4 h1 h2 month months quarter quarters asking price priced listed valuation`);

const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const monthOf = (word = '') => monthNames.indexOf(/^([a-z]{3})[a-z]*\.?$/.exec(word)?.[1] ?? '');

/**
 * True when words[at] starts a month range shorter than a year: "Jan-Jun", "Jan - Jun",
 * "January–June". "Jul-Jun" and "Jan-Dec" are a full fiscal or calendar year.
 */
function partialMonths(words, at) {
  const word = words[at].word;
  const [first, last] = word.includes('-') ? word.split('-')
    : words[at].dashAfter ? [word, words[at + 1]?.word] : [];
  const from = monthOf(first);
  const to = monthOf(last);
  return from !== -1 && to !== -1 && ((to - from + 12) % 12) + 1 < 12;
}

/**
 * True when a partial month range labels the amount at words[index] ("2025 (Jan-Jun): $1.3M",
 * "$1.3M (Jan-Jun)"), not a neighbour's: in "$2.1M in 2024, Jan-Jun 2025 $1.0M" the range is 2025's.
 */
function partialRangeOf(words, index) {
  for (let at = Math.max(0, index - 4); at < Math.min(words.length, index + 5); at += 1) {
    if (at === index || !partialMonths(words, at)) continue;
    const [from, to] = at < index ? [at + 1, index] : [index, at];
    let own = true;
    for (let between = from; between < to && own; between += 1) {
      if (between !== index && amountAt(words, between) !== null) own = false;
      if (at > index && (words[between].commaAfter || (between > index && yearIn(words[between].word)))) own = false;
    }
    if (own) return true;
  }
  return false;
}

/** "Gross sales came in at $2.1M in 2023 versus $2.6M the year before." */
function comparedAmounts(words, report) {
  for (let index = 1; index < words.length - 1; index += 1) {
    const { word } = words[index];
    if (!/^(?:versus|vs|compared|compares|against)$/.test(word)) continue;
    if (/^compare/.test(word) && !/^(?:to|with)$/.test(words[index + 1].word)) continue;
    let firstAt = -1;
    for (let at = index - 1; at >= Math.max(0, index - 6) && firstAt === -1; at -= 1) if (amountAt(words, at) !== null) firstAt = at;
    let secondAt = -1;
    for (let at = index + 1; at <= Math.min(words.length - 1, index + 5) && secondAt === -1; at += 1) if (amountAt(words, at) !== null) secondAt = at;
    if (firstAt === -1 || secondAt === -1) continue;
    // With both years stated, the later year decides: "$2.1M (2023) vs. $2.5M (2024)" is growth.
    const [firstYear, secondYear] = [yearOf(words, firstAt), yearOf(words, secondAt)];
    const [earlier, later] = firstYear && secondYear && firstYear < secondYear
      ? [amountAt(words, firstAt), amountAt(words, secondAt)] : [amountAt(words, secondAt), amountAt(words, firstAt)];
    if (later >= earlier * 0.97) continue;
    if (words.some((item) => notActual.has(item.word))) continue;
    const subject = subjectBefore(words, firstAt + 1);
    if (subject?.kind !== 'money') continue;
    const family = familyAt(words, subject.at);
    // "SDE of $500K versus revenue of $2.1M" compares two different things.
    if (words.slice(firstAt + 1, secondAt).some((item, at) => familyAt(words, firstAt + 1 + at) && familyAt(words, firstAt + 1 + at) !== family)) continue;
    report(words, subject.at, secondAt, false, '');
  }
}

const yearIn = (word = '') => Number(/^(?:fy)?((?:19|20)\d{2})$/.exec(word)?.[1] || 0) || null;

/**
 * The year an amount is for, or null: "$2.1M in 2023", "$610K of SDE in 2022", "2023: $2.1M",
 * "2022 - $2.6M", "$2.4M (2022)". A comma ends the search, so in "$2.9M in 2021, $2.5M in 2022"
 * each amount keeps its own year.
 */
function yearOf(words, index) {
  const last = /^(?:million|mil|mm|thousand|k)$/.test(words[index + 1]?.word || '') ? index + 1 : index;
  let at = last;
  for (let step = 0; step < 4 && !words[at]?.commaAfter; step += 1) {
    at += 1;
    const word = words[at]?.word || '';
    if (/^(?:in|for|during)$/.test(word) && yearIn(words[at + 1]?.word)) return yearIn(words[at + 1].word);
    if (!/^(?:of|in|gross|net|annual|total)$/.test(word) && !moneyWords.has(word)) break;
  }
  // "$2.4M (2023)": a year in brackets right after the amount is its own.
  const after = words[last + 1];
  if (after?.inParens && !after.colonAfter && !words[last].commaAfter && yearIn(after.word)) return yearIn(after.word);
  for (let back = index - 1; back >= Math.max(0, index - 3) && !words[back].commaAfter; back -= 1) {
    if (yearIn(words[back].word)) return yearIn(words[back].word);
    if (amountAt(words, back) !== null) break;
  }
  return words[last].commaAfter || after?.colonAfter ? null : yearIn(after?.word);
}

/**
 * 'revenue' or 'profit' when the sentence is only a heading: "Revenue", "Annual Revenue", "SDE:",
 * "Revenue by year", "Revenue Trend", "Sales history:", "Year: Revenue".
 */
function headingFamily(words) {
  if (words.length === 0 || words.length > 4) return '';
  let family = '';
  for (const [at, item] of words.entries()) {
    const own = familyAt(words, at);
    if (own && !family) family = own;
    else if (!/^(?:annual|gross|net|total|yearly|historical|historic|history|by|year|years|trend|trends|summary|over|time)$/.test(item.word)) return '';
  }
  return family;
}

/**
 * Yearly amounts the text states: { family, year, amount, phrase }. `heading` is the family of a
 * heading line just above ("Revenue\n2022: $2.6M\n2023: $2.3M").
 */
function yearlyAmounts(words, heading = '') {
  const points = [];
  for (let index = 0; index < words.length; index += 1) {
    const amount = amountAt(words, index);
    if (amount === null) continue;
    const year = yearOf(words, index);
    if (year === null || partialRangeOf(words, index) || words.slice(Math.max(0, index - 4), index + 5)
      .some((item) => notActual.has(item.word))) continue;
    let family = '';
    for (let at = index - 1; at >= Math.max(0, index - 12) && !family; at -= 1) family = familyAt(words, at);
    for (let at = index + 1; at < Math.min(words.length, index + 4) && !family; at += 1) family = familyAt(words, at);
    if (!family && words.length <= 4) family = heading;
    if (family) points.push({ family, year, amount, phrase: `${words[index].word} in ${year}` });
  }
  return points;
}

/** "Annual sales were $2.9M in 2021, $2.5M in 2022 and $2.1M in 2023": the latest year is lower. */
function fallingSeries(points, found) {
  for (const family of ['revenue', 'profit']) {
    const byYear = new Map();
    let mixed = false;
    for (const point of points.filter((item) => item.family === family)) {
      const known = byYear.get(point.year);
      if (known && Math.abs(known.amount - point.amount) > known.amount * 0.03) mixed = true;
      if (!known) byYear.set(point.year, point);
    }
    if (mixed || byYear.size < 2) continue;
    const [latest, previous] = [...byYear.keys()].sort((a, b) => b - a);
    if (byYear.get(latest).amount < byYear.get(previous).amount * 0.97) {
      found.unclear.add(`${family} ${byYear.get(previous).phrase}, ${byYear.get(latest).phrase}`);
    }
  }
}

/** "Revenue went from $3.1M in 2022 to $2.4M in 2023". */
function fallingAmounts(words, report) {
  for (let index = 0; index < words.length - 3; index += 1) {
    if (words[index].word !== 'from') continue;
    const first = amountOf(words[index + 1].word);
    if (first === null || first < 10_000) continue;
    for (let at = index + 2; at < Math.min(words.length - 1, index + 6); at += 1) {
      if (words[at].word !== 'to') continue;
      const second = amountOf(words[at + 1].word);
      const subject = subjectBefore(words, index);
      if (second !== null && second >= 10_000 && second < first && subject?.kind === 'money') {
        report(words, subject.at, at + 1, true, '');
      }
      break;
    }
  }
}

const turnaroundSpeed = /^(?:fast|faster|fastest|quick|quicker|quickest|rapid|short|tight|overnight|prompt|speedy|same-day|next-day|one-day|day|days|hour|hours|\d+-?(?:hour|hr|day|minute)s?)$/;

function troubleAt(words, index) {
  const word = words[index].word;
  const back = (count) => (index >= count && !words.slice(index - count, index).some((item) => item.breakAfter)
    ? words[index - count].word : '');
  const ahead = (count) => (words.slice(index, index + count).some((item) => item.breakAfter)
    ? '' : words[index + count]?.word || '');
  const previous = back(1);
  const next = ahead(1);
  const near = [back(1), back(2), back(3)];
  const forClients = () => words.slice(0, index).some((item) => clientWords.has(item.word));

  // Legal trouble of the business itself, not a firm that works in litigation.
  // "Helps clients reduce slip-and-fall lawsuits" sells a service; the owner checks whose they are.
  if (word === 'lawsuits') {
    const verb = [index - 1, index - 2, index - 3]
      .find((at) => /^(?:reduce|reduces|reducing|avoid|avoids|avoiding|prevent|prevents|preventing)$/.test(words[at]?.word || ''));
    if (verb !== undefined && words.slice(Math.max(0, verb - 6), verb).some((item) => /^(?:help|helps|helping)$/.test(item.word))
      && !words.slice(verb + 1, index).some((item) => /^(?:the|its|our|their|these|those|this|any|open|pending|active|current|ongoing|existing)$/.test(item.word))) return unclear();
  }
  if (/^lawsuits?$/.test(word) || word === 'sued' || word === 'suing') return { blocking: true };
  if (word === 'litigation') {
    if (serviceWords.has(next)) return null;
    if (/^(?:against|filed)$/.test(next)) return { blocking: true };
    // "Reports used by attorneys in construction litigation" is the firm's work.
    if (forClients()) return null;
    const own = /^(?:with|pending|over|is|was|by|regarding|involving|ongoing)$/.test(next)
      || /^(?:in|to|pending|ongoing|active|current|open|unresolved|facing|under|existing|threatened)$/.test(previous)
      || (/^(?:in|to|facing|under)$/.test(back(2)) && /^(?:pending|ongoing|active|current|open|unresolved|existing|threatened|the|a|any|some)$/.test(previous));
    return { blocking: own };
  }
  if (word === 'legal' && /^(?:actions?|disputes?|matters?|issues?|proceedings?|claims?|battles?|trouble|troubles|problems?)$/.test(next)) {
    const own = near.slice(0, 2).some((item) => /^(?:pending|ongoing|active|current|unresolved|facing|in|under|existing)$/.test(item))
      || /^(?:with|against|over|pending|is|filed)$/.test(ahead(2));
    return { blocking: own && !forClients(), to: index + 1 };
  }

  // "Fast turnaround" is a selling point.
  if (/^turnarounds?$/.test(word)) {
    if (turnaroundSpeed.test(previous) || /^(?:times?|services?|speeds?|schedules?)$/.test(next)) return null;
    const speed = /^(?:of|in|within|under|on|for|from)$/.test(next);
    const own = /^(?:opportunity|situation|candidate|project|play|story|business|company|deal|potential|with)$/.test(next)
      || near.some((item) => /^(?:needs?|requires?|distressed|classic)$/.test(item))
      || /^(?:a|this|as)$/.test(previous);
    return { blocking: own && !speed && word === 'turnaround' };
  }
  if (word === 'distressed') {
    if (/^(?:property|properties|homes?|houses?|leather|wood|furniture|real|concrete|finish|finishes)$/.test(next)) return null;
    const own = previous === 'financially' || [ahead(1), ahead(2), ahead(3)].some((item) => (
      /^(?:business|company|sale|assets?|seller|situation|turnaround|contractor|operation|firm|opportunity|provider|listing)$/.test(item)));
    return { blocking: own };
  }
  if (word === 'distress') return previous === 'financial' ? { blocking: true } : null;
  if (word === 'chapter' && /^(?:7|11|13)$/.test(next)) return { blocking: true, to: index + 1 };
  if (/^bankrupt(?:cy|cies)?$/.test(word)) {
    if (serviceWords.has(next)) return null;
    return { blocking: near.some((item) => /^(?:in|filed|filing|facing|under|through|after|declared|emerging|recent|pending|is|went)$/.test(item)) };
  }
  if (/^(?:receivership|insolvent|insolvency|unprofitable)$/.test(word)) return { blocking: true };
  if (/^foreclosures?$/.test(word)) {
    if (serviceWords.has(next)) return null;
    return { blocking: near.slice(0, 2).some((item) => /^(?:in|into|facing|under|pending|threatened)$/.test(item)) };
  }
  // "Net loss", "operating at a loss", "losing money", "negative cash flow".
  if (/^loss(?:es)?$/.test(word)) {
    return /^(?:net|operating)$/.test(previous) || (previous === 'a' && back(2) === 'at') ? { blocking: true, from: index - 1 } : null;
  }
  if (word === 'money' && /^(?:losing|loses|lost)$/.test(previous)) return { blocking: true, from: index - 1 };
  if (moneyWords.has(word) && previous === 'negative') return { blocking: true, from: index - 1 };
  if (/^(?:underperforming|struggling|liquidation|restructuring|bailout)$/.test(word)) return { blocking: false };
  return possibleTrouble(words, index, { back, ahead, previous, next });
}

const unclear = (from, to) => ({ blocking: false, from, to });

/**
 * Wording that may mean legal, money or sales trouble, or may not: "a civil suit" or "would suit
 * an owner-operator", "taken to court" or "tennis court resurfacing". The owner decides.
 */
// "A wrongful termination claim was settled in 2015": over and done.
function settledAfter(after) {
  const at = after.findIndex((item) => /^(?:settled|resolved|dismissed|withdrawn|closed|dropped)$/.test(item));
  // "Expected to be resolved by closing" and "should be settled soon" are not over yet.
  return at > 0 && !after.slice(Math.max(0, at - 3), at)
    .some((word) => isNegator(word) || /^(?:expected|expect|expects|should|will|would|may|might|could|hope|hopes|hoped|likely|anticipated|anticipate|to|being)$/.test(word));
}

function possibleTrouble(words, index, { back, ahead, previous, next }) {
  const word = words[index].word;
  const following = (count) => words.slice(index + 1, index + 1 + count).map((item) => item.word);

  if (/^suits?$/.test(word)) {
    const legal = /^(?:civil|filed|file|filing|pending|legal|defect|injury|negligence|class|action|wrongful|malpractice|discrimination|harassment|two|three|several|multiple|open|active|ongoing|the|a|construction|personal|death|termination|contract|breach|defamation|liability|fraud)$/.test(previous)
      || /^(?:against|over|filed|brought|pending|alleging|seeking|involving)$/.test(next);
    const verb = /^(?:the|a|an|any|buyers?|owners?|operators?|investors?|someone|anyone|you|your|those|many|most|all|this|that|them|his|her|their|our|every|people|families|everyone|individuals?|entrepreneurs?)$/.test(next);
    return legal && !verb ? unclear() : null;
  }
  if (word === 'court' || word === 'courts' || /^court-/.test(word)) {
    if (/^(?:tennis|basketball|pickleball|volleyball|racquetball|squash|sports?|food|badminton|handball|bocce|paddle|padel)$/.test(previous)
      || /^(?:reporting|reporters?|resurfacing|surfacing|surfaces?|construction|builders?|yards?|lighting|striping|repairs?|installation|equipment|interpreting|interpreters?|transcription|services?)$/.test(next)
      || (/^court-/.test(word) && /^(?:property|cleanouts?|clean-outs?|evictions?|inspections?|appraisals?|services?|work|jobs|projects|sales|auctions?|clients?|customers?)$/.test(next))) return null;
    return /^court-/.test(word) || /^(?:in|to|into|through|before|by|out)$/.test(previous)
      || /^(?:case|cases|date|order|orders|ordered|proceeding|proceedings|hearings?|approval|judge?ments?|ruling|action|battle|fight|appointed|supervised|trustee|costs|fees)$/.test(next)
      ? unclear() : null;
  }
  if (/^judge?ments?$/.test(word)) {
    if (/^(?:good|sound|business|best|your|own|better|professional|clinical|independent|careful|poor|bad|editorial|personal|critical|seasoned|excellent)$/.test(previous)) return null;
    return /^(?:against|lien|liens|creditor|creditors|debtor|entered|was|of|on)$/.test(next)
      || /^(?:outstanding|unpaid|pending|legal|court|civil|money|default|open|unsatisfied|a|an|recorded|existing|prior)$/.test(previous)
      ? unclear() : null;
  }
  if (/^arbitrations?$/.test(word)) return /^(?:services?|firms?|clauses?|provisions?|agreements?)$/.test(next) ? null : unclear();
  if (/^claims?$/.test(word)) {
    if (/^(?:insurance|warranty|warranties|medical|billing|health|property|homeowner|homeowners|storm|water|fire|damage|filing|processing)$/.test(previous)) return null;
    return /^(?:wage|wages|discrimination|harassment|legal|pending|filed|negligence|liability|breach|malpractice|wrongful|employment|labor|open|outstanding|unpaid|overtime|lien|tax|contract)$/.test(previous)
      || /^(?:against|filed|pending|brought|alleging|over)$/.test(next) ? unclear() : null;
  }
  if (/^(?:creditors?|forbearance|reorganization|reorganizing|reorganize|reorganized|delinquent|delinquency|arrears|fixer-upper|troubled)$/.test(word)) return unclear();
  if (word === 'fixer' && /^uppers?$/.test(next)) return unclear(index, index + 1);
  if (/^trustees?$/.test(word)) {
    return /^(?:school|board|boards|church|college|university|village|township)$/.test(previous)
      || /^(?:boards?|board)$/.test(back(2)) || [back(1), back(2), back(3)].includes('for') ? null : unclear();
  }
  if (/^liens?$/.test(word)) {
    return serviceWords.has(next) || /^(?:releases?|waivers?|filing|filings|search|searches|rights)$/.test(next)
      || /^(?:mechanics|mechanic|files|file|filing|preliminary)$/.test(previous) ? null : unclear();
  }
  if (/^default(?:s|ed)?$/.test(word)) {
    if (previous === 'by' || /^(?:settings?|options?|values?)$/.test(next)) return null;
    return word === 'defaulted' || /^(?:on|in)$/.test(next) || /^(?:loan|payment|technical|in|into)$/.test(previous) ? unclear() : null;
  }
  if (word === 'overdue' || (word === 'due' && previous === 'past')) {
    const owed = [back(2), back(3), ahead(1), ahead(2), ahead(3)]
      .some((item) => /^(?:taxes|tax|rent|payments?|loans?|bills|payroll|mortgage|lease|notes?|debts?|is|are|was|were)$/.test(item));
    return owed ? unclear(word === 'due' ? index - 1 : index) : null;
  }
  if (word === 'behind' && /^(?:on|in)$/.test(next)) {
    const owed = following(5).some((item) => /^(?:taxes|tax|payroll|rent|payments?|loans?|bills|vendors|suppliers|mortgage|lease|debts?|obligations)$/.test(item));
    return owed ? unclear() : null;
  }
  // "Running 20% behind last year", "trailing the prior year by double digits".
  if (/^(?:behind|trailing|below|under)$/.test(word) && /^(?:last|prior|previous|the|its|year-ago|pre-covid)$/.test(next)
    && following(4).some((item) => /^(?:year|years|pace|period|quarter|levels?|peak)$/.test(item))) return unclear();
  if (/^(?:debts?|liens?)$/.test(word) && previous === 'tax') return unclear(index - 1);
  if (word === 'taxes' && /^(?:back|unpaid|owed|delinquent|outstanding)$/.test(previous)) return unclear(index - 1);
  if (word === 'unpaid' && /^(?:taxes|bills|invoices|vendors|wages|rent|payroll|loans?|debts?)$/.test(next)) return unclear(index, index + 1);
  // "Can no longer cover its loan payments", "unable to make payroll".
  if (/^(?:cover|afford|pay|make|meet|service|keep)$/.test(word)
    && following(4).some((item) => /^(?:payments?|loans?|debts?|payroll|bills|rent|obligations|expenses|costs|overhead|notes?|mortgage|lease|ends)$/.test(item))) {
    // The "no" of "no longer" is the trouble itself, not a denial of it.
    if (back(1) === 'longer' && back(2) === 'no') return unclear(index - 2);
    if (/^(?:cannot|can't|unable|struggles|struggling|struggled)$/.test(back(1))) return unclear(index - 1);
    if (/^(?:cannot|can't|unable|struggles|struggling|struggled)$/.test(back(2))) return unclear(index - 2);
  }
  if (word === 'sale' && /^(?:fire|fast|quick|urgent|forced|emergency|distress|rushed|short)$/.test(previous)) return unclear(index - 1);
  if (word === 'sell' && (previous === 'must' || /^(?:quickly|fast|asap|immediately|urgently)$/.test(next))) return unclear();
  if (word === 'track' && previous === 'on' && back(2) === 'back') return unclear(index - 2);
  if (word === 'around' && back(1) === 'it' && /^(?:turn|turning|turned)$/.test(back(2))) return unclear(index - 2);
  if (/^(?:revive|reviving|revitalize|revitalizing|resurrect|resuscitate)$/.test(word)) return unclear();
  if (/^rebuild(?:ing)?$/.test(word) && following(3).some((item) => /^(?:business|company|revenue|customer|clients|brand|reputation)$/.test(item))) return unclear();
  // Sales trouble without a number: "2024 was a down year", "the last two years have been tough",
  // "profitability took a hit", "earnings are about half of what they were".
  if (word === 'down' && /^(?:years?|quarters?|trend|cycle)$/.test(next)) return unclear(index, index + 1);
  if (/^(?:tough|challenging|difficult|rough|lean|bad|hard|weak)$/.test(word)) {
    if (/^(?:years?|stretch|period|periods|quarters?|times)$/.test(next)) return unclear(index, index + 1);
    if (/^(?:been|was|were|is|are)$/.test(previous)
      && words.slice(Math.max(0, index - 8), index).some((item) => /^(?:years?|quarters?)$/.test(item.word))) return unclear();
    return null;
  }
  if (word === 'hit' && ((previous === 'a' && /^(?:took|taken|take|takes|taking|suffered)$/.test(back(2)))
    || next === 'hard' || /^(?:been|was|were|got)$/.test(previous))) return unclear();
  if (word === 'half' && next === 'of' && ahead(2) === 'what') return unclear(index, index + 2);
  if (word === 'what' && previous === 'not' && following(4).some((item) => /^(?:once|used|was|were)$/.test(item))) return unclear(index - 1);
  // More words brokers use: "threatened to sue", "named as a defendant", "a class action",
  // "operating in the red", "EBITDA turned negative", "ran at a deficit", "flat to down",
  // "15% under 2023", "restore profitability", "turn things around", "ceased operations".
  if (word === 'sue' && /^(?:threatened|threatening|threatens|plans|planning|intends|intending|may|might|could|will)$/.test(back(2))) return unclear(index - 2);
  if (/^(?:defendant|defendants|litigating|litigated|plaintiff|plaintiffs)$/.test(word)) return unclear();
  if (word === 'action' && previous === 'class') return unclear(index - 1);
  if (/^(?:complaint|complaints|mediation|eeoc|grievance|grievances|disputes?|wrongful|charges?)$/.test(word) && settledAfter(following(8))) return null;
  if (/^(?:complaint|complaints)$/.test(word)
    && ([previous, back(2), back(3)].some((item) => /^(?:served|filed|file|filing|received|legal|formal|civil|pending|open|active|outstanding|unresolved)$/.test(item))
      || /^(?:against|before|with)$/.test(next))) return unclear();
  if (/^(?:mediation|eeoc|grievance|grievances)$/.test(word) && !serviceWords.has(next) && !/^(?:services?|firm|firms|practice|procedures?|process|processes|policy|policies|steps|system|handling)$/.test(next)) return unclear();
  if (/^disputes?$/.test(word) && !/^(?:resolution|services?)$/.test(next)
    && (/^(?:contract|legal|pending|ongoing|open|active|unresolved|wage|lease|partnership|ownership)$/.test(previous)
      || /^(?:with|against|between)$/.test(next))) return unclear();
  if (/^charges?$/.test(word) && next === 'against') return unclear(index, index + 1);
  if (word === 'wrongful' && /^(?:termination|death|discharge|dismissal|eviction|firing)$/.test(next)) return unclear(index, index + 1);
  if (word === 'infusion' && /^(?:capital|cash|equity)$/.test(previous)) return unclear(index - 1);
  if (word === 'doors' && previous === 'the' && /^(?:keep|keeping)$/.test(back(2)) && next === 'open') return unclear(index - 2, index + 1);
  if (word === 'lights' && previous === 'the' && /^(?:keep|keeping)$/.test(back(2)) && next === 'on') return unclear(index - 2, index + 1);
  if (/^recovery$/.test(word) && /^(?:play|opportunity|story|situation|candidate|project|mode)$/.test(next)) return unclear(index, index + 1);
  if (word === 'pace' && /^(?:off|behind|below)$/.test(previous)) return unclear(index - 1);
  if (word === 'pressure' && following(4).some((item) => /^(?:banks?|lenders?|creditors?|landlords?|irs|sba)$/.test(item))) return unclear();
  // "Revenue has not recovered to its 2021 level".
  if (/^(?:recovered|rebounded|recover|rebound|returned)$/.test(word) && [back(1), back(2), back(3)].some(isNegator)
    && words.slice(Math.max(0, index - 6), index).some((item) => moneyWords.has(item.word) || businessWords.has(item.word) || item.word === 'it' || item.word === 'they')) {
    // The "not" is the trouble itself, so the phrase starts there.
    return unclear(index - [1, 2, 3].find((count) => isNegator(back(count))));
  }
  // "Revenue trend: Down".
  if (/^(?:down|negative|declining|decreasing|falling|lower|shrinking)$/.test(word) && words[index - 1]?.colonAfter
    && words.slice(Math.max(0, index - 4), index).some((item) => moneyWords.has(item.word))) return unclear();
  // "Gross margins compressed from 42% to 31%", "revenues have contracted by a quarter".
  // Only as a verb about the money: not "compressed air" or "85% of revenue is contracted".
  if (/^(?:compressed|compressing|narrowed|narrowing|shrunk|shrank|shrinking|contracted|contracting|eroded|eroding|squeezed|thinned|thinning)$/.test(word)
    && (/^(?:have|has|had|been|was|were|is|are|continued|continue|continues)$/.test(previous) || /^(?:margins?|revenues?|sales|profits?|earnings|ebitda|sde)$/.test(previous))
    && (!/^contract/.test(word) || /^(?:by|from|sharply|significantly|slightly|meaningfully|steadily)$/.test(next) || /^(?:have|has|had|been)$/.test(previous))
    && words.slice(Math.max(0, index - 5), index).some((item) => moneyWords.has(item.word) || /^margins?$/.test(item.word))) return unclear();
  // "The active customer count has fallen from 1,400 to 950".
  if (/^(?:fallen|fell|dropped|declined|decreased|shrunk|shrank|dwindled|lost)$/.test(word) && next !== 'to') {
    // The phrase starts at the count, so "no accounts were lost" reads as denied.
    const counted = [1, 2, 3, 4].map((count) => index - count)
      .find((at) => at >= 0 && /^(?:customers?|clients?|accounts?|count|membership|subscribers?|contracts?|agreements?|backlog)$/.test(words[at].word));
    const other = words.slice(Math.max(0, index - 4), index + 2).some((item) => /^(?:complaints?|churn|turnover|cancellations?|callbacks?|costs?|claims?|returns?|errors?|defects?|delinquencies|receivables?|payables?|payable|receivable|times?|response|wait)$/.test(item.word));
    // "Customers lost power during the storms": the customers lost something.
    const object = word === 'lost' && counted === index - 1 && !words[index].breakAfter && /^[a-z]/.test(next)
      && !/^(?:in|during|since|over|last|this|after|when|from|by|as|and|or|due|because|each|every|per|year|years|month|months|to)$/.test(next);
    if (counted !== undefined && !other && !object) return unclear(counted, index);
  }
  if (word === 'breach' && /^of$/.test(next) && /^(?:contract|warranty|duty|lease)$/.test(ahead(2))) return unclear(index, index + 2);
  if (word === 'red' && previous === 'the' && back(2) === 'in'
    && (words[index].breakAfter || index === words.length - 1 || /^(?:for|since|in|during|last|this|again|every|most|several|two|three|each)$/.test(next))) return unclear(index - 2);
  if (word === 'negative' && /^(?:turned|went|was|were|is|are|became|been|gone|running|trending)$/.test(previous)
    && words.slice(Math.max(0, index - 6), index).some((item) => moneyWords.has(item.word))) return unclear();
  if (/^deficits?$/.test(word) && /^(?:a|at|in|operating|running|annual|budget)$/.test(previous) && next !== 'of') return unclear();
  if (word === 'down' && previous === 'to' && back(2) === 'flat') return unclear(index - 2);
  // "15% under 2023", "revenue is below 2023"; not "renew under 2025 pricing".
  if (/^(?:under|below)$/.test(word) && /^(?:19|20)\d{2}$/.test(next)
    && (/^(?:\d+(?:\.\d+)?%|\$\d.*)$/.test(previous)
      || (words.slice(Math.max(0, index - 12), index).some((item) => moneyWords.has(item.word))
        && (words[index + 1].breakAfter || index + 2 >= words.length || /^(?:levels?|by|and|in)$/.test(ahead(2)))))) return unclear(index, index + 1);
  if (/^(?:restore|restoring|regain|regaining|return)$/.test(word) && /^(?:profitability|profits?|growth)$/.test(ahead(next === 'to' ? 2 : 1))) return unclear();
  if (word === 'around' && [back(1), back(2), back(3), back(4)].some((item) => /^(?:turn|turning|turned)$/.test(item))
    && [back(1), back(2), back(3)].some((item) => /^(?:things|it|business|company|operation|operations|sales|revenue)$/.test(item))) return unclear();
  if (/^(?:lender|bank|court|receiver|creditor)-(?:directed|ordered|required|mandated|driven|forced)$/.test(word)) return unclear();
  if (/^(?:ceased|cease|ceasing|suspended|halted)$/.test(word) && /^(?:operations|operating|business)$/.test(next)) return unclear(index, index + 1);
  if (word === 'fewer' && /^(?:jobs|customers|clients|contracts|accounts|orders|calls|projects|deals|units|members|patients|students|leads|installs|installations|sales|visits|routes|stops|homes)$/.test(next)) {
    return unclear(index, index + 1);
  }
  return null;
}

// Words that may follow an answer without changing it: "none known", "none to our knowledge",
// "none that the seller is aware of".
const knowledgeWords = set(`known reported disclosed that which the seller sellers owner owners we i is are am
  was were aware of any to our my his her their knowledge best management company broker know at this time
  currently presently present date`);

/** True when the answer at words[at] is the whole of what is left: "None known." */
function answerOnly(words, at) {
  return answerAt(words, at) !== '' && words.slice(at + 1).every((item) => knowledgeWords.has(item.word));
}

/** 'no' for "Lawsuits: none", 'yes' for "Pending lawsuit: Yes", '' otherwise. */
function keyValueAnswer(words, to) {
  for (let at = to; at <= to + 2 && at < words.length; at += 1) {
    if (words[at].colonAfter) return answerAt(words, at + 1);
    // "Litigation - none known." answers; "a lawsuit is pending - no trial date has been set" does not.
    if (words[at].dashAfter) return answerOnly(words, at + 1) ? answerAt(words, at + 1) : '';
    if (words[at].breakAfter) return '';
  }
  return '';
}

/** 'no', 'yes' or '' for the answer starting at words[at]: "None", "Not aware of any", "Yes". */
function answerAt(words, at) {
  const value = words[at]?.word || '';
  const then = words[at + 1]?.word || '';
  if (/^(?:none|no|n|na|nil|0|zero|never|nope)$/.test(value)) return 'no';
  if (/^(?:not|unaware)$/.test(value) && /^(?:aware|known|applicable|any|of)$/.test(then)) return 'no';
  // "Not that the seller is aware of", "Not that we know of".
  if (value === 'not' && then === 'that' && /^(?:i|we|the|seller|sellers|owner|owners|management|anyone)$/.test(words[at + 2]?.word || '')) return 'no';
  return /^(?:yes|y|true|pending|ongoing|active|open|1)$/.test(value) ? 'yes' : '';
}

// "No lawsuits except one that is still pending" denies nothing.
function exceptionAfter(words, to) {
  for (let at = to + 1; at < Math.min(words.length, to + 6); at += 1) {
    const { word } = words[at];
    // "No litigation, and no debt other than two truck loans": the exception is about the debt.
    if (/^(?:and|or|nor)$/.test(word) || isNegator(word)) return false;
    if (/^(?:except|besides|excluding|save)$/.test(word)
      || (/^(?:other|aside|apart)$/.test(word) && /^(?:than|from)$/.test(words[at + 1]?.word || ''))) return true;
    if (words[at].breakAfter && !words[at].colonAfter) return false;
  }
  return false;
}

/** A negative change next to revenue or profit: "Revenue vs. 2023: -9%", "YoY revenue change: -12%". */
function negativeChange(words, report) {
  for (let index = 0; index < words.length; index += 1) {
    if (!words[index].minus || !/%$/.test(words[index].word)) continue;
    // The nearest subject before it, within the same item: in "revenue +11%, overhead -4%" the
    // minus belongs to overhead.
    for (let at = index - 1; at >= Math.max(0, index - 4) && !words[at].commaAfter; at -= 1) {
      if (subjectKind(words, at) === 'money') {
        report(words, at, index, false, '');
        break;
      }
      if (subjectKind(words, at) === 'other') break;
    }
  }
}

/** "Not profitable", "isn't currently profitable", "no longer profitable". */
function notProfitable(words, report) {
  for (let index = 1; index < words.length; index += 1) {
    if (words[index].word !== 'profitable') continue;
    for (let at = index - 1; at >= Math.max(0, index - 3) && !words[at].breakAfter; at -= 1) {
      const { word } = words[at];
      const between = words.slice(at + 1, index).map((item) => item.word);
      if (!isNegator(word) || between.includes('only')) continue;
      if (word === 'no' && between[0] !== 'longer') continue;
      report(words, at, index, !between.includes('as') && !between.includes('more'), '');
      break;
    }
  }
}

/** { blocking, unclear, denied }: the phrases found, as the listing words them. */
export function findRedFlags(fullText) {
  const text = normalizeListingText(fullText)
    .replace(/\bcash[\s-]+flows?\b/g, 'cashflow')
    .replace(/\btop[\s-]line\b/g, 'topline')
    .replace(/\bbottom[\s-]line\b/g, 'bottomline')
    .replace(/\bturn(?:ing)?[\s-]around(s?)\b/g, 'turnaround$1');
  const found = { blocking: new Set(), unclear: new Set(), denied: new Set() };
  const report = (words, from, to, blocking, denial) => {
    const phrase = cut(words, from, to);
    if (denial === 'denied') found.denied.add(phrase);
    else if (blocking && denial !== 'unclear') found.blocking.add(phrase);
    else found.unclear.add(phrase);
  };
  const points = [];
  const sentences = sentencesOf(text);
  let heading = '';
  // Bullets under "Free and clear of:" are denied while each only names a problem.
  let deniedList = false;
  for (const [position, words] of sentences.entries()) {
    // A bullet, not a heading such as "Pending Litigation" after the list.
    const bulleted = /[-*•‣◦·][^\S\n]*$/.test(text.slice(Math.max(0, words[0].start - 3), words[0].start));
    const deniedItem = deniedList && bulleted && namesOnlyProblems(words);
    deniedList = deniesListBelow(words) || deniedItem;
    fallingMoney(words, report);
    fallingAmounts(words, report);
    comparedAmounts(words, report);
    negativeChange(words, report);
    notProfitable(words, report);
    const yearly = yearlyAmounts(words, heading);
    points.push(...yearly);
    // A heading carries down its list of years, and ends with the first line that is not one:
    // "Revenue\n2022: $2.6M\n2023: $2.3M", and "Revenue 2022: $3.1M | 2023: $2.8M".
    heading = headingFamily(words) || (yearly.length > 0 && words.length <= 4 ? yearly[0].family || heading : '');
    // "Any pending litigation? No." and "… ? None that the seller is aware of." A longer sentence
    // after a question is not its answer.
    const answerSentence = sentences[position + 1] || [];
    const questionAnswer = words.at(-1).questionAfter && (answerSentence.length <= 3 || answerOnly(answerSentence, 0))
      ? answerAt(answerSentence, 0) : '';
    for (let index = 0; index < words.length; index += 1) {
      const trouble = troubleAt(words, index);
      if (!trouble) continue;
      const from = trouble.from ?? index;
      const to = trouble.to ?? index;
      const answer = keyValueAnswer(words, to) || questionAnswer;
      let denial = answer === 'no' || deniedItem ? 'denied' : answer === 'yes' ? '' : denialOf(words, from, to);
      // "Litigation: none, other than a small claims matter": the exception follows the answer.
      const answered = answer === 'no' ? words.findIndex((item, at) => at > to && (words[at - 1].colonAfter || words[at - 1].dashAfter)) : -1;
      if (denial === 'denied' && (exceptionAfter(words, to) || (answered !== -1 && exceptionAfter(words, answered)))) denial = 'unclear';
      // "Litigation: no comment" is not a no.
      if (answer === 'no' && (answered !== -1 ? answerLeftOpen(words, answered) : questionAnswer && answerLeftOpen(answerSentence, 0))) denial = 'unclear';
      report(words, from, to, trouble.blocking || answer === 'yes', denial);
    }
  }
  fallingSeries(points, found);
  return { blocking: [...found.blocking], unclear: [...found.unclear], denied: [...found.denied] };
}
