const PERMISSION_NODE_RE = /^(\*|[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*(?:\.\*)?)$/;
const PERMISSION_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/;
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

function assertValidUnicode(value: string, label: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new Error(`Invalid ${label}: contains an unpaired Unicode surrogate.`);
      }
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(`Invalid ${label}: contains an unpaired Unicode surrogate.`);
    }
  }
}

function assertValidSegment(value: string, label: string): string {
  if (typeof value !== "string" || !PERMISSION_SEGMENT_RE.test(value)) {
    const shown = typeof value === "string" ? JSON.stringify(value) : String(value);
    throw new Error(`Invalid ${label} ${shown}: expected [a-zA-Z0-9_-]+.`);
  }
  return value;
}

/**
 * Canonically encodes an identifier into a single permission node segment.
 * ASCII letters, digits, and hyphen stay literal; every other UTF-8 byte
 * (including underscore) becomes underscore followed by two uppercase hex digits.
 */
export function encodePermissionSegment(value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Permission segment identifier must be a non-empty string.");
  }
  assertValidUnicode(value, "permission segment identifier");
  const bytes = utf8Encoder.encode(value);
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

/** Reverses encodePermissionSegment, rejecting non-canonical or malformed escapes. */
export function decodePermissionSegment(segment: string): string {
  if (typeof segment !== "string" || segment.length === 0) {
    throw new Error("Encoded permission segment must be a non-empty string.");
  }
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code === 0x5f) {
      if (i + 2 >= segment.length) {
        throw new Error(`Invalid encoded permission segment ${JSON.stringify(segment)}: truncated escape.`);
      }
      const hi = parseUpperHexDigit(segment.charCodeAt(i + 1));
      const lo = parseUpperHexDigit(segment.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) {
        throw new Error(
          `Invalid encoded permission segment ${JSON.stringify(segment)}: escape must use two uppercase hex digits.`,
        );
      }
      const byte = (hi << 4) | lo;
      if (isLiteralSegmentByte(byte)) {
        throw new Error(
          `Non-canonical encoded permission segment ${JSON.stringify(segment)}: literal character must not be escaped.`,
        );
      }
      bytes.push(byte);
      i += 2;
    } else if (isLiteralSegmentByte(code)) {
      bytes.push(code);
    } else {
      throw new Error(`Invalid encoded permission segment ${JSON.stringify(segment)}: unexpected character.`);
    }
  }
  try {
    return utf8Decoder.decode(new Uint8Array(bytes));
  } catch {
    throw new Error(`Invalid encoded permission segment ${JSON.stringify(segment)}: invalid UTF-8 sequence.`);
  }
}

/** Alias matching core's encodeUserIdSegment helper. */
export const encodeUserIdSegment = encodePermissionSegment;

/** Alias matching core's decodeUserIdSegment helper. */
export const decodeUserIdSegment = decodePermissionSegment;

/** Checks whether a string is a valid Windline permission node. */
export function isValidPermissionNode(node: string): boolean {
  return typeof node === "string" && PERMISSION_NODE_RE.test(node);
}

/** Throws if a string is not a valid Windline permission node. */
export function assertValidPermissionNode(node: string): void {
  if (!isValidPermissionNode(node)) {
    const shown = typeof node === "string" ? JSON.stringify(node) : String(node);
    throw new Error(
      `Invalid permission node ${shown}. Expected "*" or dot-separated segments of [a-zA-Z0-9_-] with an optional trailing ".*".`,
    );
  }
}

/** Builds the per-user token-minting permission node authentication.<encodedUserId>.mintToken. */
export function mintTokenPermissionNode(userId: string): string {
  return `authentication.${encodeUserIdSegment(userId)}.mintToken`;
}

export type SecretPermissionOperation = "write" | "read" | "list" | "delete" | "rotate";

export const SECRET_PERMISSION_OPERATIONS = Object.freeze([
  "write",
  "read",
  "list",
  "delete",
  "rotate",
] as const);

const SECRET_OP_SET = new Set<string>(SECRET_PERMISSION_OPERATIONS);

function assertSecretOperation(op: SecretPermissionOperation): SecretPermissionOperation {
  if (typeof op !== "string" || !SECRET_OP_SET.has(op)) {
    throw new Error(
      `Invalid secret permission operation ${JSON.stringify(op)}: expected one of ${SECRET_PERMISSION_OPERATIONS.join(", ")}.`,
    );
  }
  return op;
}

export const corePermissions = Object.freeze({
  wildcard: "*",
  permissionsEdit: "permissions.edit",
  usersManage: "users.manage",
  tokensRevoke: "tokens.revoke",
  authenticationAll: "authentication.*",
  mintToken: mintTokenPermissionNode,
} as const);

export const authPermissions = Object.freeze({
  all: "authentication.*",
  mintToken: mintTokenPermissionNode,
  usersManage: "users.manage",
} as const);

