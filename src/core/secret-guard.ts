export type SecretRuleId =
  | "ownbrain_token"
  | "ownbrain_session_cookie"
  | "tailscale_key"
  | "cloudflare_tunnel_token"
  | "npm_token"
  | "discord_webhook_url"
  | "openai_style_key"
  | "github_classic_token"
  | "github_fine_grained_pat"
  | "google_api_key"
  | "aws_access_key"
  | "stripe_secret_key"
  | "slack_token"
  | "private_key_block"
  | "jwt_token"
  | "connection_string_password"
  | "bearer_token"
  | "generic_secret_assignment"
  | "password_assignment"
  | "vietnamese_password_assignment";

export interface SecretGuardAllowed {
  allowed: true;
}

export interface SecretGuardBlocked {
  allowed: false;
  rule: SecretRuleId;
  /** Static explanation that never echoes the detected secret value. */
  reason: string;
}

export type SecretGuardResult = SecretGuardAllowed | SecretGuardBlocked;

export class SecretDetectedError extends Error {
  readonly code = "SECRET_DETECTED";
  readonly rule: SecretRuleId;
  readonly reason: string;

  constructor(rule: SecretRuleId, reason: string) {
    super(reason);
    this.name = "SecretDetectedError";
    this.rule = rule;
    this.reason = reason;
  }
}

// Strip zero-width, soft-hyphen, and BOM characters only on the scan copy so
// obfuscated keywords like "pass\u200Bword=..." cannot bypass detection.
const INVISIBLE_CHAR_PATTERN = /[\u200B-\u200D\u2060\uFEFF\u00AD]/g;

interface DirectSecretRule {
  id:
    | "ownbrain_token"
    | "ownbrain_session_cookie"
    | "tailscale_key"
    | "cloudflare_tunnel_token"
    | "npm_token"
    | "discord_webhook_url"
    | "private_key_block"
    | "github_fine_grained_pat"
    | "github_classic_token"
    | "google_api_key"
    | "aws_access_key"
    | "stripe_secret_key"
    | "jwt_token";
  pattern: RegExp;
  reason: string;
}

const DIRECT_SECRET_RULES: readonly DirectSecretRule[] = [
  {
    id: "ownbrain_token",
    pattern: /(?<![A-Za-z0-9])ob_[A-Za-z0-9_-]{43}(?![A-Za-z0-9]|_[A-Za-z0-9])/,
    reason: "Blocked: content appears to contain an OwnBrain device token",
  },
  {
    id: "ownbrain_session_cookie",
    pattern: /(?<![A-Za-z0-9])obs_[A-Za-z0-9_-]{43}(?![A-Za-z0-9]|_[A-Za-z0-9])/,
    reason: "Blocked: content appears to contain an OwnBrain session cookie",
  },
  {
    id: "tailscale_key",
    pattern: /(?<![A-Za-z0-9_-])tskey-[a-z]{2,16}-[A-Za-z0-9_-]{12,}(?![A-Za-z0-9_-])/,
    reason: "Blocked: content appears to contain a Tailscale key",
  },
  {
    id: "cloudflare_tunnel_token",
    pattern:
      /(?<![A-Za-z0-9+/_-])eyJhIjoi[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_=-])/,
    reason: "Blocked: content appears to contain a Cloudflare Tunnel token",
  },
  {
    id: "npm_token",
    pattern: /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/,
    reason: "Blocked: content appears to contain an npm access token",
  },
  {
    id: "discord_webhook_url",
    pattern:
      /https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{15,22}\/[A-Za-z0-9_-]{30,}/i,
    reason: "Blocked: content appears to contain a Discord webhook URL",
  },
  {
    id: "private_key_block",
    pattern: /-----BEGIN (?:[A-Z0-9-]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/i,
    reason: "Blocked: content appears to contain a private key block",
  },
  {
    id: "github_fine_grained_pat",
    pattern: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/,
    reason:
      "Blocked: content appears to contain a GitHub fine-grained access token",
  },
  {
    id: "github_classic_token",
    pattern: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/,
    reason: "Blocked: content appears to contain a GitHub access token",
  },
  {
    id: "google_api_key",
    pattern: /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/,
    reason: "Blocked: content appears to contain a Google API key",
  },
  {
    id: "aws_access_key",
    pattern: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
    reason: "Blocked: content appears to contain an AWS access key",
  },
  {
    id: "stripe_secret_key",
    pattern: /(?<![A-Za-z0-9_])sk_live_[A-Za-z0-9]{16,}(?![A-Za-z0-9_])/,
    reason: "Blocked: content appears to contain a Stripe live secret key",
  },
  {
    id: "jwt_token",
    pattern:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/,
    reason: "Blocked: content appears to contain a JWT token",
  },
];

