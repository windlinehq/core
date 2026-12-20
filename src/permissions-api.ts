import type {
  AdminActor,
  PermissionCheckBothInput,
  PermissionCheckBothResult,
  PermissionCheckInput,
  PermissionCheckResult,
  PermissionCheckSubject,
  PermissionsHandle,
  TokensHandle,
} from "@windline/sdk";
import { errorMessage } from "./errors";
import { assertValidPermissionNode, evaluatePermission, mintTokenPermissionNode, nodeMatches } from "./permissions-match";
import { ROOT_USER_ID, type PermissionsStore } from "./permissions-store";
import type { TokenManager } from "./tokens";

const { create, defineProperty, freeze, keys } = Object;

export const PERMISSION_NODES = freeze({
  EDIT: "permissions.edit",
  USERS_MANAGE: "users.manage",
  TOKENS_REVOKE: "tokens.revoke",
} as const);

interface HandleOptions {
  store: PermissionsStore;
  tokens: TokenManager;
}

interface PluginOptions extends HandleOptions {
  authProvider?: boolean;
  pluginName: string;
  principal: string;
  checkActive: () => void;
}

interface HostOptions extends HandleOptions {
  checkRunning: () => void;
}

interface ResolvedActor {
  userId: string;
  subset?: readonly string[];
  callerPrincipal?: string;
  authenticatedByToken?: boolean;
  tokenId?: string;
}

function bindHandle<T extends object>(methods: T, check: () => void): T {
  const handle = create(null) as T;
  const table = methods as Record<string, (...args: unknown[]) => unknown>;
  for (const name of keys(table)) {
    const method = table[name];
    const descriptor = {
      __proto__: null,
      enumerable: true,
      value: (...args: unknown[]) => {
        check();
        return method(...args);
      },
    };
    defineProperty(handle, name, descriptor);
  }
  return freeze(handle);
}

// An issuer must cover each allow unless a deny covers the whole pattern.
export function accountAccessNodes(store: PermissionsStore, userId: string): string[] {
  if (userId === ROOT_USER_ID) return ["*"];
  const { allow, deny } = store.getEffectiveLists(userId);
  return allow.filter(node => !deny.some(pattern => nodeMatches(pattern, node)));
}

