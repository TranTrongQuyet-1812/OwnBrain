import { formatMessage, type Messages } from "../i18n/index.js";
import type { CliIo } from "./token.js";

export function extractUnknownOption(message: string): string | null {
  const match = /Unknown option ['"]([^'"]+)['"]/i.exec(message);
  return match?.[1] ?? null;
}

export function extractMissingOptionArg(message: string): string | null {
  const match = /Option ['"]([^'"]+)['"].*requires an argument/i.exec(message);
  return match?.[1] ?? null;
}

/**
 * Formats and writes a localized `node:util` `parseArgs` error to `io.stderr`.
 */
export function reportParseArgsError(
  err: unknown,
  io: CliIo,
  messages: Messages,
): void {
  const raw = err instanceof Error ? err.message : "Invalid arguments";
  const unknown = extractUnknownOption(raw);
  const missing = extractMissingOptionArg(raw);
  if (unknown) {
    io.stderr(`${formatMessage(messages.unknownOption, { option: unknown })}\n`);
  } else if (missing) {
    io.stderr(
      `${formatMessage(messages.missingRequiredOption, { option: missing })}\n`,
    );
  } else {
    io.stderr(`${formatMessage(messages.invalidArguments, { detail: raw })}\n`);
  }
}