const SLACK_TOKEN_PATTERN =
  /(?<![A-Za-z0-9_-])xox[baprs]-([A-Za-z0-9-]{16,})(?![A-Za-z0-9_-])/g;

const OPENAI_STYLE_KEY_PATTERN =
  /(?<![A-Za-z0-9])sk-([A-Za-z0-9_-]{20,})(?![A-Za-z0-9_-])/g;

const CONNECTION_STRING_PATTERN =
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/:@]{0,64}:([^\s@"'<>]{4,200})@[^\s/@"'<>]+/gi;

const BEARER_HEADER_PATTERN =
  /\bauthorization["'`*_]{0,2}[ \t]*[:=][ \t]*["']?bearer[ \t]+([^\s"',;)\]}]{16,})/gi;

const GENERIC_SECRET_ASSIGNMENT_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9_]{0,32}(?:api[_-]?key|client[_-]?secret|jwt[_-]?secret|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|tunnel[_-]?token|service[_-]?token|api[_-]?token|private[_-]?key|signing[_-]?secret|webhook[_-]?secret))["'`*_]{0,2}(?:[ \t]*(?:=>|[:=])[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:is|là|la)[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}][^\s,;{}]*))/giu;

// Broader keywords ("api key", "token", "secret") require a stricter value shape
// (length >= 16 containing both letters and digits) to avoid blocking prose.
const BROAD_SECRET_ASSIGNMENT_PATTERN =
  /(?<![\p{L}\p{N}_])(?:api[ \t]+key|token|secret)(?:[ \t]+[^\s:=.,;!?()[\]{}]{1,24}){0,2}["'`*_]{0,2}(?:[ \t]*(?:=>|[:=])[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:is|là|la)[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}][^\s,;{}]*))/giu;

const ENGLISH_PASSWORD_ASSIGNMENT_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9_]{0,32}(?:password|passwd)|pass|pwd)(?:[ \t]+[^\s:=.,;!?()[\]{}]{1,24}){0,3}["'`*_]{0,2}(?:[ \t]*(?:=>|[:=])[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:is|là|la)[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}][^\s,;{}]*))/giu;

// Direct adjacent form like "root password <secret>" with zero intervening words
// to avoid matching prose like "hash password with Argon2".
const ENGLISH_ADJACENT_PASSWORD_PATTERN =
  /(?:^|[^A-Za-z0-9_])(?:password|passwd)[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}][^\s,;{}]*))/gi;

