import { Renderer } from "@freelensapp/extensions";
import { useEffect, useState } from "react";
import { composeYaml } from "../../common/compose-yaml";
import { IPC } from "../../common/types";
import { errorMessage, portRows, stateColor } from "../format";
import { LogsView } from "./logs-view";

import type { ContainerDetail, ContainerSummary, HostId } from "../../common/types";
import type { IpcLike } from "../store";

const {
  Badge,
  Button,
  Checkbox,
  CopyToClipboardIcon,
  Drawer,
  DrawerItem,
  Icon,
  Spinner,
  Tab,
  Table,
  TableCell,
  TableHead,
  TableRow,
  Tabs,
} = Renderer.Component;

export type TabId = "summary" | "compose" | "ports" | "networks" | "storage" | "env" | "logs";

const TABS: [TabId, string][] = [
  ["summary", "Résumé"],
  ["compose", "Compose"],
  ["ports", "Ports"],
  ["networks", "Réseaux"],
  ["storage", "Stockage"],
  ["env", "Env"],
  ["logs", "Logs"],
];

const mono = { fontFamily: "var(--font-monospace)" };
const MASK = "••••••";

export interface ContainerDetailsProps {
  ipc: IpcLike;
  /** `tab`: the tab to open on, Résumé by default. */
  target: { hostId: HostId; container: ContainerSummary; tab?: TabId } | null;
  onClose: () => void;
  onExec: (container: ContainerSummary) => void;
}

export function ContainerDetails({ ipc, target, onClose, onExec }: ContainerDetailsProps) {
  return (
    <Drawer open={target !== null} title={target?.container.name ?? ""} onClose={onClose} size="720px">
      {/* A new tab asked for the same container opens on it too. */}
      {target && (
        <DetailBody
          key={`${target.hostId}/${target.container.id}/${target.tab ?? ""}`}
          ipc={ipc}
          {...target}
          onExec={onExec}
        />
      )}
    </Drawer>
  );
}

function DetailBody({
  ipc,
  hostId,
  container,
  tab: initialTab = "summary",
  onExec,
}: {
  ipc: IpcLike;
  hostId: HostId;
  container: ContainerSummary;
  tab?: TabId;
  onExec: (container: ContainerSummary) => void;
}) {
  const [tab, setTab] = useState<TabId>(initialTab);
  const [detail, setDetail] = useState<ContainerDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    ipc
      .invoke(IPC.containersInspect, hostId, container.id)
      .then((d: ContainerDetail) => live && setDetail(d))
      .catch((e: unknown) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [ipc, hostId, container.id]);

  return (
    <div style={{ padding: "var(--padding)" }}>
      {(detail?.state ?? container.state) === "running" && (
        <div style={{ marginBottom: 8 }}>
          <Button primary label="Exec" onClick={() => onExec(container)} />
        </div>
      )}
      <Tabs center value={tab} onChange={setTab}>
        {TABS.map(([id, label]) => (
          <Tab key={id} value={id} label={label} />
        ))}
      </Tabs>
      <div style={{ marginTop: 16 }}>
        {tab === "logs" ? (
          <LogsView ipc={ipc} hostId={hostId} containerId={container.id} />
        ) : error !== null ? (
          <p style={{ color: "var(--colorError)" }}>{error}</p>
        ) : detail === null ? (
          <Spinner center />
        ) : (
          <DetailTab tab={tab} detail={detail} />
        )}
      </div>
    </div>
  );
}

function DetailTab({ tab, detail }: { tab: TabId; detail: ContainerDetail }) {
  switch (tab) {
    case "summary":
      return <Summary d={detail} />;
    case "compose":
      return <Compose d={detail} />;
    case "ports":
      return <Ports d={detail} />;
    case "networks":
      return <Networks d={detail} />;
    case "storage":
      return <Storage d={detail} />;
    case "env":
      return <Env d={detail} />;
    default:
      return null;
  }
}

function Summary({ d }: { d: ContainerDetail }) {
  return (
    <>
      <DrawerItem name="État">
        <span style={{ color: stateColor(d.state) }}>{d.state}</span> ({d.status})
      </DrawerItem>
      <DrawerItem name="Image">
        <span style={mono}>{d.image}</span>
      </DrawerItem>
      {d.imageDigest && (
        <DrawerItem name="Digest">
          <span style={mono}>{d.imageDigest}</span>
        </DrawerItem>
      )}
      <DrawerItem name="Commande">
        <span style={mono}>{d.command}</span>
      </DrawerItem>
      <DrawerItem name="Entrypoint">
        <span style={mono}>{d.entrypoint.join(" ")}</span>
      </DrawerItem>
      <DrawerItem name="Redémarrage">
        {d.restartPolicy || "no"} ({d.restartCount} redémarrage(s))
      </DrawerItem>
      {d.health && (
        <DrawerItem name="Santé">
          {d.health.status}
          {d.health.lastOutput ? <pre style={{ ...mono, margin: 0 }}>{d.health.lastOutput}</pre> : null}
        </DrawerItem>
      )}
      <DrawerItem name="Labels">
        {Object.entries(d.labels).map(([k, v]) => (
          <Badge key={k} label={`${k}=${v}`} />
        ))}
      </DrawerItem>
    </>
  );
}

