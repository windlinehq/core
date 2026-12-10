export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {}
  return "Unknown error.";
}

export function terminalLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) =>
    `\\u{${character.codePointAt(0)!.toString(16)}}`);
}
