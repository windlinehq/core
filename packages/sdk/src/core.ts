import type { ConfigExtension, ConfigHandle, ConfigPatch } from "./config.js";
import type { EventScopeRef, ScopeRef } from "./catalog.js";
import type { PluginCliHost } from "./cli.js";

export type JsonSchema = Record<string, unknown>;

export interface CallInfo {
  readonly caller: string;
}

export type ScopeImplementation = Record<string, (call: CallInfo, ...args: never[]) => unknown>;

export interface ScopeHandle {
  readonly call: (method: string, ...args: unknown[]) => Promise<unknown>;
  readonly as: (suffix: string) => ScopeHandle;
}

export interface ScopesHandle {
  readonly providers: (ref: ScopeRef) => string[];
  readonly call: (ref: ScopeRef, providerName: string, method: string, ...args: unknown[]) => Promise<unknown>;
  readonly as: (suffix: string) => ScopesHandle;
}

export interface EventEnvelope<Data = unknown, Scope extends EventScopeRef = EventScopeRef> {
  readonly scope: Scope;
  readonly event: string;
  readonly emitter: string;
  readonly data: Data;
}

export interface EmitOptions {
  readonly schema?: JsonSchema;
  readonly editableFields?: readonly string[];
}

export interface EventCancel {
  readonly by: string;
  readonly reason?: string;
}

export interface EventHookError {
  readonly by: string;
  readonly message: string;
}

export interface EventEnd {
  readonly envelope: EventEnvelope;
  readonly cancelled: boolean;
  readonly cancels: readonly EventCancel[];
  readonly result?: unknown;
  readonly runError?: string;
}

export interface EmitResult<Result = unknown> {
  readonly cancelled: boolean;
  readonly cancels: readonly EventCancel[];
  readonly result: Result | undefined;
  readonly errors: readonly EventHookError[];
}

export type CheckHookDecision = void | { cancel: true; reason?: string };

export interface EventHooks {
  edit?: (envelope: EventEnvelope) => void | Promise<void>;
  check?: (envelope: EventEnvelope) => CheckHookDecision | Promise<CheckHookDecision>;
  pre?: (envelope: EventEnvelope) => CheckHookDecision | Promise<CheckHookDecision>;
  end?: (end: EventEnd) => void | Promise<void>;
}

export type LifecycleSeverity = "fatal" | "minor";

export interface PluginLifecycleEvent {
  readonly plugin: string;
  readonly scopes: readonly ScopeRef[];
  readonly severity: LifecycleSeverity;
  readonly reason: string;
}

export interface PluginLoadEvent {
  readonly plugin: string;
  readonly scopes: readonly ScopeRef[];
}

export interface PluginPostLoadEvent {
  readonly plugins: readonly string[];
  readonly failed: readonly string[];
}

export interface CoreEventPayloadMap {
  readonly PluginKIA: PluginLifecycleEvent;
  readonly PluginMIA: PluginLifecycleEvent;
  readonly PluginUnloaded: PluginLifecycleEvent;
  readonly PluginPreLoad: PluginLoadEvent;
  readonly PluginLoaded: PluginLoadEvent;
  readonly PluginPostLoad: PluginPostLoadEvent;
}

export type CoreEventName = keyof CoreEventPayloadMap;

export interface AdminActor {
  readonly token?: string;
  readonly delegation?: string;
}

export interface CoreUser {
  readonly id: string;
  readonly displayName: string | null;
  readonly createdAt: number;
}

export interface CoreGroup {
  readonly id: string;
  readonly displayName: string | null;
  readonly createdAt: number;
}

export interface AuthAttachment {
  readonly userId: string;
  readonly provider: string;
  readonly externalId: string;
  readonly createdAt: number;
}

export interface PermissionLists {
  readonly allow: readonly string[];
  readonly deny: readonly string[];
}

export interface PermissionCheckSubject {
  readonly userId?: string;
  readonly principal?: string;
  readonly token?: string;
  readonly delegation?: string;
  readonly caller?: string;
}

export interface PermissionCheckInput extends PermissionCheckSubject {
  readonly permission: string;
}

