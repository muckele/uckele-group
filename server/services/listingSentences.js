// Reads listing text as sentences of words, and answers one question about a phrase in a
// sentence: is it denied? Pure and synchronous, with bounded look-back, so time stays linear.

/**
 * Lower case, straight quotes, and one spelling for phrases written several ways. Give it the
 * source text, not text it already normalized: it reads capital letters to tell a wrapped line
 * from a new one.
 */
export function normalizeListingText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    // Anchored at the line start, so a long line without a tab is read once.
    .replace(/^[^\n\t]*\t[^\n]*/gm, splitTabs)
    // "Litigation (pending or threatened): None" is the label "Litigation"; "Revenue (2023):" and
    // "2024 (YTD Sept):" keep what the bracket says about the year.
    .replace(/(^|[^\d\s])[^\S\n]*\([^()\n\d]{1,40}\)[^\S\n]*:/g, '$1:')
    // "ABC Inc. Litigation is pending" is two sentences; "Acme Inc. has" is one.
    .replace(/\b(inc|co|corp|ltd|llc|etc|blvd|ave)\.(?=[^\S\n]+(\S))/gi, (all, word, next) => (/[A-Z]/.test(next) ? `${word}.\n` : all))
    // A line that stops mid-thought goes on: it is hard-wrapped ("Revenue has\ndeclined",
    // "$2.8M in 2022 and\n$2.3M in 2024"). A line that ends a field or a bullet ("Asking Price:
    // $1,600,000\n2023 Revenue: $2,500,000") stays its own sentence.
    .replace(/([^\n.!?;:])\n(?=[a-z])/g, '$1 ')
    // Not after "aware of" or "know of", which end a thought: "None that the seller is aware of".
    .replace(/\b(?<!\b(?:aware|know|knows) )(and|or|nor|of|to|the|a|an|was|were|is|are|has|have|had|with|from|by|in|for|at|than|but|versus|every|each|since|until|during|per|into|over|under|after|before|about|between|within|our|their|its)\n(?=[^\s\-*•‣◦·])/gi, '$1 ')
    // A short label runs into its answer: "Lawsuits:\nNone", and "Pending lawsuits\nNone".
    .replace(/:\n(?=[^\s\-*•‣◦·])/g, ': ')
    // The label is the last four words or fewer before the line break, after any full stop.
    .replace(/(^|\n|[.!?;][^\S\n]*)([^\s.!?;:]+(?:[^\S\n]+[^\s.!?;:]+){0,3})[^\S\n]*\n(?=(?:none|no|n\/a|nil|yes|not applicable|not aware of any)\.?[^\S\n]*(?:\n|$))/gi, '$1$2: ')
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[–—]/g, '-');
}

// A tab after one of these is inside a sentence, not after a label.
const tabJoinWords = new Set([
  'and', 'or', 'nor', 'of', 'to', 'the', 'a', 'an', 'was', 'were', 'is', 'are', 'be', 'been', 'being',
  'has', 'have', 'had', 'with', 'from', 'by', 'in', 'for', 'at', 'than', 'but', 'never', 'not', 'any', 'no',
]);

/**
 * A tab after a short label separates it from its value: "Pending Litigation\tNone" reads
 * "Pending Litigation: None". A tab inside a sentence ("has never been\tparty to") is a space.
 */
function splitTabs(line) {
  const cells = line.split(/\t+/);
  return cells.map((cell, index) => {
    if (index === cells.length - 1) return cell.trimStart();
    // The label is what follows the last full stop: "… in place. Pending Litigation\tNone".
    const words = cell.split(/[.!?;][^\S\n]+/).at(-1).trim().split(/\s+/).filter(Boolean);
    const last = words.at(-1) || '';
    // "No debt,\tlawsuits or liens" and "never been\tparty to": inside a sentence.
    const inside = tabJoinWords.has(last.toLowerCase()) || /[,;:\-.!?]$/.test(last);
    const text = index === 0 ? cell.trimEnd() : cell.trim();
    if (words.length > 0 && words.length <= 4 && !inside) return `${text}: `;
    // "The company has no debt\tLawsuit pending": a denial ends at a tab before a capital, so it
    // is not carried to the next statement.
    if (words.length > 0 && !inside && /^[^\S\n]*[A-Z]/.test(cells[index + 1])
      && words.some((word) => /^(?:no|not|never|none|free|clear|without)$/i.test(word))) return `${text}. `;
    return `${text} `;
  }).join('');
}

