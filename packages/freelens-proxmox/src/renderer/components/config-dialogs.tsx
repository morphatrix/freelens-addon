import { Renderer } from "@freelensapp/extensions";
import { useCallback, useEffect, useState } from "react";
import { effective } from "../../common/config";
import { checkConfigChange, isBridgeName, isCpuModel } from "../../common/config-keys";
import { IPC } from "../../common/types";
import {
  agentEnabledValue,
  agentIsOn,
  type ConfigDelta,
  cpuChange,
  cpuModelList,
  isStaleDigest,
  memoryChange,
  netChange,
  nextFreeKey,
  STALE_MESSAGE,
} from "../config-edit";
import { uiError } from "../format";
import { CONFIG_TASK_TYPES, relatedTaskKey } from "../related-tasks";
import { UiScope } from "./ui";

import type { DiskInfo, GuestConfig, NetInfo, NodeCaps, PveResource, PveTask } from "../../common/types";
import type { IpcLike } from "../store";

const { Checkbox, Dialog, Input, Notifications, Select, Wizard, WizardStep } = Renderer.Component;

type GuestType = "qemu" | "lxc";

/** Everything that an edit dialog needs; rebuilt on each render so that a retry sees the new digest. */
export interface EditCtx {
  ipc: IpcLike;
  hostId: string;
  resource: PveResource;
  config: GuestConfig;
  caps: NodeCaps | null;
  onTask: (upid: string, node: string) => void;
  reload: () => void;
}

export const guestType = (r: PveResource): GuestType => (r.type === "lxc" ? "lxc" : "qemu");

export type ConfigLoad =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ok"; config: GuestConfig };

/** Loads the configuration and the node capabilities; reloads when a task of the guest finishes. */
export function useGuestConfig(ipc: IpcLike, hostId: string, r: PveResource, tasks: PveTask[]) {
  const { node, type, vmid } = r;
  const key = relatedTaskKey(tasks, vmid, CONFIG_TASK_TYPES);
  const [tick, setTick] = useState(0);
  const [load, setLoad] = useState<ConfigLoad>({ status: "loading" });
  const [caps, setCaps] = useState<NodeCaps | null>(null);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    // A response of a superseded request (other guest, new key, StrictMode rerun) is ignored.
    let current = true;
    setLoad((cur) => (cur.status === "ok" ? cur : { status: "loading" }));
    ipc
      .invoke(IPC.guestConfig, hostId, node, type, vmid)
      .then((config: GuestConfig) => current && setLoad({ status: "ok", config }))
      .catch((e: unknown) => current && setLoad({ status: "error", message: uiError(e) }));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node, type, vmid, key, tick]);

  useEffect(() => {
    let current = true;
    setCaps(null);
    ipc
      .invoke(IPC.nodeCaps, hostId, node)
      .then((c: NodeCaps) => current && setCaps(c))
      .catch(() => current && setCaps(null));
    return () => {
      current = false;
    };
  }, [ipc, hostId, node]);

  return { load, caps, reload };
}

/** Writes a change: checked client side, then sent with the digest. A stale digest reloads the config. */
export async function applyChange(ctx: EditCtx, d: ConfigDelta): Promise<void> {
  const { resource: r } = ctx;
  const problem = checkConfigChange(guestType(r), d.set, d.del);
  if (problem !== null) throw new Error(problem);
  try {
    const upid: string | null = await ctx.ipc.invoke(
      IPC.guestConfigSet,
      ctx.hostId,
      r.node,
      r.type,
      r.vmid,
      d.set,
      d.del,
      ctx.config.digest,
    );
    if (upid) ctx.onTask(upid, r.node);
  } catch (e) {
    if (isStaleDigest(e)) {
      ctx.reload();
      Notifications.error(STALE_MESSAGE);
      throw new Error(STALE_MESSAGE);
    }
    throw e;
  }
  ctx.reload();
}

const errorStyle = { color: "var(--colorError)" } as const;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <span style={{ color: "var(--textColorSecondary)" }}>{label}</span>
      {children}
    </label>
  );
}

interface ShellProps {
  title: string;
  problem?: string | null;
  /** Nothing to apply yet: the button is disabled and no message is shown. */
  unchanged?: boolean;
  submitLabel?: string;
  onSubmit: () => Promise<void>;
  onClose: () => void;
  children: React.ReactNode;
}

