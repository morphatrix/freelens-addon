import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { IPC } from "../../common/types";
import { isJobComment, isSchedule, isStorageName, isVmid, parseRetention, RETENTION_KEYS } from "../../common/validate";
import { uiError } from "../format";
import { FormRow, UiScope } from "./ui";

import type { BackupCompress, BackupJob, BackupJobDraft, BackupMode, PveResource, Retention } from "../../common/types";
import type { IpcLike } from "../store";

const { Checkbox, Dialog, Input, Select, Wizard, WizardStep } = Renderer.Component;

export interface JobFormProps {
  ipc: IpcLike;
  hostId: string;
  /** Job to edit, or undefined to add one. */
  job?: BackupJob;
  /** Resources of the host: guests to select, storages to write to. */
  resources: PveResource[];
  onClose: () => void;
  onSaved: () => void;
}

const MODES: { value: BackupMode; label: string }[] = [
  { value: "snapshot", label: "Snapshot" },
  { value: "suspend", label: "Suspension" },
  { value: "stop", label: "Arrêt" },
];
const COMPRESSIONS: { value: BackupCompress; label: string }[] = [
  { value: "zstd", label: "zstd" },
  { value: "lzo", label: "lzo" },
  { value: "gzip", label: "gzip" },
  { value: "0", label: "Aucune" },
];
export const RETENTION_LABELS: Record<(typeof RETENTION_KEYS)[number], string> = {
  "keep-last": "Dernières",
  "keep-hourly": "Par heure",
  "keep-daily": "Par jour",
  "keep-weekly": "Par semaine",
  "keep-monthly": "Par mois",
  "keep-yearly": "Par an",
};

const errorStyle = { color: "var(--colorError)" } as const;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <FormRow label={label}>{children}</FormRow>;
}

/** Retention from the six text fields: empty means absent, null when a field is not an integer 0-1000. */
export function retentionFromFields(fields: Record<string, string>): Retention | null {
  const raw: Record<string, number> = {};
  for (const k of RETENTION_KEYS) {
    const t = (fields[k] ?? "").trim();
    if (t === "") continue;
    if (!/^\d{1,4}$/.test(t)) return null;
    raw[k] = Number(t);
  }
  return parseRetention(raw);
}

/** First storage of the host that accepts backups, or empty. */
function defaultStorage(resources: PveResource[]): string {
  return (
    resources
      .filter((r) => r.type === "storage" && r.storage && r.content?.split(",").includes("backup"))
      .map((r) => r.storage as string)
      .sort()[0] ?? ""
  );
}