export interface PermissionCheckResult {
  readonly allowed: boolean;
  readonly userId?: string;
  readonly reason?: string;
}

export interface PermissionCheckBothInput {
  readonly permissions: readonly string[];
  readonly first: PermissionCheckSubject;
  readonly second: PermissionCheckSubject;
}

export interface PermissionCheckBothResult {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly userIds?: readonly [string, string];
  readonly deniedUserId?: string;
  readonly deniedPermission?: string;
}

export interface PermissionsHandle {
  readonly check: (input: PermissionCheckInput) => PermissionCheckResult;
  readonly checkBoth: (input: PermissionCheckBothInput) => PermissionCheckBothResult;
  readonly mintTokenNode: (userId: string) => string;
  readonly getUser: (userId: string) => CoreUser | null;
  readonly listUsers: () => CoreUser[];
  readonly createUser: (userId: string, options?: { displayName?: string; actor?: AdminActor }) => CoreUser;
  readonly deleteUser: (userId: string, actor?: AdminActor) => boolean;
  readonly getGroup: (groupId: string) => CoreGroup | null;
  readonly listGroups: () => CoreGroup[];
  readonly createGroup: (groupId: string, options?: { displayName?: string; actor?: AdminActor }) => CoreGroup;
  readonly deleteGroup: (groupId: string, actor?: AdminActor) => boolean;
  readonly addUserToGroup: (userId: string, groupId: string, actor?: AdminActor) => void;
  readonly removeUserFromGroup: (userId: string, groupId: string, actor?: AdminActor) => void;
  readonly getUserGroups: (userId: string) => string[];
  readonly attachPrincipal: (principal: string, userId: string, actor?: AdminActor) => void;
  readonly detachPrincipal: (principal: string, actor?: AdminActor) => boolean;
  readonly resolvePrincipal: (principal: string) => string | null;
  readonly attachAuth: (userId: string, provider: string, externalId: string, actor?: AdminActor) => AuthAttachment;
  readonly detachAuth: (provider: string, externalId: string, actor?: AdminActor) => boolean;
  readonly resolveAuthAttachment: (provider: string, externalId: string) => string | null;
  readonly listAuthAttachments: (userId: string) => AuthAttachment[];
  readonly getUserPermissions: (userId: string) => PermissionLists;
  readonly getGroupPermissions: (groupId: string) => PermissionLists;
  readonly grantUserPermission: (userId: string, node: string, actor?: AdminActor) => void;
  readonly revokeUserPermission: (userId: string, node: string, actor?: AdminActor) => void;
  readonly denyUserPermission: (userId: string, node: string, actor?: AdminActor) => void;
  readonly removeUserDeny: (userId: string, node: string, actor?: AdminActor) => void;
  readonly grantGroupPermission: (groupId: string, node: string, actor?: AdminActor) => void;
  readonly revokeGroupPermission: (groupId: string, node: string, actor?: AdminActor) => void;
  readonly denyGroupPermission: (groupId: string, node: string, actor?: AdminActor) => void;
  readonly removeGroupDeny: (groupId: string, node: string, actor?: AdminActor) => void;
}

export interface MintTokenInput {
  /** For auth@1 providers, the verified identity attached to this user. Required if ambiguous. */
  readonly externalId?: string;
  readonly userId: string;
  readonly ttlMs?: number;
  readonly label?: string;
  readonly actor?: AdminActor;
}

export interface RevokeProviderTokensInput {
  readonly userId: string;
  /** Canonical auth plugin name. */
  readonly provider: string;
  /** Omit to revoke all logins through this provider for this user. */
  readonly externalId?: string;
  readonly actor?: AdminActor;
}