const VIETNAMESE_PASSWORD_ASSIGNMENT_PATTERN =
  /(?<![\p{L}\p{N}_])(?:mật[ \t]+khẩu|mat[ \t]+khau|mat_khau|mk)(?:[ \t]+[^\s:=.,;!?()[\]{}]{1,24}){0,4}["'`*_]{0,2}(?:[ \t]*(?:=>|[:=])[ \t]*(?:\r?\n[ \t]*)?|[ \t]+(?:is|là|la)[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"',;{}][^\s,;{}]*))/giu;

const MASKED_PLACEHOLDER_PATTERN = /^[*•.]+$/;
const ANGLE_PLACEHOLDER_PATTERN = /^<[^<>\r\n]+>$/;
const ENV_VAR_REFERENCE_PATTERN =
  /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;
const SECRET_SYMBOL_PATTERN = /[!@#$%^&*+=~`|\\/:;<>?{}[\]()]/;

const RATIO_PATTERN = /^\d+\/\d+$/;
const SEMVER_PATTERN = /^v?\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?$/i;
const QUARTER_PATTERN = /^Q[1-4][/-]\d{4}$/i;
const DATE_PATTERN = /^(?:\d{4}[-/]\d{2}(?:[-/]\d{2})?|\d{2}[-/]\d{2}[-/]\d{4})$/;
const CREDENTIAL_FREE_URL_PATTERN = /^[a-z][a-z0-9+.-]{1,15}:\/\/[^@\s]+$/i;
const FILE_PATH_PATTERN = /^(?:~\/|\/|\.\.?\/)[A-Za-z0-9._/-]+$/;
const ALGORITHM_PATTERN =
  /^(?:argon2(?:id|i|d)?|bcrypt\d{0,2}|scrypt|pbkdf2|hkdf|sha-?(?:1|224|256|384|512)|sha3-?(?:224|256|384|512)|md5|hmac(?:-[a-z0-9]+)?|aes-?(?:128|192|256)(?:-(?:gcm|cbc|ctr))?|chacha20(?:-poly1305)?|ed25519|rsa-?(?:2048|4096))$/i;
const KEY_VALUE_PAIR_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{1,40}=([^\s=]+)$/;

const NON_SECRET_LITERALS = new Set([
  "null",
  "undefined",
  "true",
  "false",
  "string",
  "number",
  "boolean",
  "object",
  "unknown",
  "any",
  "void",
  "never",
  "required",
  "optional",
  "readonly",
]);

function isSafePlaceholder(rawValue: string): boolean {
  const value = rawValue.trim();
  if (value.length === 0) {
    return true;
  }
  if (
    MASKED_PLACEHOLDER_PATTERN.test(value) ||
    ANGLE_PLACEHOLDER_PATTERN.test(value) ||
    ENV_VAR_REFERENCE_PATTERN.test(value)
  ) {
    return true;
  }
  return NON_SECRET_LITERALS.has(value.toLowerCase());
}

/**
 * Strips unbalanced trailing `)` and `]` in O(n) time (single count pass)
 * so parenthesized prose like `(password=secret)` does not keep a stray `)`
 * while balanced code calls like `z.string().min(8)` and `os.environ['DB_PASS']`
 * remain intact.
 */
function stripUnmatchedTrailingClosers(value: string): string {
  let excessParens = 0;
  let excessBrackets = 0;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "(") excessParens--;
    else if (ch === ")") excessParens++;
    else if (ch === "[") excessBrackets--;
    else if (ch === "]") excessBrackets++;
  }

  let end = value.length;
  while (end > 0) {
    const last = value[end - 1];
    if (last === ")" && excessParens > 0) {
      end--;
      excessParens--;
    } else if (last === "]" && excessBrackets > 0) {
      end--;
      excessBrackets--;
    } else {
      break;
    }
  }

  return end === value.length ? value : value.slice(0, end);
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57); // 0-9
}

