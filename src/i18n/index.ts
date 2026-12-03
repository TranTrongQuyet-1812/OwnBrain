import { en, type Messages } from "./en.js";
import { vi } from "./vi.js";

export type Language = "en" | "vi";

function parseLangTag(raw: string | undefined): Language | null {
  if (!raw) {
    return null;
  }
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith("vi")) {
    return "vi";
  }
  if (lower.startsWith("en")) {
    return "en";
  }
  return null;
}

/**
 * Resolves UI language: explicit `OWNBRAIN_LANG` takes priority; otherwise
 * Vietnamese locales use `"vi"` and all other locales default to `"en"`.
 */
export function detectLanguage(
  env: Record<string, string | undefined> = process.env,
  systemLocale?: string,
): Language {
  const explicit = parseLangTag(env.OWNBRAIN_LANG);
  if (explicit) {
    return explicit;
  }

  const localeCandidate =
    env.LC_ALL ||
    env.LC_MESSAGES ||
    env.LANG ||
    systemLocale ||
    Intl.DateTimeFormat().resolvedOptions().locale;

  return parseLangTag(localeCandidate) === "vi" ? "vi" : "en";
}

export function getMessages(lang: Language): Messages {
  return lang === "vi" ? vi : en;
}

export function formatMessage(
  template: string,
  vars?: Record<string, string | number>,
): string {
  if (!vars) {
    return template;
  }
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
    const replacement = vars[key];
    return replacement !== undefined ? String(replacement) : full;
  });
}

export type { MessageKey, Messages } from "./en.js";
export { en } from "./en.js";
export { vi } from "./vi.js";
