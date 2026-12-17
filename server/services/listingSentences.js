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
 * is true when a comma, colon, bracket or dash separates the word from the next one.
 * A dot inside a number ("$1.2M") does not end a sentence.
 */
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
    // "declined.The" is two sentences; "$1.2m" and "15.5%" are one word.
    let offset = match.index;
    for (const piece of raw.split(/(?<=\.)(?!\d)/)) {
      const start = offset;
      offset += piece.length;
      const word = piece.replace(/^[^a-z0-9$]+|[^a-z0-9%]+$/g, '').replace(/'s$/, '');
      if (word === '') {
        if (words.length > 0 && /[-,:()]/.test(piece)) words[words.length - 1].breakAfter = true;
      } else {
        if (/^[([]/.test(piece) && words.length > 0) words[words.length - 1].breakAfter = true;
        words.push({ word, start, end: start + piece.length, breakAfter: /[,:)\]-][.'"]*$/.test(piece) });
      }
      if (/\.[)'"\]]*$/.test(piece)) {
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
 *   is a lawsuit. Only a list joined by "or" carries one across commas, and that is unclear.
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
      if (broken) {
        const following = words.slice(end + 1, end + 6).some((item) => item.word === 'or' || item.word === 'nor');
        return (alternative || following) && endsList(words, end) ? 'unclear' : '';
      }
      if (between.some((item) => doubtWords.has(item))) return 'unclear';
      if (between.some((item) => definiteWords.has(item))) return 'definite';
      if (alternative || between.includes('any')) return 'denied';
      const close = notWords.has(word) ? between.length <= 3 : between.every((item) => modifiers.has(item));
      if (close) return 'denied';
      return between.length <= 6 ? 'unclear' : '';
    }
    between.push(word);
  }
  return '';
}
