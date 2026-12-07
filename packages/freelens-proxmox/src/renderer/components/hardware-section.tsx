import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { diskInfos, effective, netInfos } from "../../common/config";
import { isDiskKey } from "../../common/config-keys";
import { alreadyNotified, displayRow, runningConfig } from "../config-edit";
import { uiError } from "../format";
import {
  applyChange,
  CdDialog,
  CpuDialog,
  DiskAddDialog,
  DiskResizeDialog,
  type EditCtx,
  FieldDialog,
  type FieldSpec,
  guestType,
  MemoryDialog,
  NetDialog,
} from "./config-dialogs";
import { confirmDeleteUnused, confirmDetach } from "./confirm";
import { ItemRow, ItemTable } from "./ui";

import type { ConfigEntry, DiskInfo, NetInfo } from "../../common/types";

const { Button, Notifications } = Renderer.Component;

export interface HardwareSectionProps {
  ctx: EditCtx;
  /** A template is shown read-only. */
  readOnly: boolean;
}

type Dialog =
  | { kind: "cpu" }
  | { kind: "memory" }
  | { kind: "disk-add" }
  | { kind: "disk-resize"; disk: DiskInfo }
  | { kind: "net"; existing?: NetInfo }
  | { kind: "cd"; driveKey: string | null }
  | { kind: "field"; spec: FieldSpec };

const SCSIHW = ["lsi", "lsi53c810", "virtio-scsi-pci", "virtio-scsi-single", "megasas", "pvscsi"];

/** The pending state of a key, in orange. */
export function Pending({ entry }: { entry: ConfigEntry | undefined }) {
  if (!entry) return null;
  const row = displayRow(entry);
  if (row.label === null) return null;
  return (
    <span style={{ color: "var(--colorWarning)" }}>
      {" "}
      → {row.next ?? "-"} ({row.label})
    </span>
  );
}

const labelStyle = { display: "inline-block", width: 120, flexShrink: 0, color: "var(--textColorSecondary)" } as const;
const valueStyle = { whiteSpace: "normal", overflowWrap: "anywhere" } as const;

/** One labeled line of an ItemTable; the actions stay right-aligned. */
export function Row({
  label,
  children,
  actions,
}: {
  label: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <ItemRow
      main={
        <>
          <span style={labelStyle}>{label}</span>
          <span style={valueStyle}>{children}</span>
        </>
      }
      actions={actions}
    />
  );
}

const describeDisk = (d: DiskInfo): string =>
  `${d.storage === "" ? d.volume : `${d.storage}:${d.volume}`}${d.size ? `, ${d.size}` : ""}`;
const describeNet = (n: NetInfo): string =>
  [n.model, n.mac, n.bridge, n.tag !== undefined ? `VLAN ${n.tag}` : undefined, n.firewall ? "pare-feu" : undefined]
    .filter(Boolean)
    .join(", ") || "-";
const isCloudInit = (d: DiskInfo) => /cloudinit/.test(d.volume);

