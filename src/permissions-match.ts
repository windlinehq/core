const PERMISSION_NODE_RE = /^(\*|[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\.\*)?)$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const HEX_DIGITS = "0123456789ABCDEF";

function isLiteralSegmentByte(byte: number): boolean {
  return (
    (byte >= 0x30 && byte <= 0x39) ||
    (byte >= 0x41 && byte <= 0x5a) ||
    (byte >= 0x61 && byte <= 0x7a) ||
    byte === 0x2d
  );
}

function parseUpperHexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  return -1;
}

function assertValidUnicode(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new Error("Invalid user id: contains an unpaired Unicode surrogate.");
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error("Invalid user id: contains an unpaired Unicode surrogate.");
    }
  }
}

export function encodeUserIdSegment(userId: string): string {
  if (typeof userId !== "string" || userId.length === 0) {
    throw new Error("User id must be a non-empty string.");
  }
  assertValidUnicode(userId);
  const bytes = utf8Encoder.encode(userId);
  let encoded = "";
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (isLiteralSegmentByte(byte)) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `_${HEX_DIGITS[byte >> 4]}${HEX_DIGITS[byte & 0x0f]}`;
    }
  }
  return encoded;
}

export function decodeUserIdSegment(segment: string): string {
  if (typeof segment !== "string" || segment.length === 0) {
    throw new Error("Encoded user id segment must be a non-empty string.");
  }
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code === 0x5f) {
      if (i + 2 >= segment.length) {
        throw new Error(`Invalid encoded user id segment ${JSON.stringify(segment)}: truncated escape.`);
      }
      const hi = parseUpperHexDigit(segment.charCodeAt(i + 1));
      const lo = parseUpperHexDigit(segment.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) {
        throw new Error(
          `Invalid encoded user id segment ${JSON.stringify(segment)}: escape must use two uppercase hex digits.`,
        );
      }
      const byte = (hi << 4) | lo;
      if (isLiteralSegmentByte(byte)) {
        throw new Error(
          `Non-canonical encoded user id segment ${JSON.stringify(segment)}: literal character must not be escaped.`,
        );
      }
      bytes.push(byte);
      i += 2;
    } else if (isLiteralSegmentByte(code)) {
      bytes.push(code);
    } else {
      throw new Error(`Invalid encoded user id segment ${JSON.stringify(segment)}: unexpected character.`);
    }
  }
  try {
    return utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    throw new Error(`Invalid encoded user id segment ${JSON.stringify(segment)}: invalid UTF-8 sequence.`);
  }
}

export function mintTokenPermissionNode(userId: string): string {
  return `authentication.${encodeUserIdSegment(userId)}.mintToken`;
}

export function isValidPermissionNode(node: string): boolean {
  return typeof node === "string" && PERMISSION_NODE_RE.test(node);
}

export function assertValidPermissionNode(node: string): void {
  if (!isValidPermissionNode(node)) {
    const shown = typeof node === "string" ? JSON.stringify(node) : String(node);
    throw new Error(
      `Invalid permission node ${shown}. Expected "*" or dot-separated segments of [a-zA-Z0-9_-] with an optional trailing ".*".`,
    );
  }
}

export function nodeMatches(pattern: string, target: string): boolean {
  assertValidPermissionNode(pattern);
  assertValidPermissionNode(target);

  if (pattern === "*") {
    return true;
  }

  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1); // keeps trailing dot, e.g. "foo."
    return target.startsWith(prefix);
  }

  return pattern === target;
}

export function nodesOverlap(a: string, b: string): boolean {
  return nodeMatches(a, b) || nodeMatches(b, a);
}

export function evaluatePermission(
  userId: string,
  node: string,
  allows: readonly string[],
  denies: readonly string[],
): boolean {
  assertValidPermissionNode(node);

  if (userId === "root") {
    return true;
  }

  for (const deny of denies) {
    if (nodesOverlap(deny, node)) {
      return false;
    }
  }

  for (const allow of allows) {
    if (nodeMatches(allow, node)) {
      return true;
    }
  }

  return false;
}