/** The compose service of the container, read-only; the copy takes the YAML as shown. */
function Compose({ d }: { d: ContainerDetail }) {
  const [reveal, setReveal] = useState(false);
  const yaml = composeYaml(d.compose, reveal);
  return (
    <>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <Checkbox label="Afficher les valeurs" value={reveal} onChange={setReveal} />
        <span style={{ flex: 1 }} />
        <CopyToClipboardIcon getText={() => yaml} />
      </div>
      <pre
        style={{
          ...mono,
          margin: 0,
          padding: 8,
          overflow: "auto",
          whiteSpace: "pre",
          userSelect: "text",
          border: "1px solid var(--borderColor)",
        }}
      >
        {yaml}
      </pre>
    </>
  );
}

function Ports({ d }: { d: ContainerDetail }) {
  const rows = portRows(d);
  const hostMode = d.networkMode === "host";
  return (
    <>
      {hostMode && <p>Réseau de l'hôte : les ports sont ouverts directement sur l'hôte</p>}
      {rows.length === 0 ? (
        <p>Aucun port.</p>
      ) : (
        <Table scrollable={false}>
          <TableHead>
            <TableCell>Conteneur</TableCell>
            <TableCell>Hôte</TableCell>
          </TableHead>
          {rows.map((r) => (
            <TableRow key={`${r.container}/${r.host}`}>
              <TableCell style={mono}>{r.container}</TableCell>
              <TableCell style={mono}>{r.note ?? r.host}</TableCell>
            </TableRow>
          ))}
        </Table>
      )}
    </>
  );
}

function Networks({ d }: { d: ContainerDetail }) {
  if (d.networks.length === 0) return <p>Aucun réseau.</p>;
  return (
    <Table scrollable={false}>
      <TableHead>
        <TableCell>Réseau</TableCell>
        <TableCell>IP</TableCell>
        <TableCell>Passerelle</TableCell>
        <TableCell>Alias</TableCell>
      </TableHead>
      {d.networks.map((n) => (
        <TableRow key={n.name}>
          <TableCell>{n.name}</TableCell>
          <TableCell style={mono}>{n.ip}</TableCell>
          <TableCell style={mono}>{n.gateway}</TableCell>
          <TableCell style={mono}>{n.aliases.join(", ")}</TableCell>
        </TableRow>
      ))}
    </Table>
  );
}

function Storage({ d }: { d: ContainerDetail }) {
  if (d.mounts.length === 0) return <p>Aucun montage.</p>;
  return (
    <Table scrollable={false}>
      <TableHead>
        <TableCell>Type</TableCell>
        <TableCell style={{ flex: 2 }}>Source</TableCell>
        <TableCell style={{ flex: 2 }}>Destination</TableCell>
        <TableCell>Mode</TableCell>
      </TableHead>
      {d.mounts.map((m) => (
        <TableRow key={`${m.source}:${m.destination}`}>
          <TableCell>{m.type}</TableCell>
          <TableCell style={{ flex: 2, ...mono }}>{m.source}</TableCell>
          <TableCell style={{ flex: 2, ...mono }}>{m.destination}</TableCell>
          <TableCell>{m.readOnly ? "ro" : "rw"}</TableCell>
        </TableRow>
      ))}
    </Table>
  );
}

function Env({ d }: { d: ContainerDetail }) {
  const [shown, setShown] = useState<ReadonlySet<number>>(new Set());
  const toggle = (i: number) =>
    setShown((s) => {
      const next = new Set(s);
      if (!next.delete(i)) next.add(i);
      return next;
    });
  if (d.env.length === 0) return <p>Aucune variable.</p>;
  return (
    <Table scrollable={false}>
      <TableHead>
        <TableCell>Nom</TableCell>
        <TableCell style={{ flex: 2 }}>Valeur</TableCell>
        <TableCell style={{ flex: "0 0 64px" }} />
      </TableHead>
      {d.env.map((v, i) => {
        const revealed = shown.has(i);
        return (
          // A name may be set twice: reveal state and key use the position.
          <TableRow key={`${i}/${v.name}`}>
            <TableCell style={mono}>{v.name}</TableCell>
            <TableCell style={{ flex: 2, ...mono, wordBreak: "break-all" }}>{revealed ? v.value : MASK}</TableCell>
            <TableCell style={{ flex: "0 0 64px" }}>
              <Icon
                material={revealed ? "visibility_off" : "visibility"}
                interactive
                tooltip={revealed ? "Masquer" : "Afficher"}
                onClick={() => toggle(i)}
              />
              {revealed && <CopyToClipboardIcon getText={() => v.value} />}
            </TableCell>
          </TableRow>
        );
      })}
    </Table>
  );
}