export const agentPermissions = Object.freeze({
  all: "agent.*",
  projectsRead: "agent.projects.read",
  projectsWrite: "agent.projects.write",
  sessionsAll: "agent.sessions.*",
  sessionsCreate: "agent.sessions.create",
  triggersExecute: "agent.triggers.execute",
  subagentsSpawn: "agent.subagents.spawn",
  messagesSearch: "agent.messages.search",
  sessionRead(sessionId: string): string {
    return `agent.sessions.${assertValidSegment(sessionId, "sessionId")}.read`;
  },
  sessionWrite(sessionId: string): string {
    return `agent.sessions.${assertValidSegment(sessionId, "sessionId")}.write`;
  },
  sessionAll(sessionId: string): string {
    return `agent.sessions.${assertValidSegment(sessionId, "sessionId")}.*`;
  },
} as const);

export const contextPermissions = Object.freeze({
  all: "context.*",
  promptRead: "context.prompt.read",
  skillsRead: "context.skills.read",
  entriesWrite: "context.entries.write",
  decoratorsWrite: "context.decorators.write",
  transformsWrite: "context.transforms.write",
} as const);

export const inferencePermissions = Object.freeze({
  all: "inference.*",
  modelsRead: "inference.models.read",
  run: "inference.run",
  nativeToolsUse: "inference.native_tools.use",
  providersAll: "inference.providers.*",
  providerRun(provider: string): string {
    return `inference.providers.${encodePermissionSegment(provider)}.run`;
  },
} as const);

export type SecretPermissionScope =
  | { kind: "plugin"; plugin: string }
  | { kind: "user"; userId: string }
  | { kind: "plugin_user"; plugin: string; userId: string };

export const secretPermissions = Object.freeze({
  all: "secret.*",
  plugin(plugin: string, op: SecretPermissionOperation): string {
    return `secret.plugin.${encodePermissionSegment(plugin)}.${assertSecretOperation(op)}`;
  },
  pluginAll(plugin: string): string {
    return `secret.plugin.${encodePermissionSegment(plugin)}.*`;
  },
  user(userId: string, op: SecretPermissionOperation): string {
    return `secret.user.${encodeUserIdSegment(userId)}.${assertSecretOperation(op)}`;
  },
  userAll(userId: string): string {
    return `secret.user.${encodeUserIdSegment(userId)}.*`;
  },
  pluginUser(plugin: string, userId: string, op: SecretPermissionOperation): string {
    return `secret.plugin_user.${encodePermissionSegment(plugin)}.${encodeUserIdSegment(userId)}.${assertSecretOperation(op)}`;
  },
  pluginUserAll(plugin: string, userId: string): string {
    return `secret.plugin_user.${encodePermissionSegment(plugin)}.${encodeUserIdSegment(userId)}.*`;
  },
  forScope(scope: SecretPermissionScope, op: SecretPermissionOperation): string {
    const validatedOp = assertSecretOperation(op);
    switch (scope.kind) {
      case "plugin":
        return `secret.plugin.${encodePermissionSegment(scope.plugin)}.${validatedOp}`;
      case "user":
        return `secret.user.${encodeUserIdSegment(scope.userId)}.${validatedOp}`;
      case "plugin_user":
        return `secret.plugin_user.${encodePermissionSegment(scope.plugin)}.${encodeUserIdSegment(scope.userId)}.${validatedOp}`;
      default: {
        const exhaustive: never = scope;
        throw new Error(`Unsupported secret scope: ${JSON.stringify(exhaustive)}`);
      }
    }
  },
} as const);

export const toolsPermissions = Object.freeze({
  all: "tools.*",
  runsRead: "tools.runs.read",
  runsManage: "tools.runs.manage",
  manage: "tools.manage",
} as const);

export const triggersPermissions = Object.freeze({
  all: "triggers.*",
  create: "triggers.create",
  read: "triggers.read",
  manage: "triggers.manage",
  fire: "triggers.fire",
  externalDeliver: "triggers.external.deliver",
} as const);

export const configPermissions = Object.freeze({
  all: "config.*",
  pluginsAll(plugin: string): string {
    return `config.plugins.${encodePermissionSegment(plugin)}.*`;
  },
  read(plugin: string): string {
    return `config.plugins.${encodePermissionSegment(plugin)}.read`;
  },
  write(plugin: string): string {
    return `config.plugins.${encodePermissionSegment(plugin)}.write`;
  },
  override(plugin: string): string {
    return `config.plugins.${encodePermissionSegment(plugin)}.override`;
  },
  action(plugin: string, actionId: string): string {
    return `config.plugins.${encodePermissionSegment(plugin)}.action.${encodePermissionSegment(actionId)}`;
  },
} as const);

export const permissions = Object.freeze({
  core: corePermissions,
  auth: authPermissions,
  agent: agentPermissions,
  context: contextPermissions,
  inference: inferencePermissions,
  secret: secretPermissions,
  tools: toolsPermissions,
  triggers: triggersPermissions,
  config: configPermissions,
} as const);