export function HardwareSection({ ctx, readOnly }: HardwareSectionProps) {
  const { config, resource: r } = ctx;
  const type = guestType(r);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState(false);
  const entry = (key: string) => config.entries.find((e) => e.key === key);
  const close = () => setDialog(null);
  const edit = (d: Dialog) => (readOnly ? undefined : <Button label="Modifier" onClick={() => setDialog(d)} />);
  const field = (spec: FieldSpec) => edit({ kind: "field", spec });

  // Values shown are the running ones; the pending ones come from Pending.
  const run = runningConfig(config);
  const runDisks = diskInfos(run, type);
  const runNets = netInfos(run, type);
  const shownDisk = (d: DiskInfo) => runDisks.find((x) => x.key === d.key) ?? d;
  const disks = diskInfos(config, type);
  const cds = disks.filter((d) => d.cdrom && !isCloudInit(d));
  const volumes = disks.filter((d) => !d.cdrom && !d.key.startsWith("unused"));
  const unused = disks.filter((d) => d.key.startsWith("unused"));
  const nets = netInfos(config, type);

  // Disabled while a confirmation is open or a write is running, so that it cannot be started twice.
  const mutate = (d: { set: Record<string, string>; del: string[] }) =>
    applyChange(ctx, d).catch((e: unknown) => {
      // applyChange already notified a stale digest: one Notification only.
      if (!alreadyNotified(e)) Notifications.error(uiError(e));
    });
  const confirmed = (
    open: (run: () => Promise<void>, dismiss: () => void) => void,
    d: { set: Record<string, string>; del: string[] },
  ) => {
    setBusy(true);
    open(
      async () => {
        await mutate(d);
        setBusy(false);
      },
      () => setBusy(false),
    );
  };

  const kv = (label: string, key: string, spec: FieldSpec | null, fallback = "-") => (
    <Row label={label} actions={spec ? field(spec) : undefined}>
      {effective(run, key) ?? fallback}
      <Pending entry={entry(key)} />
    </Row>
  );

  return (
    <div style={{ marginTop: 16 }}>
      <ItemTable>
        <Row label="Processeur" actions={edit({ kind: "cpu" })}>
          {type === "qemu"
            ? `${effective(run, "sockets") ?? "1"} socket(s) x ${effective(run, "cores") ?? "1"} cœur(s)${effective(run, "cpu") ? `, ${effective(run, "cpu")}` : ""}`
            : `${effective(run, "cores") ?? "tous les"} cœur(s)`}
          <Pending entry={entry("cores")} />
          <Pending entry={entry("sockets")} />
          <Pending entry={entry("cpu")} />
        </Row>
        <Row label="Mémoire" actions={edit({ kind: "memory" })}>
          {effective(run, "memory") ?? "-"} Mio
          {type === "qemu" && effective(run, "balloon") !== undefined && `, ballooning ${effective(run, "balloon")}`}
          {type === "lxc" && `, swap ${effective(run, "swap") ?? "-"} Mio`}
          <Pending entry={entry("memory")} />
          <Pending entry={entry("swap")} />
          <Pending entry={entry("balloon")} />
        </Row>
        {volumes.map((d) => (
          <Row
            key={`disk:${d.key}`}
            label={d.key}
            actions={
              readOnly ? undefined : (
                <>
                  {isDiskKey(type, d.key) && (
                    <Button
                      label="Agrandir"
                      disabled={busy}
                      onClick={() => setDialog({ kind: "disk-resize", disk: d })}
                    />
                  )}
                  {d.key !== "rootfs" && isDiskKey(type, d.key) && (
                    <Button
                      accent
                      label="Détacher"
                      disabled={busy}
                      onClick={() =>
                        confirmed((run, dismiss) => confirmDetach(r, d.key, run, dismiss), { set: {}, del: [d.key] })
                      }
                    />
                  )}
                </>
              )
            }
          >
            {describeDisk(shownDisk(d))}
            <Pending entry={entry(d.key)} />
          </Row>
        ))}
        {unused.map((d) => (
          <Row
            key={`unused:${d.key}`}
            label={d.key}
            actions={
              readOnly ? undefined : (
                <Button
                  accent
                  label="Supprimer"
                  disabled={busy}
                  onClick={() =>
                    confirmed((run, dismiss) => confirmDeleteUnused(r, d.key, describeDisk(d), run, dismiss), {
                      set: {},
                      del: [d.key],
                    })
                  }
                />
              )
            }
          >
            {describeDisk(d)} (non utilisé)
          </Row>
        ))}
        {type === "qemu" &&
          cds.map((d) => (
            <Row
              key={`cd:${d.key}`}
              label={`CD (${d.key})`}
              actions={
                readOnly ? undefined : (
                  <>
                    <Button label="Changer d’ISO" onClick={() => setDialog({ kind: "cd", driveKey: d.key })} />
                    <Button
                      label="Éjecter"
                      disabled={busy || d.volume === "none"}
                      onClick={() => void mutate({ set: { [d.key]: "none,media=cdrom" }, del: [] })}
                    />
                  </>
                )
              }
            >
              {shownDisk(d).volume === "none" ? "vide" : describeDisk(shownDisk(d))}
              <Pending entry={entry(d.key)} />
            </Row>
          ))}
        {type === "qemu" && cds.length === 0 && !readOnly && (
          <Row
            label="CD"
            actions={<Button label="Changer d’ISO" onClick={() => setDialog({ kind: "cd", driveKey: null })} />}
          >
            aucun lecteur
          </Row>
        )}
        {disks
          .filter((d) => isCloudInit(d))
          .map((d) => (
            <Row key={`ci:${d.key}`} label={d.key}>
              Cloud-init (lecture seule)
            </Row>
          ))}
        {nets.map((n) => (
          <Row key={`net:${n.key}`} label={n.key} actions={edit({ kind: "net", existing: n })}>
            {describeNet(runNets.find((x) => x.key === n.key) ?? n)}
            {n.options.name !== undefined && `, ${n.options.name}`}
            {n.options.ip !== undefined && `, ${n.options.ip}`}
            <Pending entry={entry(n.key)} />
          </Row>
        ))}
        {type === "qemu" && (
          <>
            {kv(
              "BIOS",
              "bios",
              { key: "bios", label: "BIOS", kind: "select", options: ["seabios", "ovmf"], optional: true },
              "seabios",
            )}
            {kv(
              "Machine",
              "machine",
              { key: "machine", label: "Machine", kind: "select", options: ctx.caps?.machines ?? [], optional: true },
              "défaut",
            )}
            {kv(
              "Contrôleur SCSI",
              "scsihw",
              { key: "scsihw", label: "Contrôleur SCSI", kind: "select", options: SCSIHW, optional: true },
              "défaut",
            )}
          </>
        )}
        {config.entries
          .filter((e) => /^(hostpci|usb|serial)\d+$/.test(e.key))
          .map((e) => (
            <Row key={`ro:${e.key}`} label={e.key}>
              {effective(config, e.key) ?? "-"} (lecture seule)
            </Row>
          ))}
      </ItemTable>
      {!readOnly && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 8 }}>
          <Button label="+ Ajouter un disque" disabled={busy} onClick={() => setDialog({ kind: "disk-add" })} />
          <Button label="+ Ajouter une carte réseau" onClick={() => setDialog({ kind: "net" })} />
        </div>
      )}
      {dialog?.kind === "cpu" && <CpuDialog ctx={ctx} onClose={close} />}
      {dialog?.kind === "memory" && <MemoryDialog ctx={ctx} onClose={close} />}
      {dialog?.kind === "disk-add" && <DiskAddDialog ctx={ctx} onClose={close} />}
      {dialog?.kind === "disk-resize" && <DiskResizeDialog ctx={ctx} disk={dialog.disk} onClose={close} />}
      {dialog?.kind === "net" && (
        <NetDialog ctx={ctx} {...(dialog.existing ? { existing: dialog.existing } : {})} onClose={close} />
      )}
      {dialog?.kind === "cd" && <CdDialog ctx={ctx} driveKey={dialog.driveKey} onClose={close} />}
      {dialog?.kind === "field" && <FieldDialog ctx={ctx} spec={dialog.spec} onClose={close} />}
    </div>
  );
}