// Written with a dot, and almost never the end of a sentence in a listing.
const abbreviations = new Set([
  'vs', 'approx', 'incl', 'est', 'inc', 'co', 'corp', 'ltd', 'llc', 'etc', 'e.g', 'i.e', 'u.s', 'u.s.a',
  'mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr', 'ft', 'sq', 'yr', 'yrs', 'mo', 'mos', 'hr', 'hrs', 'avg',
  'ave', 'blvd', 'dept', 'ext', 'ste', 'apt', 'mt', 'a.m', 'p.m', 'jan', 'feb', 'apr', 'jun', 'jul',
  'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

/**
 * The sentences of already normalized text, each a list of words:
 * { word, start, end, breakAfter }. `start`/`end` are offsets into the text, and `breakAfter`
 * is true when a comma, colon, bracket or dash separates the word from the next one, and
 * `colonAfter` when a colon does ("Lawsuits: none"), `dashAfter` when a lone dash does
 * ("Litigation - none"), `commaAfter` when a comma does,
 * `questionAfter` when the word ends a question, `minus` when a number is negative, and
 * `inParens` when the word opens a bracket ("$2.1M (2023)"). A dot inside a number ("$1.2M") or after a
 * common abbreviation ("vs.", "Inc.") does not end a sentence.
 */
export function sentencesOf(text) {
  const sentences = [];
  let words = [];
  const pattern = /[^\s/;!?•|]+|[;!?•|\n\r]/g;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0];
    if (/^[;!?•|\n\r]$/.test(raw)) {
      if (raw === '?' && words.length > 0) words[words.length - 1].questionAfter = true;
      if (words.length > 0) sentences.push(words);
      words = [];
      continue;
    }
    // "declined.The" is two sentences; "$1.2m", "15.5%" and "u.s." are one word.
    let offset = match.index;
    for (const piece of raw.split(/(?<=\.)(?!\d|[a-z]\.)/)) {
      const start = offset;
      offset += piece.length;
      const word = piece.replace(/^[^a-z0-9$]+|[^a-z0-9%]+$/g, '').replace(/'s$/, '');
      if (word === '') {
        if (words.length > 0 && /[-,:()]/.test(piece)) words[words.length - 1].breakAfter = true;
        if (words.length > 0 && piece.includes(':')) words[words.length - 1].colonAfter = true;
        if (words.length > 0 && /^-+$/.test(piece)) words[words.length - 1].dashAfter = true;
        if (words.length > 0 && piece.includes(',')) words[words.length - 1].commaAfter = true;
      } else {
        if (/^[([]/.test(piece) && words.length > 0) words[words.length - 1].breakAfter = true;
        words.push({ word, start, end: start + piece.length, breakAfter: /[,:)\]-][.'"]*$/.test(piece),
          colonAfter: /:[.'"]*$/.test(piece), commaAfter: /,[.'")\]]*$/.test(piece),
          minus: /^[(]?-\d/.test(piece), inParens: /^[([]/.test(piece) });
      }
      // "Revenue vs. last year" and "Acme Inc. has" go on.
      if (/\.[)'"\]]*$/.test(piece) && !abbreviations.has(word)) {
        if (words.length > 0) sentences.push(words);
        words = [];
      }
    }
  }
  if (words.length > 0) sentences.push(words);
  return sentences;
}

const plainAfterNo = new Set(`known reported disclosed pending outstanding identified existing exist exists currently presently
  whatsoever at to that of in on with over under above the any ever aware applicable single one major significant material
  such customer customers client clients account accounts issue issues concern concerns problem problems lawsuit lawsuits
  litigation claim claims lien liens debt debts and or nor`.split(/\s+/));
const takesBack = new Set(`until unless except excluding besides aside apart but however although though yet only see open
  comment unresolved resolved nda request`.split(/\s+/));

const few = '(?:one|two|three|four|five|[1-5]|top|largest|biggest|main|major|key|primary|single)';
const fewClients = new RegExp(`(?<!\\bno )\\b${few}(?: (?!\\d\\d|ten\\b|twenty\\b)[a-z0-9]+){0,2} (?:clients?|customers?|accounts?|buyers?|payers?)\\b`);
const share = '(?:(?:(?:[2-9]\\d|100)(?:\\.\\d+)?|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[- ][a-z]+)?)(?:%| ?per ?cent\\b)'
  + '|(?:half|two[- ]thirds|three[- ]quarters|most|majority|bulk)\\b)';
const ofRevenue = ' of (?:(?:our|the|its|their|all|total|annual|gross) )*(?:revenues?|sales|business|income|volume)\\b';
// Not "under 25%", "less than 25%" or "never more than 25%".
const largeShare = new RegExp(`(?<!\\b(?:under|below|to|(?:(?:no|not|never) [a-z]+|(?!more\\b|greater\\b)[a-z]+) than) )\\b${share}`);
const largeShareOfRevenue = new RegExp(largeShare.source + ofRevenue);
// "90% repeat business" and "80% of revenue is recurring" say what the work is, not who pays for it.
const shareOfKind = new RegExp(`(?:^|, |\\band )(?:(?:over|about|around|approximately|nearly|more than|at least) )*${share}(?:${ofRevenue})?`
  + '(?: (?:is|are|comes?|from))* (?:repeat|recurring|residential|commercial|under contract|contracted)\\b', 'g');
const noClient = /\bno (?:(?:single|one|individual) )?(?:clients?|customers?|accounts?)\b[^,]*/g;
const someProblems = new RegExp('\\b(?:one|two|three|four|five|[1-9])(?: (?:open|pending|active|old|small|minor|former|outstanding|known))* '
  + '(?:claims?|cases?|lawsuits?|suits?|liens?|judge?ments?|disputes?|complaints?|pending|outstanding|unresolved|ongoing)\\b');
// "No, 2 clients" is an answer and a fact; "no single client" is a denial.
const textOf = (words) => words.map((item) => `${item.word}${item.breakAfter ? ',' : ''}`).join(' ');

const namesShares = (words) => textOf(words).replace(shareOfKind, '');

/** True when one or a few clients have a large share: "2 clients are 70%", "60% comes from one customer". */
export function namesLargeClientShare(words) {
  const text = namesShares(words);
  return fewClients.test(text) && largeShare.test(text);
}

/**
 * True when anyone or anything has a large share of the revenue: "the county provides 75% of revenue",
 * but also "residential work is 60% of revenue". A line with its own label ("Recurring revenue: 60% of
 * sales") is about something else.
 */
export function namesLargeRevenueShare(words) {
  return !words.some((item) => item.colonAfter) && largeShareOfRevenue.test(namesShares(words).replace(noClient, ''));
}

/**
 * True when the "no" or "none" at words[at] is not the whole answer: "no comment", "none disclosed
 * until NDA", "N/A for 2022, present in 2024", "no, 2 pending".
 */
export function answerLeftOpen(words, at) {
  const last = words[at].word === 'n' && words[at + 1]?.word === 'a' ? at + 1 : at;
  const rest = words.slice(last + 1);
  if (rest.length === 0) return false;
  if (!words[last].breakAfter) {
    // "Lawsuits: none Liens: none" on one line.
    if (rest.slice(0, 3).some((item) => item.colonAfter)) return false;
    if (!plainAfterNo.has(rest[0].word)) return true;
  }
  return someProblems.test(textOf(rest)) || rest.some((item, index) => takesBack.has(item.word)
    || (/^(?:19|20)\d{2}$/.test(item.word) && /^(?:in|for|since|before|after|through)$/.test(rest[index - 1]?.word || '')));
}

const notWords = new Set([
  'not', 'never', 'neither', 'unaware', 'cannot', "isn't", "aren't", "wasn't", "weren't", "doesn't", "don't",
  "didn't", "hasn't", "haven't", "hadn't", "won't", "can't", "wouldn't",
]);
const noWords = new Set(['no', 'without', 'zero', 'lacks', 'lacking']);
const ofPhrases = new Set(['free of', 'free from', 'clear of', 'absence of', 'lack of']);
// A new thought starts here, so a denial before it does not carry over.
const turningWords = new Set([
  'but', 'however', 'although', 'though', 'yet', 'whereas', 'while', 'because', 'since', 'so',
  'despite', 'as', 'when', 'after', 'until', 'if', 'due',
]);
// Words that may sit between "no" and what it denies.
const modifiers = new Set([
  'a', 'an', 'any', 'current', 'pending', 'known', 'open', 'active', 'ongoing', 'outstanding', 'existing',
  'threatened', 'prior', 'past', 'recent', 'significant', 'major', 'material', 'meaningful', 'real',
  'notable', 'annual', 'legal', 'signs', 'sign', 'history', 'evidence', 'record', 'of', 'longer', 'noticeable',
  'single', 'overall', 'sustained', 'large',
]);
// Words that may sit between "not" or "never" and what it denies: "has not been party to any
// lawsuit", "never filed for bankruptcy", "does not rely on one customer". Any other word ("has
// not settled a lawsuit", "not just one lawsuit") leaves the denial unclear.
const notGaps = new Set([
  'a', 'an', 'any', 'be', 'been', 'being', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'currently',
  'presently', 'ever', 'aware', 'of', 'party', 'parties', 'to', 'subject', 'involved', 'in', 'named',
  'facing', 'faced', 'under', 'threatened', 'with', 'filed', 'for', 'declared', 'experienced', 'seen',
  'saw', 'shown', 'suffered', 'reported', 'recorded', 'noticed', 'gone', 'through', 'into', 'entered',
  'rely', 'relies', 'depend', 'depends', 'dependent', 'reliant', 'on', 'upon', 'go', 'part',
]);
// Problems a denied list may name: "free of liens, lawsuits and debt".
const listNouns = new Set([
  'debt', 'debts', 'lien', 'liens', 'judgment', 'judgments', 'judgement', 'judgements', 'lawsuit',
  'lawsuits', 'litigation', 'claim', 'claims', 'dispute', 'disputes', 'violation', 'violations',
  'encumbrance', 'encumbrances', 'bankruptcy', 'bankruptcies', 'default', 'defaults', 'liability',
  'liabilities', 'complaint', 'complaints', 'citation', 'citations', 'tax', 'taxes', 'environmental',
  'issue', 'issues', 'problem', 'problems', 'legal', 'pending', 'outstanding', 'known', 'open', 'any',
  'seasonality', 'concentration', 'customer', 'deferred', 'maintenance',
]);
// "Not worried about a lawsuit" does not say there is no lawsuit, and neither does "not involved
// in the lawsuit".
const doubtWords = new Set(['worried', 'concerned', 'afraid', 'about', 'only']);
const definiteWords = new Set(['the', 'this', 'that', 'these', 'those', 'its', 'their', 'his', 'her']);
// What may follow the last item of a denied list: "no debt, lawsuits or lien issues".
const listTailWords = new Set([
  'issues', 'issue', 'risk', 'risks', 'concerns', 'problems', 'claims', 'needed', 'required', 'included',
]);

/**
 * True when a sentence is a heading that denies the list below it: "Free and clear of:" (with or
 * without the colon), "No:", "None of the following:".
 */
export function deniesListBelow(words) {
  const last = words.at(-1);
  if (!last) return false;
  const pair = `${words.at(-2)?.word || ''} ${last.word}`;
  // "Free and clear of" can only end a sentence as a heading.
  if (ofPhrases.has(pair)) return true;
  if (!last.colonAfter) return false;
  return noWords.has(last.word) || (last.word === 'following' && words.some((item) => item.word === 'none'));
}

/** True when a short bullet only names problems: "Liens", "Back taxes", "Pending lawsuits". */
export function namesOnlyProblems(words) {
  return words.length > 0 && words.length <= 3
    && words.every((item) => listNouns.has(item.word) || modifiers.has(item.word) || /^(?:back|unpaid|and|or)$/.test(item.word));
}

export function isNegator(word) {
  return notWords.has(word) || noWords.has(word) || word === 'nor';
}

function endsList(words, end) {
  let index = end + 1;
  if (words[end].breakAfter) return true;
  while (index < words.length && listTailWords.has(words[index].word)) index += 1;
  return index >= words.length || words[index].word === 'or' || words[index].word === 'nor'
    || words[index].word === 'and' || words[index - 1].breakAfter;
}

/**
 * Whether the words before a phrase (words[start]..words[end]) deny it:
 * - 'denied': clearly ("no pending lawsuits", "has never been sued", "no debt or lawsuits");
 * - 'unclear': a denial is near but may be about something else;
 * - 'definite': denied only for someone ("not involved in the lawsuit"), so it exists;
 * - '': nothing denies it. A comma or "and" ends a denial: in "no debt, lawsuit pending" there
 *   is a lawsuit. A list of problems carries one across commas ("free of liens, lawsuits and
 *   debt"); another list joined by "or" carries it as unclear.
 */
export function denialOf(words, start, end = start) {
  const between = [];
  let broken = false;
  let alternative = false;
  // The words of the last list item before the phrase: in "no debt, pending lawsuit" the item
  // is "pending lawsuit", a statement rather than a listed problem.
  let item = null;
  let joinedByAnd = false;
  let andAt = -1;
  for (let index = start - 1; index >= 0 && between.length <= 8; index -= 1) {
    const { word, breakAfter } = words[index];
    if ((breakAfter || word === 'and') && !broken) {
      broken = true;
      item = [...between];
      joinedByAnd = word === 'and' && !breakAfter;
      andAt = index;
    }
    if (turningWords.has(word)) return '';
    const ofPhrase = index > 0 && ofPhrases.has(`${words[index - 1].word} ${word}`);
    // "Neither the company nor the seller is a party to any pending litigation."
    if (word === 'nor' && words.slice(Math.max(0, index - 5), index).some((entry) => entry.word === 'neither')) {
      const verb = between.findIndex((entry) => /^(?:is|are|was|were|has|have|had)$/.test(entry));
      if (verb !== -1 && between.slice(0, verb + 1).every((entry) => notGaps.has(entry) || modifiers.has(entry) || listNouns.has(entry))) {
        return 'denied';
      }
    }
    if (word === 'or' || word === 'nor') {
      alternative = true;
    } else if (notWords.has(word) || noWords.has(word) || ofPhrase) {
      if (word === 'not' && between.at(-1) === 'only') return '';
      // "Liens, judgments and pending litigation" closes a list, so its last item is listed; "no
      // debt and an open lawsuit" and, after a comma, "pending lawsuit" are statements.
      // "No debt, lawsuits or liens" lists them all.
      const alternatives = item?.some((entry) => /^(?:or|nor)$/.test(entry));
      const closesList = joinedByAnd && !item.some((entry) => /^(?:a|an|single|one)$/.test(entry))
        && words.slice(index + 1, andAt).some((entry) => entry.commaAfter);
      const itemListed = !item || item.length === 0
        || ((closesList || alternatives)
          && item.every((entry) => modifiers.has(entry) || /^(?:or|nor)$/.test(entry) || (alternatives && listNouns.has(entry))));
      const listed = listNouns.has(words[end].word) && endsList(words, end) && itemListed
        && between.every((entry) => listNouns.has(entry) || modifiers.has(entry) || /^(?:and|or|nor)$/.test(entry));
      if (broken) {
        if (listed) return 'denied';
        const following = words.slice(end + 1, end + 6).some((entry) => entry.word === 'or' || entry.word === 'nor');
        return (alternative || following) && endsList(words, end) ? 'unclear' : '';
      }
      if (between.some((entry) => doubtWords.has(entry))) return 'unclear';
      if (between.some((entry) => definiteWords.has(entry))) return 'definite';
      const gaps = notWords.has(word) ? notGaps : modifiers;
      // "Has never filed for bankruptcy or been party to a lawsuit" and "no claims or lawsuits"
      // deny both.
      const close = between.every((entry) => gaps.has(entry) || modifiers.has(entry)
        || ((notWords.has(word) || listNouns.has(words[end].word)) && (listNouns.has(entry) || /^(?:or|nor)$/.test(entry))));
      if (close || (alternative && listed)) return 'denied';
      return between.length <= 6 ? 'unclear' : '';
    }
    between.push(word);
  }
  return '';
}