function createAuthorization(
  { store, tokens }: HandleOptions,
  plugin?: Pick<PluginOptions, "pluginName" | "principal">,
) {
  const pluginName = plugin?.pluginName;
  const principal = plugin?.principal;

  function resolveActor(actor?: AdminActor): ResolvedActor {
    if (actor === undefined) {
      if (principal === undefined) return { userId: ROOT_USER_ID };

      const userId = store.resolvePrincipal(principal);
      if (userId === null) {
        throw new Error(
          `Permission denied. Plugin ${JSON.stringify(pluginName)} is not attached to a user and no actor credentials were provided.`,
        );
      }
      return { userId };
    }

    const token = actor?.token;
    const delegation = actor?.delegation;
    if ((token === undefined) === (delegation === undefined)) {
      throw new Error("Actor credentials require exactly one of token or delegation.");
    }
    if (token !== undefined) {
      const { userId, tokenId } = tokens.verify(token);
      return { userId, tokenId, authenticatedByToken: true };
    }

    if (pluginName === undefined) {
      throw new Error("Delegated administration requires a plugin context.");
    }
    const { verified, tokenId } = tokens.verifyDelegationWithToken(delegation!, { expectedPlugin: pluginName });
    return { userId: verified.userId, tokenId, subset: verified.permissions, callerPrincipal: principal };
  }

  function callerUsers(caller: string | undefined): readonly (string | null)[] {
    if (!caller) return [];
    const attachedUsers = new Set<string | null>([store.resolvePrincipal(caller)]);
    if (caller.startsWith("plugin:")) {
      for (let i = caller.indexOf(":", "plugin:".length); i !== -1; i = caller.indexOf(":", i + 1)) {
        attachedUsers.add(store.resolvePrincipal(caller.slice(0, i)));
      }
    }
    return [...attachedUsers];
  }

  function checkCallerUsers(attachedUsers: readonly (string | null)[], node: string): string | null {
    for (const userId of attachedUsers) {
      if (userId !== null && !store.hasPermission(userId, node)) {
        return "Denied by calling plugin permissions.";
      }
    }
    return null;
  }

  function checkCallerRestriction(caller: string | undefined, node: string): string | null {
    return checkCallerUsers(callerUsers(caller), node);
  }

  function actorHolds(actor: ResolvedActor, node: string): boolean {
    assertValidPermissionNode(node);
    return (
      (actor.subset === undefined || actor.subset.some((pattern) => nodeMatches(pattern, node))) &&
      store.hasPermission(actor.userId, node) &&
      checkCallerRestriction(actor.callerPrincipal, node) === null
    );
  }

  function requireActorPermission(actor: ResolvedActor, node: string, action: string): void {
    if (!actorHolds(actor, node)) {
      throw new Error(`Permission denied for ${action}: missing ${JSON.stringify(node)}.`);
    }
  }

  function requireAccountAccess(actor: ResolvedActor, userId: string, action: string): void {
    // A login or identity attachment gives access to the account's full grants.
    if (userId !== ROOT_USER_ID && userId === actor.userId && !actor.callerPrincipal && !actor.subset) return;
    for (const node of accountAccessNodes(store, userId)) {
      requireActorPermission(actor, node, action);
    }
  }

  type CheckSubject = Omit<PermissionCheckInput, "permission">;
  type CheckRunner = (permission: string) => PermissionCheckResult;
  type PermissionReader = (userId: string, permission: string) => boolean;

  function prepareCheck(subject: CheckSubject, permissionReader?: PermissionReader): CheckRunner {
    const { delegation, token, principal: targetPrincipal, userId, caller } = subject;
    if ([token, delegation, targetPrincipal].filter((value) => value !== undefined).length > 1) {
      const denied = freeze({ allowed: false, reason: "Conflicting permission check credentials." });
      return () => denied;
    }
    if (caller !== undefined && (typeof caller !== "string" || !caller.trim())) {
      const denied = freeze({ allowed: false, reason: "Invalid caller." });
      return () => denied;
    }

    function userChecker(targetUserId: string, targetCaller?: string): CheckRunner {
      const attachedUsers = callerUsers(targetCaller);
      return (permission) => {
        const hasPermission = permissionReader
          ? permissionReader(targetUserId, permission)
          : store.hasPermission(targetUserId, permission);
        if (!hasPermission) {
          return freeze({ allowed: false, userId: targetUserId, reason: "Denied by user permissions." });
        }
        const reason = permissionReader
          ? attachedUsers.some((id) => id !== null && !permissionReader(id, permission))
            ? "Denied by calling plugin permissions."
            : null
          : checkCallerUsers(attachedUsers, permission);
        return reason === null
          ? freeze({ allowed: true, userId: targetUserId })
          : freeze({ allowed: false, userId: targetUserId, reason });
      }
    }

    if (delegation !== undefined) {
      if (caller === undefined && pluginName === undefined) {
        const denied = freeze({ allowed: false, reason: "Delegation requires a caller." });
        return () => denied;
      }
      const verifyOptions = caller !== undefined ? { expectedCaller: caller } : { expectedPlugin: pluginName };
      let verified;
      try {
        verified = tokens.verifyDelegation(delegation, verifyOptions);
      } catch (error) {
        const denied = freeze({ allowed: false, reason: errorMessage(error) });
        return () => denied;
      }
      if (userId !== undefined && verified.userId !== userId) {
        const denied = freeze({ allowed: false, reason: "Delegation user does not match requested userId." });
        return () => denied;
      }
      const checkUser = userChecker(verified.userId, caller ?? principal);
      const subset = verified.permissions;
      if (subset !== undefined) {
        return (permission) => {
          if (!subset.some((pattern) => nodeMatches(pattern, permission))) {
            return freeze({
              allowed: false,
              userId: verified.userId,
              reason: "Permission is outside the delegation subset.",
            });
          }
          return checkUser(permission);
        };
      }
      return checkUser;
    }

    if (token !== undefined) {
      let verified;
      try {
        verified = tokens.verify(token);
      } catch (error) {
        const denied = freeze({ allowed: false, reason: errorMessage(error) });
        return () => denied;
      }
      if (userId !== undefined && verified.userId !== userId) {
        const denied = freeze({ allowed: false, reason: "Token user does not match requested userId." });
        return () => denied;
      }
      return userChecker(verified.userId, caller ?? principal);
    }

    if (targetPrincipal !== undefined) {
      const attachedUserId = store.resolvePrincipal(targetPrincipal);
      if (!attachedUserId) {
        const denied = freeze({ allowed: false, reason: "Principal is not attached to any user." });
        return () => denied;
      }
      if (userId !== undefined && attachedUserId !== userId) {
        const denied = freeze({ allowed: false, reason: "Principal user does not match requested userId." });
        return () => denied;
      }
      const checkPrincipal = userChecker(attachedUserId, targetPrincipal);
      if (caller === undefined) return checkPrincipal;
      const checkCaller = userChecker(attachedUserId, caller);
      return (permission) => {
        const result = checkPrincipal(permission);
        return result.allowed ? checkCaller(permission) : result;
      };
    }

    if (userId !== undefined) {
      if (!store.getUser(userId)) {
        const denied = freeze({ allowed: false, reason: "User does not exist." });
        return () => denied;
      }
      return userChecker(userId, caller);
    }

    throw new Error("Permission check requires one of delegation, token, principal, or userId.");
  }

  function check(input: PermissionCheckInput): PermissionCheckResult {
    assertValidPermissionNode(input.permission);
    const { permission, ...subject } = input;
    return prepareCheck(subject)(permission);
  }

  function subjectToCheckSubject(subject: PermissionCheckSubject): CheckSubject {
    return {
      userId: subject.userId,
      principal: subject.principal,
      token: subject.token,
      delegation: subject.delegation,
      caller: subject.caller,
    };
  }

  function assertSubjectObject(subject: unknown, slot: "first" | "second"): asserts subject is PermissionCheckSubject {
    if (typeof subject !== "object" || subject === null || Array.isArray(subject)) {
      throw new Error(`Permission check requires a valid ${slot} subject object.`);
    }
  }

  function checkBoth(input: PermissionCheckBothInput): PermissionCheckBothResult {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      throw new Error("Permission check input must be an object.");
    }
    const { permissions, first, second } = input;
    if (!Array.isArray(permissions) || permissions.length === 0) {
      throw new Error("Permission check requires a non-empty permissions array.");
    }
    const nodes: string[] = [];
    for (let i = 0; i < permissions.length; i++) {
      const node = permissions[i];
      assertValidPermissionNode(node);
      nodes.push(node);
    }
    assertSubjectObject(first, "first");
    assertSubjectObject(second, "second");

    let resolvedUserIds: readonly [string, string] | undefined;
    const snapshots = new Map<string, { exists: boolean; allow: string[]; deny: string[] }>();
    const permissionReader: PermissionReader = (userId, node) => {
      let snapshot = snapshots.get(userId);
      if (!snapshot) {
        const exists = store.getUser(userId) !== null;
        const lists = exists && userId !== ROOT_USER_ID
          ? store.getEffectiveLists(userId)
          : { allow: [], deny: [] };
        snapshot = { exists, allow: lists.allow, deny: lists.deny };
        snapshots.set(userId, snapshot);
      }
      return snapshot.exists && evaluatePermission(userId, node, snapshot.allow, snapshot.deny);
    };
    let firstCheck: CheckRunner | undefined;
    let secondCheck: CheckRunner | undefined;

    for (let i = 0; i < nodes.length; i++) {
      const permission = nodes[i];
      firstCheck ??= prepareCheck(subjectToCheckSubject(first), permissionReader);
      const firstResult = firstCheck(permission);
      secondCheck ??= prepareCheck(subjectToCheckSubject(second), permissionReader);
      const secondResult = secondCheck(permission);

      if (!firstResult.allowed && firstResult.userId === undefined) {
        return freeze({ allowed: false, reason: firstResult.reason });
      }
      if (!secondResult.allowed && secondResult.userId === undefined) {
        return freeze({ allowed: false, reason: secondResult.reason });
      }

      const userIds = resolvedUserIds ?? freeze([firstResult.userId!, secondResult.userId!] as const);
      resolvedUserIds = userIds;

      if (!firstResult.allowed) {
        return freeze({
          allowed: false,
          reason: firstResult.reason,
          userIds,
          deniedUserId: firstResult.userId,
          deniedPermission: permission,
        });
      }
      if (!secondResult.allowed) {
        return freeze({
          allowed: false,
          reason: secondResult.reason,
          userIds,
          deniedUserId: secondResult.userId,
          deniedPermission: permission,
        });
      }
    }

    return freeze({ allowed: true, userIds: resolvedUserIds! });
  }

  return { resolveActor, requireActorPermission, requireAccountAccess, check, checkBoth };
}