/** One-step dialog: it stays open with the error and its input when the write fails. */
function DialogShell({
  title,
  problem = null,
  unchanged = false,
  submitLabel = "Appliquer",
  onSubmit,
  onClose,
  children,
}: ShellProps) {
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = async () => {
    setRunning(true);
    setError(null);
    try {
      await onSubmit();
      onClose();
    } catch (e) {
      setError(uiError(e));
      setRunning(false);
    }
  };
  const canRun = problem === null && !unchanged && !running;
  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 480, maxWidth: "90vw" }}>
          <Wizard header={<h5 style={{ margin: 0 }}>{title}</h5>} done={onClose}>
            <WizardStep
              title={title}
              prevLabel="Annuler"
              nextLabel={submitLabel}
              disabledNext={!canRun}
              waiting={running}
              next={() => {
                if (canRun) void start();
                // The dialog closes itself on success: the wizard must not close it on a failure.
                return false;
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {children}
                {problem !== null && <div style={errorStyle}>{uiError(problem)}</div>}
                {error !== null && <div style={errorStyle}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}

interface ChangeProps {
  ctx: EditCtx;
  title: string;
  delta: ConfigDelta;
  /** A form-level problem, reported instead of the check of the delta. */
  problem?: string | null | undefined;
  onClose: () => void;
  children: React.ReactNode;
}

function ChangeDialog({ ctx, title, delta, problem: own, onClose, children }: ChangeProps) {
  const unchanged = Object.keys(delta.set).length === 0 && delta.del.length === 0;
  const problem = own ?? (unchanged ? null : checkConfigChange(guestType(ctx.resource), delta.set, delta.del));
  return (
    <DialogShell
      title={title}
      problem={problem}
      unchanged={unchanged}
      onSubmit={() => applyChange(ctx, delta)}
      onClose={onClose}
    >
      {children}
    </DialogShell>
  );
}

const int = (s: string): number => (/^\d+$/.test(s) ? Number(s) : Number.NaN);
const opts = (l: string[]) => l.map((v) => ({ value: v, label: v === "" ? "(défaut)" : v }));
const num = (n: number) => (Number.isNaN(n) ? 0 : n);

export function CpuDialog({ ctx, onClose }: { ctx: EditCtx; onClose: () => void }) {
  const qemu = guestType(ctx.resource) === "qemu";
  const [sockets, setSockets] = useState(effective(ctx.config, "sockets") ?? "1");
  const [cores, setCores] = useState(effective(ctx.config, "cores") ?? "1");
  const [cpu, setCpu] = useState(effective(ctx.config, "cpu") ?? "");
  const models = cpuModelList(ctx.caps?.cpuModels ?? [], cpu);
  const cpuOk = !qemu || cpu === "" || isCpuModel(cpu);
  const delta = cpuChange(ctx.config, {
    ...(qemu ? { sockets: num(int(sockets)), cpu } : {}),
    cores: num(int(cores)),
  });
  return (
    <ChangeDialog
      ctx={ctx}
      title="Processeur"
      delta={delta}
      problem={cpuOk ? undefined : "Modèle de CPU invalide."}
      onClose={onClose}
    >
      {qemu && (
        <Field label="Sockets">
          <Input type="number" value={sockets} onChange={setSockets} />
        </Field>
      )}
      <Field label="Cœurs">
        <Input type="number" value={cores} onChange={setCores} />
      </Field>
      {qemu && (
        <Field label="Modèle (vide : défaut)">
          {models.length > 0 ? (
            <Select value={cpu} options={opts(["", ...models])} onChange={(o) => o && setCpu(o.value)} />
          ) : (
            <Input value={cpu} onChange={setCpu} placeholder="host, x86-64-v2-AES" />
          )}
        </Field>
      )}
    </ChangeDialog>
  );
}

export function MemoryDialog({ ctx, onClose }: { ctx: EditCtx; onClose: () => void }) {
  const qemu = guestType(ctx.resource) === "qemu";
  const [memory, setMemory] = useState(effective(ctx.config, "memory") ?? "512");
  const [balloon, setBalloon] = useState(effective(ctx.config, "balloon") ?? "");
  const [swap, setSwap] = useState(effective(ctx.config, "swap") ?? "512");
  const delta = memoryChange(ctx.config, {
    memory: num(int(memory)),
    ...(qemu ? { balloon } : { swap: num(int(swap)) }),
  });
  return (
    <ChangeDialog ctx={ctx} title="Mémoire" delta={delta} onClose={onClose}>
      <Field label="Mémoire (Mio)">
        <Input type="number" value={memory} onChange={setMemory} />
      </Field>
      {qemu ? (
        <Field label="Ballooning minimum (Mio, 0 : désactivé, vide : défaut)">
          <Input type="number" value={balloon} onChange={setBalloon} />
        </Field>
      ) : (
        <Field label="Swap (Mio)">
          <Input type="number" value={swap} onChange={setSwap} />
        </Field>
      )}
    </ChangeDialog>
  );
}

const storagesFor = (caps: NodeCaps | null, content: string): string[] =>
  caps === null ? [] : caps.storages.filter((s) => s.content.includes(content)).map((s) => s.storage);

export function DiskAddDialog({ ctx, onClose }: { ctx: EditCtx; onClose: () => void }) {
  const qemu = guestType(ctx.resource) === "qemu";
  const storages = storagesFor(ctx.caps, qemu ? "images" : "rootdir");
  const [bus, setBus] = useState("scsi");
  const [storage, setStorage] = useState(storages[0] ?? "");
  const [size, setSize] = useState("8");
  const [path, setPath] = useState("/mnt/data");
  const key = nextFreeKey(ctx.config, qemu ? (bus as "scsi" | "virtio" | "sata") : "mp");
  const gib = int(size);
  const value = qemu ? `${storage}:${gib}` : `${storage}:${gib},mp=${path}`;
  const delta: ConfigDelta = key === null ? { set: {}, del: [] } : { set: { [key]: value }, del: [] };
  return (
    <ChangeDialog ctx={ctx} title="Ajouter un disque" delta={delta} onClose={onClose}>
      {qemu && (
        <Field label="Bus">
          <Select value={bus} options={opts(["scsi", "virtio", "sata"])} onChange={(o) => o && setBus(o.value)} />
        </Field>
      )}
      <Field label="Stockage">
        {storages.length > 0 ? (
          <Select value={storage} options={opts(storages)} onChange={(o) => o && setStorage(o.value)} />
        ) : (
          <Input value={storage} onChange={setStorage} />
        )}
      </Field>
      <Field label="Taille (Gio)">
        <Input type="number" value={size} onChange={setSize} />
      </Field>
      {!qemu && (
        <Field label="Point de montage">
          <Input value={path} onChange={setPath} />
        </Field>
      )}
      {key === null ? <div style={errorStyle}>Plus d’emplacement libre.</div> : <div>Emplacement : {key}</div>}
    </ChangeDialog>
  );
}

export function DiskResizeDialog({ ctx, disk, onClose }: { ctx: EditCtx; disk: DiskInfo; onClose: () => void }) {
  const [gib, setGib] = useState("1");
  const n = int(gib);
  const problem = Number.isInteger(n) && n >= 1 && n <= 65536 ? null : "Valeur entre 1 et 65536 Gio.";
  const r = ctx.resource;
  return (
    <DialogShell
      title={`Agrandir ${disk.key}`}
      problem={problem}
      submitLabel="Agrandir"
      onClose={onClose}
      onSubmit={async () => {
        const upid: string | null = await ctx.ipc.invoke(
          IPC.diskResize,
          ctx.hostId,
          r.node,
          r.type,
          r.vmid,
          disk.key,
          n,
        );
        if (upid) ctx.onTask(upid, r.node);
        ctx.reload();
      }}
    >
      <div>Taille actuelle : {disk.size ?? "?"}. L’agrandissement est irréversible.</div>
      <Field label="Ajouter (Gio)">
        <Input type="number" value={gib} onChange={setGib} />
      </Field>
    </DialogShell>
  );
}

const QEMU_MODELS = ["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"];

export function NetDialog({ ctx, existing, onClose }: { ctx: EditCtx; existing?: NetInfo; onClose: () => void }) {
  const qemu = guestType(ctx.resource) === "qemu";
  const key = existing?.key ?? nextFreeKey(ctx.config, "net");
  const bridges = ctx.caps?.bridges ?? [];
  const [model, setModel] = useState(existing?.model ?? "virtio");
  const [bridge, setBridge] = useState(existing?.bridge ?? bridges[0] ?? "vmbr0");
  const [tag, setTag] = useState(existing?.tag !== undefined ? String(existing.tag) : "");
  const [firewall, setFirewall] = useState(existing?.firewall ?? false);
  const [name, setName] = useState(existing?.options.name ?? `eth${key?.slice(3) ?? "0"}`);
  const [ip, setIp] = useState(existing?.options.ip ?? "dhcp");
  const bridgeOk = isBridgeName(bridge);
  const tagN = tag === "" ? undefined : int(tag);
  const line = netChange(guestType(ctx.resource), existing, {
    bridge,
    firewall,
    tag: tagN === undefined ? undefined : num(tagN),
    ...(qemu ? { model } : { name, ip }),
  });
  const delta: ConfigDelta = key === null || !bridgeOk ? { set: {}, del: [] } : { set: { [key]: line }, del: [] };
  const problem = key === null ? "Plus d’emplacement libre." : !bridgeOk ? "Nom de bridge invalide." : null;
  return (
    <ChangeDialog
      ctx={ctx}
      title={existing ? `Modifier ${existing.key}` : "Ajouter une carte réseau"}
      delta={delta}
      problem={problem}
      onClose={onClose}
    >
      {qemu && (
        <Field label="Modèle">
          <Select value={model} options={opts(QEMU_MODELS)} onChange={(o) => o && setModel(o.value)} />
        </Field>
      )}
      {!qemu && (
        <Field label="Nom de l’interface">
          <Input value={name} onChange={setName} />
        </Field>
      )}
      <Field label="Bridge">
        {bridges.length > 0 ? (
          <Select value={bridge} options={opts(bridges)} onChange={(o) => o && setBridge(o.value)} />
        ) : (
          <Input value={bridge} onChange={setBridge} />
        )}
      </Field>
      {!qemu && (
        <Field label="IPv4 (dhcp, manual ou adresse/masque)">
          <Input value={ip} onChange={setIp} />
        </Field>
      )}
      <Field label="VLAN (vide : aucun)">
        <Input type="number" value={tag} onChange={setTag} />
      </Field>
      <Checkbox label="Pare-feu" value={firewall} onChange={setFirewall} />
      {existing?.mac !== undefined && <div>MAC conservée : {existing.mac}</div>}
    </ChangeDialog>
  );
}

/** Mounts or changes the ISO of the CD drive: an existing drive key, or a new one. */
export function CdDialog({ ctx, driveKey, onClose }: { ctx: EditCtx; driveKey: string | null; onClose: () => void }) {
  const isos = ctx.caps?.isos ?? [];
  const key = driveKey ?? nextFreeKey(ctx.config, "sata");
  const [iso, setIso] = useState(isos[0] ?? "");
  const delta: ConfigDelta = key === null ? { set: {}, del: [] } : { set: { [key]: `${iso},media=cdrom` }, del: [] };
  const problem = key === null ? "Plus d’emplacement libre." : iso === "" ? "Choisir une ISO." : null;
  return (
    <ChangeDialog ctx={ctx} title="Changer d’ISO" delta={delta} problem={problem} onClose={onClose}>
      <Field label="ISO">
        {isos.length > 0 ? (
          <Select value={iso} options={opts(isos)} onChange={(o) => o && setIso(o.value)} />
        ) : (
          <Input value={iso} onChange={setIso} placeholder="local:iso/debian.iso" />
        )}
      </Field>
    </ChangeDialog>
  );
}

export interface FieldSpec {
  key: string;
  label: string;
  kind: "text" | "multiline" | "bool" | "select";
  options?: string[];
  /** An empty value removes the key. */
  optional?: boolean;
  hint?: string;
}

const isOn = (key: string, v: string | undefined): boolean =>
  key === "agent" ? agentIsOn(v) : v !== undefined && /^1$/.test(v);

/** One dialog for every single-key field of the Options section and the qemu hardware selects. */
export function FieldDialog({ ctx, spec, onClose }: { ctx: EditCtx; spec: FieldSpec; onClose: () => void }) {
  const current = effective(ctx.config, spec.key);
  const [text, setText] = useState(current ?? "");
  const [on, setOn] = useState(isOn(spec.key, current));
  const d: ConfigDelta = { set: {}, del: [] };
  if (spec.kind === "bool") {
    if (on) {
      if (!isOn(spec.key, current)) d.set[spec.key] = spec.key === "agent" ? agentEnabledValue(current) : "1";
    } else if (current !== undefined) d.del.push(spec.key);
  } else if (text === "") {
    if (current !== undefined) d.del.push(spec.key);
    else if (spec.optional !== true) d.set[spec.key] = "";
  } else if (text !== current) d.set[spec.key] = text;
  return (
    <ChangeDialog ctx={ctx} title={spec.label} delta={d} onClose={onClose}>
      {spec.kind === "bool" && <Checkbox label={spec.label} value={on} onChange={setOn} />}
      {spec.kind === "text" && <Input autoFocus value={text} onChange={setText} />}
      {spec.kind === "multiline" && <Input multiLine autoFocus value={text} onChange={setText} />}
      {spec.kind === "select" && (
        <Select
          value={text}
          options={opts([...(spec.optional ? [""] : []), ...(spec.options ?? [])])}
          onChange={(o) => o && setText(o.value)}
        />
      )}
      {spec.hint !== undefined && <div style={{ color: "var(--textColorSecondary)" }}>{spec.hint}</div>}
    </ChangeDialog>
  );
}
