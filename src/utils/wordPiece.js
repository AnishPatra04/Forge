import { VOCABULARY } from './bertVocabulary.js';

/**
 * Exact WordPiece token counts for the bert-base-uncased vocabulary, which both the
 * embedding model and the reranker use. Synchronous and dependency-free, so the chunker
 * can enforce the models' limit in the browser and in Node without loading a tokenizer.
 *
 * Follows Hugging Face's BertNormalizer, BertPreTokenizer and WordPiece steps.
 */

const UNKNOWN_WORD_LENGTH = 100; // longer words become a single [UNK]
const PUNCTUATION = '\\p{P}!-\\/:-@\\[-`{-~';
const CJK =
  '\\u4e00-\\u9fff\\u3400-\\u4dbf\\u{20000}-\\u{2a6df}\\u{2a700}-\\u{2b73f}\\u{2b740}-\\u{2b81f}\\u{2b820}-\\u{2ceaf}\\uf900-\\ufaff\\u{2f800}-\\u{2fa1f}';
const WORDS = new RegExp(`[${PUNCTUATION}${CJK}]|[^\\s${PUNCTUATION}${CJK}]+`, 'gu');

const vocabulary = new Set(VOCABULARY.split('\n'));
const wordCounts = new Map();
const MAX_CACHED_WORDS = 50_000;

function countWord(word) {
  const chars = Array.from(word);
  if (chars.length > UNKNOWN_WORD_LENGTH) return 1;
  let count = 0;
  let start = 0;
  while (start < chars.length) {
    let end = chars.length;
    const prefix = start > 0 ? '##' : '';
    while (end > start && !vocabulary.has(prefix + chars.slice(start, end).join(''))) end--;
    if (end === start) return 1; // no piece fits: the whole word is one [UNK]
    count++;
    start = end;
  }
  return count;
}

/**
 * @param {string} text
 * @returns {number} Tokens in `text`, without the [CLS] and [SEP] the models add
 */
export function countTokens(text = '') {
  const normalized = text
    .replace(/[^\S ]/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\ufffd]/gu, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '');

  let total = 0;
  for (const word of normalized.match(WORDS) || []) {
    let count = wordCounts.get(word);
    if (count === undefined) {
      count = countWord(word);
      if (wordCounts.size >= MAX_CACHED_WORDS) wordCounts.clear();
      wordCounts.set(word, count);
    }
    total += count;
  }
  return total;
}
