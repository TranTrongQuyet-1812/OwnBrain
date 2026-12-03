const LATIN_WITH_MARKS = /\p{Script=Latin}\p{Mn}*/gu;
const COMBINING_MARKS = /\p{Mn}+/gu;
const WHITESPACE_RUN = /\s+/g;
// Strip zero-width space (U+200B), soft hyphen (U+00AD), and BOM (U+FEFF) while
// preserving ZWJ (U+200D) so multi-codepoint emoji sequences stay intact.
const INVISIBLE_FORMAT_CHARS = /[\u200B\u00AD\uFEFF]/g;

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
