import { Renderer } from "@freelensapp/extensions";
import { observer } from "mobx-react";
import { useEffect, useState } from "react";
import { ContainerDetails } from "../components/container-details";
import { ContainersTable } from "../components/containers-table";
import { ExecForm, ExecPanel } from "../components/exec-terminal";
import { HostList } from "../components/host-list";
import { errorMessage } from "../format";
import { DockerStore } from "../store";

import type { ExecChoice, ExecTabInfo, ExecTarget } from "../components/exec-terminal";
import type { ContainerAction, ContainerSummary, HostConfig } from "../../common/types";
import type { IpcLike } from "../store";

const { Button, ConfirmDialog, Icon, Notifications, SearchInput, Spinner } = Renderer.Component;

export interface DockerPageProps {
  ipc: IpcLike;
  /** The host form (Task 11), empty for a new host. */
  onEditHost?: (host?: HostConfig) => void;
}

const todo = () => Notifications.info("todo");

export const DockerPage = observer(({ ipc, onEditHost = todo }: DockerPageProps) => {
  const [store] = useState(() => new DockerStore());
  const [detail, setDetail] = useState<{ hostId: string; container: ContainerSummary } | null>(null);
  const [execTarget, setExecTarget] = useState<ExecTarget | null>(null);
  const [execTabs, setExecTabs] = useState<ExecTabInfo[]>([]);
  const [execActive, setExecActive] = useState<string | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const dispose = store.attach(ipc);
    return () => {
      store.select(null);
      dispose();
    };
  }, [store, ipc]);

  // A drawer opened on a host does not follow the selection to another one.
  useEffect(() => setDetail(null), [store.selected]);

  const run = async (c: ContainerSummary, action: ContainerAction) => {
    setBusy((b) => new Set(b).add(c.id));
    try {
      await store.containerAction(c.id, action);
    } catch (e) {
      Notifications.error(`${c.name}: ${errorMessage(e)}`);
    } finally {
      setBusy((b) => {
        const next = new Set(b);
        next.delete(c.id);
        return next;
      });
    }
  };

  const onAction = (c: ContainerSummary, action: ContainerAction) => {
    if (action === "start") {
      void run(c, action);
      return;
    }
    ConfirmDialog.open({
      message: `${action === "stop" ? "Stop" : "Restart"} ${c.name} ?`,
      labelOk: action === "stop" ? "Stop" : "Restart",
      ok: () => run(c, action),
    });
  };

  const openExec = (hostId: string, c: ContainerSummary) =>
    setExecTarget({ hostId, containerId: c.id, containerName: c.name });

  const startExec = (target: ExecTarget, choice: ExecChoice) => {
    const key = crypto.randomUUID();
    setExecTabs((tabs) => [...tabs, { key, ...target, ...choice }]);
    setExecActive(key);
    setExecTarget(null);
  };

  // Closing a tab unmounts its terminal, which stops the exec session.
  const closeExec = (key: string) => {
    const rest = execTabs.filter((t) => t.key !== key);
    setExecTabs(rest);
    if (execActive === key) setExecActive(rest.at(-1)?.key ?? null);
  };

  const root = { width: "100%", height: "100%", zIndex: 1, display: "flex" } as const;

  if (!store.hostsLoaded) {
    const error = store.loadError;
    return (
      <div style={{ ...root, flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 16 }}>
        {error === null ? (
          <Spinner center />
        ) : (
          <>
            <p style={{ color: "var(--colorError)" }}>Impossible de lire les hôtes : {error}</p>
            <Button primary label="Réessayer" onClick={() => store.reloadHosts().catch(() => undefined)} />
          </>
        )}
      </div>
    );
  }

  if (store.hosts.length === 0) {
    return (
      <div style={{ ...root, flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 16 }}>
        <Icon material="deployed_code" big />
        <p>Aucun hôte Docker.</p>
        <Button primary label="Ajouter un hôte" onClick={() => onEditHost()} />
      </div>
    );
  }

  const host = store.selectedHost;
  const state = host ? store.states.get(host.id) : undefined;
  const loaded = host ? store.containers.has(host.id) : false;

  return (
    <div style={root}>
      <HostList store={store} onAdd={() => onEditHost()} onEdit={(h) => onEditHost(h)} />
      <div style={{ flex: 1, minWidth: 0, height: "100%", display: "flex", flexDirection: "column" }}>
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "var(--padding) calc(var(--padding) * 2)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
            <h2 style={{ margin: 0, flex: 1 }}>{host?.name ?? ""}</h2>
            <SearchInput value={store.filter} onChange={(v) => store.setFilter(v)} placeholder="Filtrer" />
            <Icon
              material="refresh"
              interactive
              tooltip="Rafraîchir"
              onClick={() => store.refresh().catch((e: unknown) => Notifications.error(errorMessage(e)))}
            />
          </div>
          {store.watchError !== null && (
            <div style={{ color: "var(--colorError)", marginBottom: 12 }}>{store.watchError}</div>
          )}
          {state?.status === "down" && (
            <div style={{ color: "var(--colorError)", marginBottom: 12 }}>{state.error ?? "down"}</div>
          )}
          {host && !loaded && state?.status !== "down" && <Spinner center />}
          {host && loaded && (
            <ContainersTable
              containers={store.visibleContainers}
              stats={store.stats.get(host.id)}
              busy={busy}
              onOpenDetail={(c) => setDetail({ hostId: host.id, container: c })}
              onAction={onAction}
              onExec={(c) => openExec(host.id, c)}
            />
          )}
        </div>
        <ExecPanel ipc={ipc} tabs={execTabs} activeKey={execActive} onSelect={setExecActive} onClose={closeExec} />
      </div>
      <ContainerDetails
        ipc={ipc}
        target={detail}
        onClose={() => setDetail(null)}
        onExec={(c) => detail && openExec(detail.hostId, c)}
      />
      <ExecForm target={execTarget} onSubmit={startExec} onCancel={() => setExecTarget(null)} />
    </div>
  );
});
