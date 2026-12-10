export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error;
  try {
    const message = (error as { message?: unknown } | null)?.message;
    if (typeof message === "string") return message;
  } catch {}
  return "Unknown error.";
}