export interface MintedToken {
  readonly tokenId: string;
  readonly token: string;
  readonly userId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface VerifiedToken {
  readonly tokenId: string;
  readonly userId: string;
  readonly expiresAt: number | null;
}

export interface SignDelegationInput {
  readonly token: string;
  readonly plugin: string;
  readonly permissions?: readonly string[];
  readonly ttlMs?: number;
}

export interface SignedDelegation {
  readonly id: string;
  readonly delegation: string;
  readonly userId: string;
  readonly plugin: string;
  readonly permissions?: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface VerifyDelegationOptions {
  readonly expectedCaller?: string;
  readonly expectedPlugin?: string;
  readonly requireCallerMatch?: boolean;
}

export interface VerifiedDelegation {
  readonly id: string;
  readonly userId: string;
  readonly plugin: string;
  readonly permissions?: readonly string[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface TokensHandle {
  readonly mint: (input: MintTokenInput) => MintedToken;
  readonly verify: (token: string) => VerifiedToken;
  readonly revoke: (tokenOrId: string, actor?: AdminActor) => boolean;
  /** Revoke matching tokens without detaching any identities. Returns the number newly revoked. */
  readonly revokeProviderTokens: (input: RevokeProviderTokensInput) => number;
  readonly signDelegation: (input: SignDelegationInput) => SignedDelegation;
  readonly verifyDelegation: (delegation: string, options?: VerifyDelegationOptions) => VerifiedDelegation;
  readonly revokeDelegation: (delegationId: string, actor?: AdminActor) => boolean;
}

/** An inline image. Render in image context only, never as inline SVG markup. */
export interface IconData {
  readonly mimeType: "image/svg+xml" | "image/png" | "image/webp";
  /** Standard base64 image bytes, up to 64 KiB decoded. */
  readonly data: string;
  /** Tint the alpha mask with the foreground color. Defaults to false. */
  readonly monochrome?: boolean;
}

/** Public presentation data for a started plugin. */
export interface PluginMetadata {
  readonly name: string;
  readonly displayName?: string;
  readonly icon?: IconData;
}

export interface PluginManifest {
  name: string;
  shortname?: string;
  displayName?: string;
  /** Plugin-relative image file. A plain path preserves the image colors. */
  icon?: string | { path: string; monochrome?: boolean };
  entry: string;
  provides?: ScopeRef[];
  require?: ScopeRef[];
  want?: ScopeRef[];
  hooks?: string[];
  permissions?: string[];
  config?: Record<string, unknown>;
}

export type ConfigValue = string | number | boolean | null | ConfigRecord | readonly ConfigValue[];

export interface ConfigRecord {
  readonly [key: string]: ConfigValue | undefined;
}

export interface PluginRunInvocation {
  readonly args: readonly string[];
  readonly userId: string;
  readonly token: string;
  readonly context: PluginContext;
  /** Host-provided CLI helpers when invoked through a supporting Core host. */
  readonly cli?: PluginCliHost;
  /** Save this plugin's setup fields during a local CLI run. */
  readonly setupConfig?: { patch(input: ConfigPatch): Promise<void> };
}

export interface PluginContext {
  name: string;
  dataDir: string;
  missingWantedScopes: ScopeRef[];
  readonly config: ConfigHandle;
  readonly scopes: ScopesHandle;
  /** Look up a started plugin by canonical name. Available since SDK 0.2.1. */
  readonly pluginMetadata?: (name: string) => PluginMetadata | undefined;
  readonly permissions: PermissionsHandle;
  readonly tokens: TokensHandle;
  /** True when Core starts specifically to dispatch a CLI plugin command. */
  readonly cliInvocation?: boolean;
  log(message: string): void;
  scope(ref: ScopeRef): ScopeHandle;
  emit<Data, Result = undefined>(
    ref: ScopeRef,
    event: string,
    data: Data,
    run?: (envelope: EventEnvelope<Data, ScopeRef>) => Result | Promise<Result>,
    options?: EmitOptions,
  ): Promise<EmitResult<Result>>;
}

export interface PluginDefinition {
  config?: ConfigExtension;
  init(context: PluginContext): void | Promise<void>;
  unload?(): void | Promise<void>;
  run?(invocation: PluginRunInvocation): void | number | Promise<void | number>;
  scopes?: Partial<Record<ScopeRef, ScopeImplementation>>;
  hooks?: Record<string, EventHooks>;
  eventSchemas?: Record<string, JsonSchema>;
  editableFields?: Record<string, readonly string[]>;
}
