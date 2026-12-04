const LATIN_WITH_MARKS = /\p{Script=Latin}\p{Mn}*/gu;
const COMBINING_MARKS = /\p{Mn}+/gu;
const WHITESPACE_RUN = /\s+/g;
const RAW_TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
// Strip zero-width space (U+200B), soft hyphen (U+00AD), and BOM (U+FEFF) while
// preserving ZWJ (U+200D) so multi-codepoint emoji sequences stay intact.
const INVISIBLE_FORMAT_CHARS = /[\u200B\u00AD\uFEFF]/g;

// Accented Vietnamese function words ONLY (every entry carries a Vietnamese diacritic
// so unaccented queries like `lich thi`, `sao luu`, `an toan`, `o cung`, `de thi`,
// `va loi`, `den ban` NEVER lose meaningful words).
const ACCENTED_VIETNAMESE_STOPWORDS = new Set([
  "của",
  "và",
  "là",
  "với",
  "những",
  "các",
  "này",
  "để",
  "gì",
  "nào",
  "vào",
  "về",
  "đến",
  "trên",
  "ở",
  "tôi",
  "mình",
  "thì",
  "tại",
  "như",
  "cách",
  "đang",
  "đã",
  "sẽ",
  "rồi",
  "nhiêu",
]);

// Unambiguous English function words that do NOT collide with unaccented Vietnamese
// syllables (explicitly excludes `a`, `an`, `at`, `be`, `by`, `can`, `do`, `in`,
// `it`, `my`, `no`, `on`, `or`, `so`, `to`, `up`, and handles `the` contextually).
const ENGLISH_ONLY_STOPWORDS = new Set([
  "and",
  "are",
  "was",
  "were",
  "been",
  "being",
  "is",
  "of",
  "for",
  "with",
  "from",
  "into",
  "about",
  "this",
  "that",
  "these",
  "those",
  "what",
  "how",
  "when",
  "where",
  "which",
  "who",
  "why",
  "does",
  "did",
  "could",
  "should",
  "would",
  "your",
  "our",
  "their",
  "there",
  "have",
  "has",
  "had",
  "will",
  "without",
  "between",
  "through",
]);

/**
 * Canonical Unicode case-insensitive scene key (`NFC` + trimmed + lowercase).
 * Handles both ASCII (`OwnBrain` === `ownbrain`) and Vietnamese (`Dự Án` === `dự án`)
 * consistently across SQLite and Cloudflare D1 (SQLite `COLLATE NOCASE` is ASCII-only).
 */
export function canonicalizeScene(scene: string): string {
  return scene.replace(INVISIBLE_FORMAT_CHARS, "").normalize("NFC").trim().toLowerCase();
}

/**
 * Normalizes both stored memory content (`content_normalized`) and search
 * queries so accented and unaccented Vietnamese/Latin text match identically.
 *
 * Note: SQLite FTS5's built-in `remove_diacritics` tokenizer does not fold
 * Vietnamese `đ`/`Đ` (or lookalike Eth `ð`/`Ð`) to `d` (verified on Node 24.19),
 * so both stored content and queries must pass through this function.
 *
 * Diacritic stripping applies only to Latin characters; non-Latin scripts
 * (e.g. Japanese `が`, Korean Hangul, Chinese) and emoji are preserved in
 * canonical NFC form.
 */
export function normalizeForSearch(input: string): string {
  if (input.length === 0) {
    return "";
  }

  // Strip invisible formatting characters and compose to NFC first so NFD non-Latin
  // inputs (Korean jamo, Japanese dakuten) stay intact while Latin combining marks
  // stay attached to Latin bases.
  const nfc = input.replace(INVISIBLE_FORMAT_CHARS, "").normalize("NFC");

  const folded = nfc.replace(LATIN_WITH_MARKS, (segment) =>
    segment
      .toLowerCase()
      .normalize("NFD")
      .replace(COMBINING_MARKS, "")
      .replace(/[đð]/g, "d"),
  );

  return folded
    .toLowerCase()
    .replace(WHITESPACE_RUN, " ")
    .trim()
    .normalize("NFC");
}

/**
 * Prepares a raw user query for full-text search by filtering ONLY exact accented
 * Vietnamese stopwords and non-colliding English stopwords BEFORE diacritic folding.
 * Unaccented Vietnamese words (`lich thi`, `sao luu`, `an toan`, `o cung`, `the nho`)
 * are preserved intact; if all tokens are stopwords, the full normalized query is kept.
 */
export function prepareSearchQuery(rawQuery: string): string {
  const cleaned = rawQuery.replace(INVISIBLE_FORMAT_CHARS, "").normalize("NFC");
  const rawTokens = cleaned.toLowerCase().match(RAW_TOKEN_PATTERN);
  if (!rawTokens || rawTokens.length <= 1) {
    return normalizeForSearch(rawQuery);
  }

  const hasEnglishStopword = rawTokens.some((tok) =>
    ENGLISH_ONLY_STOPWORDS.has(tok),
  );

  const kept = rawTokens.filter((tok) => {
    if (ACCENTED_VIETNAMESE_STOPWORDS.has(tok)) {
      return false;
    }
    if (ENGLISH_ONLY_STOPWORDS.has(tok)) {
      return false;
    }
    // Only strip "the" when the query already looks English so Vietnamese "the nho" stays intact.
    if (tok === "the" && hasEnglishStopword) {
      return false;
    }
    return true;
  });

  if (kept.length === 0) {
    return normalizeForSearch(rawQuery);
  }
  return normalizeForSearch(kept.join(" "));
}
