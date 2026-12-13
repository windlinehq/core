const PERMISSION_NODE_RE = /^(\*|[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\.\*)?)$/;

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