function createPermissionsHandle(
  options: HandleOptions,
  checkState: () => void,
  plugin?: PluginOptions,
): PermissionsHandle {
  const { store } = options;
  const { resolveActor, requireActorPermission, requireAccountAccess, check, checkBoth } = createAuthorization(options, plugin);
  const { EDIT, USERS_MANAGE } = PERMISSION_NODES;

  function authorize(actor: AdminActor | undefined, node: string, action: string): ResolvedActor {
    const resolved = resolveActor(actor);
    requireActorPermission(resolved, node, action);
    return resolved;
  }

  function authorizeNodeEdit(
    actor: AdminActor | undefined,
    node: string,
    action: string,
    expandsPermissions: boolean,
  ): void {
    assertValidPermissionNode(node);
    const resolved = authorize(actor, EDIT, action);
    if (expandsPermissions) requireActorPermission(resolved, node, action);
  }

  return bindHandle<PermissionsHandle>({
    check,
    checkBoth,
    mintTokenNode: (userId) => mintTokenPermissionNode(userId),
    getUser: (userId) => store.getUser(userId),
    listUsers: () => store.listUsers(),
    getGroup: (groupId) => store.getGroup(groupId),
    listGroups: () => store.listGroups(),
    getUserGroups: (userId) => store.getUserGroups(userId),
    resolvePrincipal: (principal) => store.resolvePrincipal(principal),
    resolveAuthAttachment: (provider, externalId) => store.resolveAuthAttachment(provider, externalId),
    listAuthAttachments: (userId) => store.listAuthAttachments(userId),
    getUserPermissions: (userId) => store.getUserPermissions(userId),
    getGroupPermissions: (groupId) => store.getGroupPermissions(groupId),

    createUser(userId, options) {
      authorize(options?.actor, USERS_MANAGE, "creating a user");
      return store.createUser(userId, options?.displayName);
    },
    deleteUser(userId, actor) {
      authorize(actor, USERS_MANAGE, "deleting a user");
      return store.deleteUser(userId);
    },
    attachPrincipal(principal, userId, actor) {
      const action = "attaching a principal";
      requireAccountAccess(authorize(actor, USERS_MANAGE, action), userId, action);
      store.attachPrincipal(principal, userId);
    },
    detachPrincipal(principal, actor) {
      authorize(actor, USERS_MANAGE, "detaching a principal");
      return store.detachPrincipal(principal);
    },
    attachAuth(userId, provider, externalId, actor) {
      const action = "attaching an auth identity";
      requireAccountAccess(authorize(actor, USERS_MANAGE, action), userId, action);
      return store.attachAuth(userId, provider, externalId);
    },
    detachAuth(provider, externalId, actor) {
      authorize(actor, USERS_MANAGE, "detaching an auth identity");
      return store.detachAuth(provider, externalId);
    },
    createGroup(groupId, options) {
      authorize(options?.actor, EDIT, "creating a group");
      return store.createGroup(groupId, options?.displayName);
    },
    deleteGroup(groupId, actor) {
      const action = "deleting a group";
      const resolved = authorize(actor, EDIT, action);
      if (store.getGroup(groupId) && store.getGroupMembers(groupId).length > 0) {
        for (const node of store.getGroupPermissions(groupId).deny) {
          requireActorPermission(resolved, node, action);
        }
      }
      return store.deleteGroup(groupId);
    },
    addUserToGroup(userId, groupId, actor) {
      const action = "adding a user to a group";
      const resolved = authorize(actor, EDIT, action);
      if (!store.getUser(userId)) {
        throw new Error(`User ${JSON.stringify(userId)} does not exist.`);
      }
      if (!store.getGroup(groupId)) {
        throw new Error(`Group ${JSON.stringify(groupId)} does not exist.`);
      }
      for (const node of store.getGroupPermissions(groupId).allow) {
        requireActorPermission(resolved, node, action);
      }
      store.addUserToGroup(userId, groupId);
    },
    removeUserFromGroup(userId, groupId, actor) {
      const action = "removing a user from a group";
      const resolved = authorize(actor, EDIT, action);
      for (const node of store.getGroupPermissions(groupId).deny) {
        requireActorPermission(resolved, node, action);
      }
      store.removeUserFromGroup(userId, groupId);
    },
    grantUserPermission(userId, node, actor) {
      authorizeNodeEdit(actor, node, "granting a user permission", true);
      store.grantUserPermission(userId, node);
    },
    revokeUserPermission(userId, node, actor) {
      authorizeNodeEdit(actor, node, "revoking a user permission", false);
      store.revokeUserPermission(userId, node);
    },
    denyUserPermission(userId, node, actor) {
      authorizeNodeEdit(actor, node, "denying a user permission", false);
      store.denyUserPermission(userId, node);
    },
    removeUserDeny(userId, node, actor) {
      authorizeNodeEdit(actor, node, "removing a user deny", true);
      store.removeUserDeny(userId, node);
    },
    grantGroupPermission(groupId, node, actor) {
      authorizeNodeEdit(actor, node, "granting a group permission", true);
      store.grantGroupPermission(groupId, node);
    },
    revokeGroupPermission(groupId, node, actor) {
      authorizeNodeEdit(actor, node, "revoking a group permission", false);
      store.revokeGroupPermission(groupId, node);
    },
    denyGroupPermission(groupId, node, actor) {
      authorizeNodeEdit(actor, node, "denying a group permission", false);
      store.denyGroupPermission(groupId, node);
    },
    removeGroupDeny(groupId, node, actor) {
      authorizeNodeEdit(actor, node, "removing a group deny", true);
      store.removeGroupDeny(groupId, node);
    },
  }, checkState);
}