function skipBalancedGroup(
  text: string,
  start: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  let quote: string | null = null;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/**
 * Recognizes common property-access, indexing, and function-call expressions
 * (e.g. `req.body.password`, `process.env.DB_PASS`, `z.string().min(8)`,
 * `os.getenv('API_KEY')`, `os.environ['DB_PASS']`, `config.get("oauth.secret")`)
 * in a single O(n) pass.
 */
function isCodeExpression(value: string): boolean {
  const candidate = value.replace(/;+$/, "");
  if (candidate.length === 0 || !isIdentStart(candidate.charCodeAt(0))) {
    return false;
  }

  let i = 1;
  while (i < candidate.length && isIdentPart(candidate.charCodeAt(i))) {
    i++;
  }

  let steps = 0;
  while (i < candidate.length) {
    const ch = candidate[i];
    if (ch === ".") {
      i++;
      if (i >= candidate.length || !isIdentStart(candidate.charCodeAt(i))) {
        return false;
      }
      i++;
      while (i < candidate.length && isIdentPart(candidate.charCodeAt(i))) {
        i++;
      }
      steps++;
    } else if (ch === "(") {
      const next = skipBalancedGroup(candidate, i, "(", ")");
      if (next === -1) return false;
      i = next;
      steps++;
    } else if (ch === "[") {
      const next = skipBalancedGroup(candidate, i, "[", "]");
      if (next === -1) return false;
      i = next;
      steps++;
    } else {
      return false;
    }
  }

  return steps > 0;
}

function isNonSecretStructuredValue(value: string): boolean {
  if (
    RATIO_PATTERN.test(value) ||
    SEMVER_PATTERN.test(value) ||
    QUARTER_PATTERN.test(value) ||
    DATE_PATTERN.test(value) ||
    CREDENTIAL_FREE_URL_PATTERN.test(value) ||
    FILE_PATH_PATTERN.test(value) ||
    ALGORITHM_PATTERN.test(value)
  ) {
    return true;
  }

  const kvMatch = KEY_VALUE_PAIR_PATTERN.exec(value);
  if (kvMatch) {
    const rhs = kvMatch[1] ?? "";
    // Allow metadata key=value pairs like "expires_in=3600" unless the RHS itself looks like a secret.
    if (!looksLikeSecretValue(rhs, { minLength: 6 })) {
      return true;
    }
  }

  return false;
}

interface SecretValueCriteria {
  minLength: number;
  requireAlphanumeric?: boolean;
}

/**
 * Evaluates whether an extracted value looks like an actual secret rather than
 * prose, a placeholder, a schema type, a code expression, or non-secret metadata.
 *
 * shortcut: Known intentional limitations to keep false positives low on normal notes:
 * - Intervening phrases longer than a few words between keyword and value
 *   (e.g. "password for the staging db is <secret>") are not matched.
 * - All-letter passwords containing neither digits nor special symbols are not blocked.
 * - Unstructured secrets without a recognized prefix or keyword are not detected.
 */
function looksLikeSecretValue(
  rawValue: string,
  criteria: SecretValueCriteria,
): boolean {
  const trimmed = stripUnmatchedTrailingClosers(rawValue.trim());
  if (isSafePlaceholder(trimmed)) {
    return false;
  }
  // Multi-word quoted prose is not treated as a single secret token.
  if (/\s/.test(trimmed)) {
    return false;
  }
  if (isCodeExpression(trimmed)) {
    return false;
  }

  // Strip trailing sentence punctuation so "The password is required." stays prose
  // while "The password is Zq7fakeValue9921." still matches.
  const value = trimmed.replace(/[.,;!?]+$/, "");
  if (
    value.length < criteria.minLength ||
    isSafePlaceholder(value) ||
    isNonSecretStructuredValue(value)
  ) {
    return false;
  }

  if (criteria.requireAlphanumeric) {
    return /[A-Za-z]/.test(value) && /\d/.test(value);
  }

  return /\d/.test(value) || SECRET_SYMBOL_PATTERN.test(value);
}

function hasOpenAiStyleKey(text: string): boolean {
  for (const match of text.matchAll(OPENAI_STYLE_KEY_PATTERN)) {
    const body = match[1] ?? "";
    // Require at least one long segment containing digits to avoid blocking
    // identifiers like "sk-learn-random-forest-classifier" or CSS class names.
    if (body.split("-").some((part) => part.length >= 16 && /\d/.test(part))) {
      return true;
    }
  }
  return false;
}

function hasSlackToken(text: string): boolean {
  for (const match of text.matchAll(SLACK_TOKEN_PATTERN)) {
    const body = match[1] ?? "";
    if (/\d/.test(body)) {
      return true;
    }
  }
  return false;
}

function hasConnectionStringPassword(text: string): boolean {
  for (const match of text.matchAll(CONNECTION_STRING_PATTERN)) {
    const password = match[1] ?? "";
    if (!isSafePlaceholder(password)) {
      return true;
    }
  }
  return false;
}

function hasBearerToken(text: string): boolean {
  for (const match of text.matchAll(BEARER_HEADER_PATTERN)) {
    const token = match[1] ?? "";
    if (looksLikeSecretValue(token, { minLength: 16 })) {
      return true;
    }
  }
  return false;
}

function hasAssignedSecret(
  text: string,
  pattern: RegExp,
  criteria: SecretValueCriteria,
): boolean {
  for (const match of text.matchAll(pattern)) {
    const value = match[1] ?? match[2] ?? match[3] ?? "";
    if (looksLikeSecretValue(value, criteria)) {
      return true;
    }
  }
  return false;
}

/**
 * Inspects text for secret-like patterns before persisting to storage.
 * Reasons are static strings and never repeat any portion of the input.
 */
export function checkSecret(content: string): SecretGuardResult {
  if (content.length === 0) {
    return { allowed: true };
  }

  // Normalize on a scan-only copy so fullwidth punctuation (e.g. "："),
  // NFD Vietnamese, and zero-width characters cannot bypass detection.
  const scanText = content
    .replace(INVISIBLE_CHAR_PATTERN, "")
    .normalize("NFKC");

  for (const rule of DIRECT_SECRET_RULES) {
    if (rule.pattern.test(scanText)) {
      return {
        allowed: false,
        rule: rule.id,
        reason: rule.reason,
      };
    }
  }

  if (hasSlackToken(scanText)) {
    return {
      allowed: false,
      rule: "slack_token",
      reason: "Blocked: content appears to contain a Slack token",
    };
  }

  if (hasOpenAiStyleKey(scanText)) {
    return {
      allowed: false,
      rule: "openai_style_key",
      reason: "Blocked: content appears to contain a secret API key",
    };
  }

  if (hasConnectionStringPassword(scanText)) {
    return {
      allowed: false,
      rule: "connection_string_password",
      reason:
        "Blocked: content appears to contain a connection string with embedded credentials",
    };
  }

  if (hasBearerToken(scanText)) {
    return {
      allowed: false,
      rule: "bearer_token",
      reason: "Blocked: content appears to contain an Authorization Bearer token",
    };
  }

  if (
    hasAssignedSecret(scanText, GENERIC_SECRET_ASSIGNMENT_PATTERN, {
      minLength: 8,
    }) ||
    hasAssignedSecret(scanText, BROAD_SECRET_ASSIGNMENT_PATTERN, {
      minLength: 16,
      requireAlphanumeric: true,
    })
  ) {
    return {
      allowed: false,
      rule: "generic_secret_assignment",
      reason:
        "Blocked: content appears to contain an API key, secret, or access token assignment",
    };
  }

  if (
    hasAssignedSecret(scanText, ENGLISH_PASSWORD_ASSIGNMENT_PATTERN, {
      minLength: 6,
    }) ||
    hasAssignedSecret(scanText, ENGLISH_ADJACENT_PASSWORD_PATTERN, {
      minLength: 6,
    })
  ) {
    return {
      allowed: false,
      rule: "password_assignment",
      reason: "Blocked: content appears to contain a password assignment",
    };
  }

  if (
    hasAssignedSecret(scanText, VIETNAMESE_PASSWORD_ASSIGNMENT_PATTERN, {
      minLength: 6,
    })
  ) {
    return {
      allowed: false,
      rule: "vietnamese_password_assignment",
      reason: "Blocked: content appears to contain a password assignment",
    };
  }

  return { allowed: true };
}

/**
 * Throws `SecretDetectedError` if `content` matches any Secret Guard rule.
 */
export function assertNoSecret(content: string): void {
  const result = checkSecret(content);
  if (!result.allowed) {
    throw new SecretDetectedError(result.rule, result.reason);
  }
}
