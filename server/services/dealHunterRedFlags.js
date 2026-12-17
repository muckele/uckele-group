// Problems the owner will not accept in a business (2026-12-16): a lawsuit, a turnaround or
// distressed sale, and falling revenue or profit, in whatever words the broker uses.
//
// Two answers, because text can only be read so far:
// - `blocking`: the listing plainly says it. The scorer keeps the deal out of high fit.
// - `unclear`: the words are there but may mean something else. The deal keeps its score, but the
//   owner decides on it; it is never contacted automatically.
// When adding a word, prefer `unclear` if it has an innocent meaning in listings.

import { denialOf, isNegator, normalizeListingText, sentencesOf } from './listingSentences.js';

const set = (words) => new Set(words.split(/\s+/).filter(Boolean));

const moneyWords = set(`revenue revenues sales profit profits profitability earnings sde ebitda income
  billings margin margins cashflow topline bottomline`);
// The business itself: "volume has declined" probably means revenue, "the company declined" may not.
const businessWords = set('business company volume volumes demand performance orders bookings growth results trend trends');
// Things that may fall without it being bad news.
const otherWords = set(`cost costs cogs expense expenses overhead debt debts payroll rent tax taxes price prices
  pricing payment payments churn turnover concentration seasonality inventory receivables health involvement
  hours rate rates complaints emissions energy consumption usage competition crime downtime risk risks
  liability attrition errors unemployment interest owner owners seller sellers buyer buyers partner
  accidents injuries waste temperature temperatures pressure team teams manager managers staff rep reps person
  people force office department cycle cycles trees leads calls`);

const fallingWords = set(`decline declines declined declining decrease decreases decreased decreasing dropped
  dropping fell fallen falling shrank shrunk shrink shrinks shrinking slipped slipping slump slumped slumping
  dip dips dipped dipping downturn downward plummeted tumbled plunged eroded eroding erosion deteriorated
  deteriorating worsened worsening halved softened softening`);
const fallingNouns = set('decline declines decrease decreases drop drops dip dips downturn slump erosion reduction loss');
const maybeFallingWords = set('slowed slowing slowdown lower less reduced weaker weakened weak lost losing struggling struggled stagnant');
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
const clientWords = set('client clients customer customers helps help handles handle resolves resolve assists assist');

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
  if (fallingWords.has(word)) return 'falling';
  const percentNext = /^\d+(?:\.\d+)?%$/.test(next)
    || (/^\d+(?:\.\d+)?$/.test(next) && words[index + 2]?.word === 'percent');
  if (word === 'down') {
    // "10% down" and "down payment" are financing terms.
    if (/%$/.test(previous) || previous === 'percent' || next === 'payment') return '';
    return beWords.has(previous) || percentNext || moneyWords.has(previous)
      || /^(?:from|compared|versus|vs|since|yoy|year-over-year|slightly)$/.test(next) ? 'falling' : '';
  }
  if (word === 'off') return beWords.has(previous) && percentNext ? 'falling' : '';
  // "Fall" is also a season and "drop" a verb with other uses.
  if (/^(?:drops?|falls?)$/.test(word)) {
    if (next === 'in' && previous !== 'in' && previous !== 'the') return 'falling';
    return moneyWords.has(previous) || previous === 'to' ? 'maybe' : '';
  }
  if (word === 'reduction' || word === 'loss') return next === 'in' || next === 'of' ? 'falling' : '';
  if (word === 'cut') return next === 'in' && words[index + 2]?.word === 'half' ? 'falling' : '';
  // "Contracted revenue" is revenue under contract; "sales contracted in 2024" is a fall.
  if (word === 'contracted') return moneyWords.has(previous) && /^(?:in|by|last|during)$/.test(next) ? 'maybe' : '';
  if ((word === 'lower' || word === 'less' || word === 'weaker') && next === 'than') return 'falling';
  return maybeFallingWords.has(word) ? 'maybe' : '';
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

function fallingMoney(words, report) {
  for (let index = 0; index < words.length; index += 1) {
    const falling = fallingKind(words, index);
    if (!falling) continue;
    const after = subjectAfter(words, index);
    if (after) {
      if (after.kind === 'other') continue;
      report(words, index, after.at, falling === 'falling' && after.kind === 'money', denialOf(words, index, after.at));
      continue;
    }
    const before = subjectBefore(words, index);
    if (!before || before.kind === 'other') continue;
    // The subject carries across a comma or "but" ("revenue grew until 2022 but has declined
    // since"), unless something else is named in between.
    const start = clauseStart(words, before.at, index);
    const clause = words.slice(start, index).map((item) => item.word);
    const carried = start === before.at + 1
      || clause.every((word) => betweenWords.has(word) || isNegator(word) || /^[\d$%.,-]+[km]?$/.test(word));
    const noun = fallingNouns.has(words[index].word);
    const named = noun && /^(?:the|this|that|its|recent)$/.test(clause.at(-1) || '');
    let denial = '';
    if (!named && clause.some((word, at) => isNegator(word) && clause[at + 1] !== 'only')) denial = 'denied';
    // "No revenue decline": the denial sits before the subject.
    if (!denial && noun && before.at === index - 1) denial = denialOf(words, before.at, index);
    report(words, before.at, index, falling === 'falling' && before.kind === 'money' && carried, denial);
  }
}

function amountOf(word = '') {
  const match = /^\$?(\d[\d,]*(?:\.\d+)?)(k|m|mm)?$/.exec(word);
  if (!match) return null;
  return Number(match[1].replaceAll(',', '')) * (match[2] === 'k' ? 1e3 : match[2] ? 1e6 : 1);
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
  if (/^lawsuits?$/.test(word) || word === 'sued' || word === 'suing') return { blocking: true };
  if (word === 'litigation') {
    if (serviceWords.has(next)) return null;
    const own = /^(?:with|against|pending|over|is|was|by|regarding|involving|filed|ongoing)$/.test(next)
      || near.slice(0, 2).some((item) => /^(?:in|to|pending|ongoing|active|current|open|unresolved|facing|under|existing|threatened)$/.test(item));
    return { blocking: own && !forClients() };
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
  return null;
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
  for (const words of sentencesOf(text)) {
    fallingMoney(words, report);
    fallingAmounts(words, report);
    notProfitable(words, report);
    for (let index = 0; index < words.length; index += 1) {
      const trouble = troubleAt(words, index);
      if (!trouble) continue;
      const from = trouble.from ?? index;
      const to = trouble.to ?? index;
      report(words, from, to, trouble.blocking, denialOf(words, from, to));
    }
  }
  return { blocking: [...found.blocking], unclear: [...found.unclear], denied: [...found.denied] };
}