function createTokensHandle(
  options: HandleOptions,
  checkState: () => void,
  plugin?: PluginOptions,
): TokensHandle {
  const { tokens } = options;
  const { resolveActor, requireActorPermission, requireAccountAccess } = createAuthorization(options, plugin);
  const { TOKENS_REVOKE } = PERMISSION_NODES;
  const pluginName = plugin?.pluginName;

  const authProvider = plugin?.authProvider ? plugin.pluginName : undefined;
  return bindHandle<TokensHandle>({
    mint(input) {
      const { actor, userId, ttlMs, label, externalId } = input;
      const resolved = resolveActor(actor);
      requireActorPermission(resolved, mintTokenPermissionNode(userId), "minting a token");
      requireAccountAccess(resolved, userId, "minting a token");
      if (externalId !== undefined && !authProvider) {
        throw new Error("Only an auth@1 provider can supply an externalId.");
      }
      return tokens.mint({ userId, ttlMs, label }, {
        provider: authProvider,
        externalId,
        parentTokenId: resolved.userId === userId ? resolved.tokenId : undefined,
      });
    },
    verify: (token) => tokens.verify(token),
    revoke(tokenOrId, actor) {
      const resolved = resolveActor(actor);
      if (resolved.authenticatedByToken && tokens.findTokenOwner(tokenOrId)?.userId === resolved.userId) {
        return tokens.revoke(tokenOrId);
      }
      requireActorPermission(resolved, TOKENS_REVOKE, "revoking a token");
      return tokens.revoke(tokenOrId);
    },
    revokeProviderTokens({ userId, provider, externalId, actor }) {
      // An auth provider may end its own logins (e.g. password reset) without global revoke rights.
      if (actor !== undefined || !authProvider || provider !== authProvider) {
        const resolved = resolveActor(actor);
        if (!resolved.authenticatedByToken || resolved.userId !== userId) {
          requireActorPermission(resolved, TOKENS_REVOKE, "revoking provider tokens");
        }
      }
      return tokens.revokeProviderTokens(userId, provider, externalId);
    },
    signDelegation: (input) => tokens.signDelegation(input),
    verifyDelegation(delegation, options) {
      if (pluginName !== undefined && (options?.requireCallerMatch ||
          (options?.expectedCaller === undefined && options?.expectedPlugin === undefined))) {
        if (options?.expectedPlugin !== undefined && options.expectedPlugin !== pluginName) {
          throw new Error("Delegation plugin mismatch with the calling plugin.");
        }
        return tokens.verifyDelegation(delegation, { ...options, expectedPlugin: pluginName });
      }
      return tokens.verifyDelegation(delegation, options);
    },
    revokeDelegation(delegationOrId, actor) {
      const inspected = tokens.inspectDelegationUnverifiedOwner(delegationOrId);
      const delegationId = inspected?.delegationId ?? delegationOrId;
      const resolved = resolveActor(actor);
      if (!(resolved.authenticatedByToken && inspected?.userId === resolved.userId)) {
        requireActorPermission(resolved, TOKENS_REVOKE, "revoking a delegation");
      }
      // A bare ID has no known owner. Its revocation must outlast the administrator.
      return tokens.revokeDelegation(delegationId, inspected?.userId ?? ROOT_USER_ID);
    },
  }, checkState);
}

export function createPluginPermissionsHandle(options: PluginOptions): PermissionsHandle {
  return createPermissionsHandle(options, options.checkActive, options);
}

export function createPluginTokensHandle(options: PluginOptions): TokensHandle {
  return createTokensHandle(options, options.checkActive, options);
}

export function createHostPermissionsHandle(options: HostOptions): PermissionsHandle {
  return createPermissionsHandle(options, options.checkRunning);
}

export function createHostTokensHandle(options: HostOptions): TokensHandle {
  return createTokensHandle(options, options.checkRunning);
}
