// Reads listing text as sentences of words, and answers one question about a phrase in a
// sentence: is it denied? Pure and synchronous, with bounded look-back, so time stays linear.

/** Lower case, straight quotes, and one spelling for phrases written several ways. */
export function normalizeListingText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[–—]/g, '-');
}

/**
 * The sentences of already normalized text, each a list of words:
 * { word, start, end, breakAfter }. `start`/`end` are offsets into the text, and `breakAfter`
 * is true when a comma, colon, bracket or dash separates the word from the next one, and
 * `colonAfter` when a colon does ("Lawsuits: none"). A dot inside a number ("$1.2M") or after a
 * common abbreviation ("vs.", "Inc.") does not end a sentence.
 */
// Written with a dot, and almost never the end of a sentence in a listing.
const abbreviations = new Set([
  'vs', 'approx', 'incl', 'est', 'inc', 'co', 'corp', 'ltd', 'llc', 'etc', 'e.g', 'i.e', 'u.s', 'u.s.a',
  'mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr', 'ft', 'sq', 'yr', 'yrs', 'mo', 'mos', 'hr', 'hrs', 'avg',
  'ave', 'blvd', 'dept', 'ext', 'ste', 'apt', 'mt', 'a.m', 'p.m', 'jan', 'feb', 'apr', 'jun', 'jul',
  'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
]);

export function sentencesOf(text) {
  const sentences = [];
  let words = [];
  const pattern = /[^\s/;!?•|]+|[;!?•|\n\r]/g;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0];
    if (/^[;!?•|\n\r]$/.test(raw)) {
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
      } else {
        if (/^[([]/.test(piece) && words.length > 0) words[words.length - 1].breakAfter = true;
        words.push({ word, start, end: start + piece.length, breakAfter: /[,:)\]-][.'"]*$/.test(piece),
          colonAfter: /:[.'"]*$/.test(piece) });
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

const notWords = new Set([
  'not', 'never', 'neither', 'cannot', "isn't", "aren't", "wasn't", "weren't", "doesn't", "don't",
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
  'rely', 'relies', 'depend', 'depends', 'dependent', 'reliant', 'on', 'upon',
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
  for (let index = start - 1; index >= 0 && between.length <= 8; index -= 1) {
    const { word, breakAfter } = words[index];
    if (breakAfter || word === 'and') broken = true;
    if (turningWords.has(word)) return '';
    const ofPhrase = index > 0 && ofPhrases.has(`${words[index - 1].word} ${word}`);
    if (word === 'or' || word === 'nor') {
      alternative = true;
    } else if (notWords.has(word) || noWords.has(word) || ofPhrase) {
      if (word === 'not' && between.at(-1) === 'only') return '';
      const listed = listNouns.has(words[end].word) && endsList(words, end)
        && between.every((item) => listNouns.has(item) || modifiers.has(item) || /^(?:and|or|nor)$/.test(item));
      if (broken) {
        if (listed) return 'denied';
        const following = words.slice(end + 1, end + 6).some((item) => item.word === 'or' || item.word === 'nor');
        return (alternative || following) && endsList(words, end) ? 'unclear' : '';
      }
      if (between.some((item) => doubtWords.has(item))) return 'unclear';
      if (between.some((item) => definiteWords.has(item))) return 'definite';
      const gaps = notWords.has(word) ? notGaps : modifiers;
      const close = between.every((item) => gaps.has(item) || modifiers.has(item));
      if (close || (alternative && listed)) return 'denied';
      return between.length <= 6 ? 'unclear' : '';
    }
    between.push(word);
  }
  return '';
}
