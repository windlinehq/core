import { terminalLine } from "./errors";
import { accountAccessNodes } from "./permissions-api";
import { evaluatePermission, mintTokenPermissionNode } from "./permissions-match";
import { ROOT_USER_ID, type PermissionsStore } from "./permissions-store";

type Print = (line: string) => void;
type AdminCommand = (store: PermissionsStore, out: Print, warn: Print) => void | number;

function requireUser(store: PermissionsStore, id: string) {
  const user = store.getUser(id);
  if (!user) throw new Error(`User ${JSON.stringify(id)} does not exist.`);
  return user;
}

function requireGroup(store: PermissionsStore, id: string) {
  const group = store.getGroup(id);
  if (!group) throw new Error(`Group ${JSON.stringify(id)} does not exist.`);
  return group;
}

// Report potential login failures without silently granting access to another account.
function warnAboutIssuers(store: PermissionsStore, userId: string, warn: Print) {
  const providers = new Set(store.listAuthAttachments(userId).map(link => link.provider));
  if (!providers.size) return;
  const required = new Set([mintTokenPermissionNode(userId), ...accountAccessNodes(store, userId)]);
  for (const provider of providers) {
    const issuer = store.resolvePrincipal(`plugin:${provider}`);
    if (!issuer) continue;
    const { allow, deny } = store.getEffectiveLists(issuer);
    const missing = [...required].filter(node => !evaluatePermission(issuer, node, allow, deny));
    if (missing.length) {
      warn(terminalLine(`Warning: ${provider} sign-in for "${userId}" may fail. Issuer "${issuer}" lacks ${missing.join(", ")}.`));
    }
  }
}

function editPermissions(
  target: "user" | "group",
  action: "grant" | "revoke" | "deny" | "undeny",
  id: string,
  nodes: string[],
): AdminCommand {
  return (store, out, warn) => {
    const group = target === "group";
    const edit = {
      grant: group ? store.grantGroupPermission : store.grantUserPermission,
      revoke: group ? store.revokeGroupPermission : store.revokeUserPermission,
      deny: group ? store.denyGroupPermission : store.denyUserPermission,
      undeny: group ? store.removeGroupDeny : store.removeUserDeny,
    }[action];
    store.transaction(() => {
      if (group) requireGroup(store, id);
      else if (id === ROOT_USER_ID) throw new Error('Built-in user "root" always has all permissions.');
      else requireUser(store, id);
      for (const node of nodes) edit(id, node);
    });
    const rule = action === "grant" || action === "revoke" ? "allow" : "deny";
    const verb = action === "grant" || action === "deny" ? "Set" : "Removed";
    out(`${verb} ${rule} for ${target} ${JSON.stringify(id)}: ${nodes.join(", ")}.`);
    if (action === "grant" || action === "undeny") {
      for (const user of group ? store.getGroupMembers(id) : [id]) warnAboutIssuers(store, user, warn);
    }
  };
}

// Parse before opening the database so malformed commands never initialize a home.
export function parseAdminCommand(args: string[]): AdminCommand | undefined {
  const [command, action, id, value, externalId] = args;
  const count = args.length;
  if ((command === "permission" || command === "group") && count >= 4 &&
      (action === "grant" || action === "revoke" || action === "deny" || action === "undeny")) {
    return editPermissions(command === "group" ? "group" : "user", action, id, args.slice(3));
  }

  if (command === "permission") {
    if (action === "list" && count === 3) return (store, out) => {
      requireUser(store, id);
      out(JSON.stringify(store.getUserPermissions(id), null, 2));
    };
    if (action === "check" && count === 4) return (store, out) => {
      requireUser(store, id);
      const allowed = store.hasPermission(id, value);
      out(allowed ? "allowed" : "denied");
      return allowed ? 0 : 1;
    };
  }

  if (command === "user") {
    if (action === "list" && count === 2) return (store, out) => {
      for (const user of store.listUsers()) out(user.id);
    };
    if (action === "create" && count === 3) return (store, out) => {
      store.createUser(id);
      out(`Created user ${JSON.stringify(id)}.`);
    };
    if (action === "delete" && count === 3) return (store, out) => {
      if (!store.deleteUser(id)) throw new Error(`User ${JSON.stringify(id)} does not exist.`);
      out(`Deleted user ${JSON.stringify(id)}.`);
    };
    if (action === "revoke" && (count === 4 || count === 5)) return (store, out) => {
      requireUser(store, id);
      const count = store.revokeProviderTokens(id, value, externalId, Date.now());
      out(`Revoked ${count} ${count === 1 ? "token" : "tokens"}.`);
    };
    if (action === "info" && count === 3) return (store, out) => {
      out(JSON.stringify({
        ...requireUser(store, id),
        groups: store.getUserGroups(id),
        authAttachments: store.listAuthAttachments(id),
        effectivePermissions: id === ROOT_USER_ID ? { allow: ["*"], deny: [] } : store.getEffectiveLists(id),
      }, null, 2));
    };
  }

  if (command === "group") {
    if (action === "list" && count === 2) return (store, out) => {
      for (const group of store.listGroups()) out(group.id);
    };
    if (action === "create" && count === 3) return (store, out) => {
      store.createGroup(id);
      out(`Created group ${JSON.stringify(id)}.`);
    };
    if (action === "delete" && count === 3) return (store, out, warn) => {
      const members = store.getGroupMembers(id);
      if (!store.deleteGroup(id)) throw new Error(`Group ${JSON.stringify(id)} does not exist.`);
      out(`Deleted group ${JSON.stringify(id)}.`);
      for (const user of members) warnAboutIssuers(store, user, warn);
    };
    if (action === "info" && count === 3) return (store, out) => {
      out(JSON.stringify({
        ...requireGroup(store, id),
        members: store.getGroupMembers(id),
        permissions: store.getGroupPermissions(id),
      }, null, 2));
    };
    if ((action === "add" || action === "remove") && count === 4) return (store, out, warn) => {
      if (action === "add") {
        store.addUserToGroup(value, id);
        out(`Added user "${value}" to group "${id}".`);
      } else {
        requireGroup(store, id);
        requireUser(store, value);
        store.removeUserFromGroup(value, id);
        out(`Removed user "${value}" from group "${id}".`);
      }
      warnAboutIssuers(store, value, warn);
    };
  }

  if (command === "principal") {
    if (action === "attach" && count === 4) return (store, out) => {
      store.attachPrincipal(id, value);
      out(terminalLine(`Attached principal ${JSON.stringify(id)} to user ${JSON.stringify(value)}.`));
    };
    if ((action === "resolve" || action === "detach") && count === 3) return (store, out) => {
      const userId = store.resolvePrincipal(id);
      if (!userId) throw new Error(`Principal ${JSON.stringify(id)} is not attached to any user.`);
      if (action === "resolve") out(userId);
      else {
        store.detachPrincipal(id);
        out(terminalLine(`Detached principal ${JSON.stringify(id)} from user ${JSON.stringify(userId)}.`));
      }
    };
  }
}
