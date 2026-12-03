export type UnexpectedErrorSink = (line: string) => void;

/**
 * Formats an unexpected error for stderr logging using ONLY its name and
 * optional error code — never message, stack trace, memory content, or tokens.
 */
export function formatSafeUnexpectedError(err: unknown): string {
  if (err instanceof Error) {
    const safeName = err.name.replace(/[\r\n]/g, "").slice(0, 64) || "Error";
    const rawCode = (err as { code?: unknown }).code;
    const hasCode = typeof rawCode === "string" || typeof rawCode === "number";
    const safeCode = hasCode
      ? String(rawCode).replace(/[\r\n\s]/g, "").slice(0, 64)
      : "";
    return safeCode.length > 0
      ? `[ownbrain] Unexpected error: name=${safeName} code=${safeCode}\n`
      : `[ownbrain] Unexpected error: name=${safeName}\n`;
  }
  return "[ownbrain] Unexpected error: name=UnknownError\n";
}

function writeDefaultStderr(line: string): void {
  const proc = (globalThis as { process?: { stderr?: { write?: (s: string) => void } } }).process;
  if (proc?.stderr?.write) {
    proc.stderr.write(line);
  }
}

export function logUnexpectedError(
  err: unknown,
  sink?: UnexpectedErrorSink,
): void {
  const line = formatSafeUnexpectedError(err);
  if (sink) {
    sink(line);
  } else {
    writeDefaultStderr(line);
  }
}