export function JobForm({ ipc, hostId, job, resources, onClose, onSaved }: JobFormProps) {
  const [schedule, setSchedule] = useState(job?.schedule ?? "");
  const [storage, setStorage] = useState(job?.storage ?? defaultStorage(resources));
  const [all, setAll] = useState(job?.all ?? true);
  const [vmids, setVmids] = useState<number[]>(job?.vmids ?? []);
  const [mode, setMode] = useState<BackupMode>(job?.mode ?? "snapshot");
  const [compress, setCompress] = useState<BackupCompress>(job?.compress ?? "zstd");
  const [fields, setFields] = useState<Record<string, string>>(() =>
    Object.fromEntries(RETENTION_KEYS.map((k) => [k, job?.retention[k] !== undefined ? String(job.retention[k]) : ""])),
  );
  const [comment, setComment] = useState(job?.comment ?? "");
  const [enabled, setEnabled] = useState(job?.enabled ?? true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mayInterrupt = mode !== "snapshot";
  const storageNames = [
    ...new Set([
      ...resources
        .filter((r) => r.type === "storage" && r.storage && r.content?.split(",").includes("backup"))
        .map((r) => r.storage as string),
      ...(job ? [job.storage] : []),
    ]),
  ].sort();
  const guests = resources
    .filter((r) => (r.type === "qemu" || r.type === "lxc") && !r.template && r.vmid !== undefined)
    .sort((a, b) => (a.vmid as number) - (b.vmid as number));
  const known = new Set(guests.map((g) => g.vmid as number));
  // Vmids of the edited job that no guest has any more stay listed, so that saving does not drop them.
  const extra = vmids.filter((v) => !known.has(v));

  const retention = retentionFromFields(fields);
  const hint = !isSchedule(schedule)
    ? "Planification invalide : lettres, chiffres et : * , . / ~ - uniquement, 64 caractères maximum."
    : !isStorageName(storage)
      ? storageNames.length === 0
        ? "Aucun stockage de sauvegarde sur cet hôte."
        : "Choisissez un stockage."
      : !all && (vmids.length === 0 || !vmids.every(isVmid))
        ? "Sélectionnez au moins un invité."
        : retention === null
          ? "Rétention invalide : entiers de 0 à 1000."
          : !isJobComment(comment)
            ? "Commentaire invalide : une ligne, 8 Kio maximum, sans caractère de contrôle."
            : null;
  const canSave = hint === null && retention !== null && !running;

  const save = async () => {
    if (!canSave || retention === null) return;
    setRunning(true);
    setError(null);
    const draft: BackupJobDraft = {
      ...(job ? { id: job.id } : {}),
      enabled,
      schedule,
      storage,
      all,
      vmids: all ? [] : vmids,
      mode,
      compress,
      retention,
      ...(comment ? { comment } : {}),
    };
    try {
      await ipc.invoke(IPC.jobSave, hostId, draft);
      onSaved();
    } catch (e) {
      // The dialog stays open with the error, and the button is usable again.
      setError(uiError(e));
      setRunning(false);
    }
  };

  const toggle = (v: number, on: boolean) =>
    setVmids((cur) => (on ? [...new Set([...cur, v])].sort((a, b) => a - b) : cur.filter((x) => x !== v)));

  return (
    <Dialog isOpen close={onClose} modal>
      <UiScope>
        <div style={{ width: 520, maxWidth: "90vw", maxHeight: "85vh", overflow: "auto" }}>
          <Wizard
            header={<h5 style={{ margin: 0 }}>{job ? `Modifier le job ${job.id}` : "Nouveau job de sauvegarde"}</h5>}
            done={onClose}
          >
            <WizardStep
              title="Job"
              prevLabel="Annuler"
              nextLabel="Enregistrer"
              disabledNext={!canSave}
              waiting={running}
              next={() => {
                void save();
                // The dialog closes itself once saved: the wizard must not close it on a failure.
                return false;
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <Field label="Planification">
                  <Input value={schedule} onChange={setSchedule} placeholder="sun 01:00" />
                </Field>
                <div style={{ color: "var(--textColorSecondary)" }}>
                  Exemples : sun 01:00, *&#47;6:00, mon..fri 22:30
                </div>
                <Field label="Stockage">
                  <Select
                    value={storage}
                    options={storageNames.map((s) => ({ value: s, label: s }))}
                    onChange={(o) => o && setStorage(o.value)}
                  />
                </Field>
                <Checkbox label="Toutes les VM et CT" value={all} onChange={setAll} />
                {!all && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 160, overflow: "auto" }}>
                    {guests.length === 0 && extra.length === 0 && <span>Aucun invité</span>}
                    {guests.map((g) => (
                      <Checkbox
                        key={g.id}
                        label={`${g.vmid} ${g.name} (${g.type})`}
                        value={vmids.includes(g.vmid as number)}
                        onChange={(on) => toggle(g.vmid as number, on)}
                      />
                    ))}
                    {extra.map((v) => (
                      <Checkbox key={v} label={`${v} (introuvable)`} value onChange={(on) => toggle(v, on)} />
                    ))}
                  </div>
                )}
                <Field label="Mode">
                  <Select value={mode} options={MODES} onChange={(o) => o && setMode(o.value)} />
                </Field>
                {mayInterrupt && (
                  <div style={{ color: "var(--textColorSecondary)" }}>
                    En mode {mode === "stop" ? "Arrêt" : "Suspension"}, les invités en marche sont{" "}
                    {mode === "stop" ? "arrêtés" : "suspendus"} pendant la sauvegarde.
                  </div>
                )}
                <Field label="Compression">
                  <Select value={compress} options={COMPRESSIONS} onChange={(o) => o && setCompress(o.value)} />
                </Field>
                <div>Rétention (vide : non définie)</div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8 }}>
                  {RETENTION_KEYS.map((k) => (
                    <Field key={k} label={RETENTION_LABELS[k]}>
                      <Input value={fields[k] ?? ""} onChange={(v) => setFields((cur) => ({ ...cur, [k]: v }))} />
                    </Field>
                  ))}
                </div>
                <Field label="Commentaire">
                  <Input value={comment} onChange={setComment} placeholder="Facultatif" />
                </Field>
                <Checkbox label="Actif" value={enabled} onChange={setEnabled} />
                {hint !== null && <div style={errorStyle}>{hint}</div>}
                {error !== null && <div style={errorStyle}>{error}</div>}
              </div>
            </WizardStep>
          </Wizard>
        </div>
      </UiScope>
    </Dialog>
  );
}
