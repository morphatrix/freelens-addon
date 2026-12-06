import { Renderer } from "@freelensapp/extensions";
import { createContext, useContext, useMemo, useState } from "react";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { isStaleDigest, STALE_MESSAGE } from "../../config-edit";
import { accessWarning, activeGateProblem, activeMessage, referencedGroups } from "../../firewall-view";
import { notifyError, useLoad } from "./access-shared";

import type { ReactNode } from "react";

import type { FwOptions, FwRule, FwScope } from "../../../common/admin/firewall";
import type { IpcLike } from "../../store";

const { Checkbox, ConfirmDialog, Notifications } = Renderer.Component;

interface FwReload {
  gen: number;
  bump: () => void;
}

const FwCtx = createContext<FwReload>({ gen: 0, bump: () => undefined });

/**
 * One reload counter for every view of a firewall scope: the PVE digest covers the whole file, so
 * after any write all the views must read again, or the next write carries a stale digest.
 */
export function FwProvider({ children }: { children: ReactNode }) {
  const [gen, setGen] = useState(0);
  const value = useMemo(() => ({ gen, bump: () => setGen((g) => g + 1) }), [gen]);
  return <FwCtx.Provider value={value}>{children}</FwCtx.Provider>;
}

/**
 * Wraps a firewall write: a stale digest reloads every view of the scope and is reported as
 * STALE_MESSAGE, so the dialog stays open with its input and gets the new digest.
 */
export function useFwWrite(): <T>(run: () => Promise<T>) => Promise<T> {
  const { bump } = useContext(FwCtx);
  return async <T,>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (isStaleDigest(e)) {
        bump();
        throw new Error(STALE_MESSAGE);
      }
      throw e;
    }
  };
}

/** useLoad that follows the shared counter; reload bumps it for all views. */
export function useFwLoad<T>(fetch: () => Promise<T>, deps: unknown[]) {
  const { gen, bump } = useContext(FwCtx);
  const { load } = useLoad<T>(fetch, [...deps, gen]);
  return { load, reload: bump };
}

export interface AccessContext {
  rules: FwRule[];
  groups: Record<string, FwRule[]>;
  clusterPolicy: string | undefined;
}

/**
 * Rules that apply at this level (cluster rules too for a node or a security group, since a group
 * acts through the cluster rules) and the groups they use, with the cluster inbound policy.
 */
export async function loadAccessContext(ipc: IpcLike, hostId: string, scope: FwScope): Promise<AccessContext> {
  const cluster = { kind: "cluster" } as const;
  const [cr, co] = await Promise.all([
    ipc.invoke(IPC_ADMIN.fwRules, hostId, cluster),
    ipc.invoke(IPC_ADMIN.fwOptions, hostId, cluster),
  ]);
  const own: FwRule[] = scope.kind === "node" ? await ipc.invoke(IPC_ADMIN.fwRules, hostId, scope) : [];
  const rules = [...(cr as FwRule[]), ...own];
  const clusterPolicy = (co as { options: FwOptions }).options.policy_in as string | undefined;
  const groups: Record<string, FwRule[]> = {};
  for (const name of referencedGroups(rules)) {
    try {
      groups[name] = await ipc.invoke(IPC_ADMIN.fwRules, hostId, { kind: "group", group: name });
    } catch {
      // Unresolved group: its rules do not count, so the warning stays.
    }
  }
  return { rules, groups, clusterPolicy: clusterPolicy === "" ? undefined : clusterPolicy };
}

/** Access warning for a change at this scope; null for a guest, which cannot cut the host access. */
export async function scopeWarning(ipc: IpcLike, hostId: string, scope: FwScope): Promise<string | null> {
  if (scope.kind === "guest") return null;
  try {
    const c = await loadAccessContext(ipc, hostId, scope);
    return accessWarning(c.rules, c.clusterPolicy, c.groups);
  } catch {
    return "Les règles d’accès n’ont pas pu être vérifiées.";
  }
}

/** Checkbox and warning required to change an active firewall; problem is null when not required or ticked. */
export function useActiveGate(ipc: IpcLike, hostId: string, scope: FwScope, active: boolean) {
  const [confirmed, setConfirmed] = useState(false);
  const warning = useLoad<string | null>(
    () => (active ? scopeWarning(ipc, hostId, scope) : Promise.resolve(null)),
    [hostId, JSON.stringify(scope), active],
  );
  const problem =
    active && warning.load.status === "loading"
      ? "Vérification de l’accès en cours."
      : activeGateProblem(active, confirmed);
  const node = active ? (
    <>
      {warning.load.status === "ok" && warning.load.data !== null && (
        <div style={{ color: "var(--colorWarning)" }}>{warning.load.data}</div>
      )}
      <Checkbox label="Je confirme la modification sur un pare-feu actif" value={confirmed} onChange={setConfirmed} />
    </>
  ) : null;
  return { problem, node };
}

/** Confirmation before a deletion; on an active firewall it says so and carries the access warning. */
export function confirmDeleteIn(
  p: { ipc: IpcLike; hostId: string },
  scope: FwScope,
  active: boolean,
  message: string,
  run: () => Promise<void>,
  done: () => void,
  labelOk = "Supprimer",
): void {
  void (async () => {
    const warning = active ? await scopeWarning(p.ipc, p.hostId, scope) : null;
    ConfirmDialog.open({
      message: activeMessage(message, active, warning),
      labelOk,
      labelCancel: "Annuler",
      ok: async () => {
        try {
          await run();
          done();
        } catch (e) {
          if (isStaleDigest(e)) {
            done();
            Notifications.error(STALE_MESSAGE);
            return;
          }
          notifyError(e);
        }
      },
    });
  })();
}
