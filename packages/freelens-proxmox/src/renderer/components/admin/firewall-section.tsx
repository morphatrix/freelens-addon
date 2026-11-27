import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { FW_ACTIONS, FW_LOG_LEVELS, isCidr, isEntryCidr, isFwName } from "../../../common/admin/firewall";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import {
  accessWarning,
  moveTarget,
  needsAccessConfirm,
  optionsDiff,
  referencedGroups,
  ruleSummary,
} from "../../firewall-view";
import { cell, Field, FormShell, LoadView, notifyError, useLoad } from "./access-shared";
import { RuleDialog } from "./fw-rule-dialog";

import type {
  FwAlias,
  FwIpset,
  FwIpsetEntry,
  FwLevel,
  FwOptions,
  FwRule,
  FwScope,
} from "../../../common/admin/firewall";
import type { IpcLike } from "../../store";

const { Button, Checkbox, ConfirmDialog, Input, Select } = Renderer.Component;

export interface FwProps {
  ipc: IpcLike;
  hostId: string;
}

/** Asks, then runs; a failure is shown as a notification. */
export function confirmDelete(message: string, run: () => Promise<void>, done: () => void): void {
  ConfirmDialog.open({
    message,
    labelOk: "Supprimer",
    ok: async () => {
      try {
        await run();
        done();
      } catch (e) {
        notifyError(e);
      }
    },
  });
}

const table = { width: "100%", borderCollapse: "collapse" } as const;
const subtitle = { margin: "16px 0 8px" } as const;

interface OptionField {
  key: string;
  label: string;
  kind: "bool" | "policy" | "loglevel" | "text";
}

const FIELDS: Record<FwLevel, OptionField[]> = {
  cluster: [
    { key: "enable", label: "Pare-feu actif", kind: "bool" },
    { key: "policy_in", label: "Politique entrante", kind: "policy" },
    { key: "policy_out", label: "Politique sortante", kind: "policy" },
    { key: "ebtables", label: "ebtables", kind: "bool" },
    { key: "log_ratelimit", label: "Limite de journal (enable=1,rate=1/second,burst=5)", kind: "text" },
  ],
  node: [
    { key: "enable", label: "Pare-feu actif", kind: "bool" },
    { key: "log_level_in", label: "Journal entrant", kind: "loglevel" },
    { key: "log_level_out", label: "Journal sortant", kind: "loglevel" },
    { key: "nosmurfs", label: "nosmurfs", kind: "bool" },
    { key: "tcpflags", label: "tcpflags", kind: "bool" },
    { key: "ndp", label: "NDP", kind: "bool" },
  ],
  guest: [
    { key: "enable", label: "Pare-feu actif", kind: "bool" },
    { key: "dhcp", label: "DHCP", kind: "bool" },
    { key: "ipfilter", label: "Filtre IP", kind: "bool" },
    { key: "macfilter", label: "Filtre MAC", kind: "bool" },
    { key: "ndp", label: "NDP", kind: "bool" },
    { key: "radv", label: "Annonces de routeur", kind: "bool" },
    { key: "policy_in", label: "Politique entrante", kind: "policy" },
    { key: "policy_out", label: "Politique sortante", kind: "policy" },
    { key: "log_level_in", label: "Journal entrant", kind: "loglevel" },
    { key: "log_level_out", label: "Journal sortant", kind: "loglevel" },
  ],
};

const levelOf = (s: FwScope): FwLevel => (s.kind === "node" ? "node" : s.kind === "guest" ? "guest" : "cluster");

interface AccessContext {
  rules: FwRule[];
  groups: Record<string, FwRule[]>;
  clusterPolicy: string | undefined;
}

/** Rules that apply at this level (cluster rules too for a node) and the groups they use. */
async function loadAccessContext(ipc: IpcLike, hostId: string, scope: FwScope): Promise<AccessContext> {
  const own: FwRule[] = await ipc.invoke(IPC_ADMIN.fwRules, hostId, scope);
  let rules = own;
  let clusterPolicy: string | undefined;
  if (scope.kind === "node") {
    const [cr, co] = await Promise.all([
      ipc.invoke(IPC_ADMIN.fwRules, hostId, { kind: "cluster" }),
      ipc.invoke(IPC_ADMIN.fwOptions, hostId, { kind: "cluster" }),
    ]);
    rules = [...(cr as FwRule[]), ...own];
    clusterPolicy = (co as { options: FwOptions }).options.policy_in as string | undefined;
  }
  const groups: Record<string, FwRule[]> = {};
  for (const name of referencedGroups(rules)) {
    try {
      groups[name] = await ipc.invoke(IPC_ADMIN.fwRules, hostId, { kind: "group", group: name });
    } catch {
      // Unresolved group: its rules do not count, so the warning stays.
    }
  }
  return { rules, groups, clusterPolicy };
}

interface OptionsDialogProps extends FwProps {
  scope: FwScope;
  current: FwOptions;
  digest: string | undefined;
  onClose: () => void;
  onSaved: () => void;
}

function OptionsDialog({ ipc, hostId, scope, current, digest, onClose, onSaved }: OptionsDialogProps) {
  const level = levelOf(scope);
  const [draft, setDraft] = useState<FwOptions>({ ...current });
  const [confirmed, setConfirmed] = useState(false);
  const ctx = useLoad<AccessContext | null>(
    () => (level === "guest" ? Promise.resolve(null) : loadAccessContext(ipc, hostId, scope)),
    [hostId],
  );
  const { set, del } = optionsDiff(current, draft);
  const needs = needsAccessConfirm(level, current, set, del);
  const active = current.enable === true || set.enable === true;
  const gate = needs || (active && (Object.keys(set).length > 0 || del.length > 0));
  const policy = level === "cluster" ? ((draft.policy_in as string | undefined) ?? undefined) : undefined;
  const warning =
    needs && ctx.load.status === "ok" && ctx.load.data !== null
      ? accessWarning(
          ctx.load.data.rules,
          level === "node" ? ctx.load.data.clusterPolicy : policy,
          ctx.load.data.groups,
        )
      : null;
  const problem =
    digest === undefined
      ? "Digest absent, recharger."
      : Object.keys(set).length === 0 && del.length === 0
        ? "Aucune modification."
        : needs && ctx.load.status !== "ok"
          ? "Vérification de l’accès en cours."
          : gate && !confirmed
            ? needs
              ? "Cocher « J’ai vérifié l’accès »."
              : "Confirmer la modification d’un pare-feu actif."
            : null;
  const put = (k: string, v: boolean | string | undefined) => setDraft((d) => ({ ...d, [k]: v }));
  return (
    <FormShell
      title="Options du pare-feu"
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await ipc.invoke(IPC_ADMIN.fwOptionsSet, hostId, scope, set, del, digest, needs && confirmed);
        onSaved();
      }}
    >
      {FIELDS[level].map((f) =>
        f.kind === "bool" ? (
          <Checkbox
            key={`fw-opt:${f.key}`}
            label={f.label}
            value={draft[f.key] === true}
            onChange={(v) => put(f.key, v)}
          />
        ) : f.kind === "text" ? (
          <Field key={`fw-opt:${f.key}`} label={f.label}>
            <Input value={(draft[f.key] as string | undefined) ?? ""} onChange={(v) => put(f.key, v)} />
          </Field>
        ) : (
          <Field key={`fw-opt:${f.key}`} label={f.label}>
            <Select
              value={(draft[f.key] as string | undefined) ?? ""}
              options={[
                { value: "", label: "(défaut)" },
                ...(f.kind === "policy" ? FW_ACTIONS : FW_LOG_LEVELS).map((v) => ({ value: v, label: v })),
              ]}
              onChange={(o) => o && put(f.key, o.value)}
            />
          </Field>
        ),
      )}
      {needs && (
        <div style={{ color: "var(--colorWarning)" }}>
          {ctx.load.status === "error"
            ? `Règles d’accès non vérifiées : ${ctx.load.message}`
            : (warning ?? "Une règle d’accès pour 8006 et 22 a été détectée.")}
        </div>
      )}
      {gate && (
        <Checkbox
          label={needs ? "J’ai vérifié l’accès" : "Je confirme la modification sur un pare-feu actif"}
          value={confirmed}
          onChange={setConfirmed}
        />
      )}
    </FormShell>
  );
}

function OptionsView({
  p,
  scope,
  options,
  digest,
  reload,
}: {
  p: FwProps;
  scope: FwScope;
  options: FwOptions;
  digest: string | undefined;
  reload: () => void;
}) {
  const [form, setForm] = useState<number | null>(null);
  return (
    <div>
      <h5 style={subtitle}>Options du pare-feu</h5>
      <table style={table}>
        <tbody>
          {FIELDS[levelOf(scope)].map((f) => {
            const v = options[f.key];
            return (
              <tr key={`fw-optrow:${f.key}`}>
                <td style={cell}>{f.label}</td>
                <td style={cell}>{f.kind === "bool" ? (v === true ? "Oui" : "Non") : ((v as string) ?? "-")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <Button label="Modifier" onClick={() => setForm(Date.now())} />
      {form !== null && (
        <OptionsDialog
          key={`fw-options-dialog:${form}`}
          {...p}
          scope={scope}
          current={options}
          digest={digest}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            reload();
          }}
        />
      )}
    </div>
  );
}

/** Rules of a scope, in order, with move, edit and delete. */
export function RulesView({
  p,
  scope,
  fallbackDigest,
  active,
}: {
  p: FwProps;
  scope: FwScope;
  /** Digest of the file, used when the list is empty. */
  fallbackDigest: string | undefined;
  active: boolean;
}) {
  const key = JSON.stringify(scope);
  const { load, reload } = useLoad<FwRule[]>(() => p.ipc.invoke(IPC_ADMIN.fwRules, p.hostId, scope), [p.hostId, key]);
  const [form, setForm] = useState<{ key: number; rule?: FwRule } | null>(null);
  const move = (rules: FwRule[], r: FwRule, dir: "up" | "down") => {
    const to = moveTarget(r.pos, dir, rules.length);
    const digest = rules[0]?.digest;
    if (to === null || digest === undefined) return;
    const run = async () => {
      try {
        await p.ipc.invoke(IPC_ADMIN.fwRuleMove, p.hostId, scope, r.pos, to, digest);
        reload();
      } catch (e) {
        notifyError(e);
      }
    };
    if (!active) void run();
    else
      ConfirmDialog.open({
        message: `Déplacer la règle ${r.pos} vers la position ${to} sur un pare-feu actif ?`,
        labelOk: "Déplacer",
        ok: run,
      });
  };
  return (
    <div>
      <h5 style={subtitle}>Règles</h5>
      <LoadView load={load}>
        {(rules) => {
          const digest = rules[0]?.digest ?? fallbackDigest;
          return (
            <>
              <table style={table}>
                <thead>
                  <tr>
                    <th style={cell}>#</th>
                    <th style={cell}>Règle</th>
                    <th style={cell}>Actif</th>
                    <th style={cell}>Commentaire</th>
                    <th style={cell} />
                  </tr>
                </thead>
                <tbody>
                  {rules.map((r) => (
                    <tr key={`fw-rule:${key}:${r.pos}`}>
                      <td style={cell}>{r.pos}</td>
                      <td style={cell}>{ruleSummary(r)}</td>
                      <td style={cell}>{r.enable ? "Oui" : "Non"}</td>
                      <td style={cell}>{r.comment ?? "-"}</td>
                      <td style={{ ...cell, whiteSpace: "nowrap" }}>
                        <Button
                          label="Haut"
                          disabled={moveTarget(r.pos, "up", rules.length) === null}
                          onClick={() => move(rules, r, "up")}
                        />{" "}
                        <Button
                          label="Bas"
                          disabled={moveTarget(r.pos, "down", rules.length) === null}
                          onClick={() => move(rules, r, "down")}
                        />{" "}
                        <Button label="Modifier" onClick={() => setForm({ key: Date.now(), rule: r })} />{" "}
                        <Button
                          label="Supprimer"
                          onClick={() =>
                            confirmDelete(
                              `Supprimer la règle ${r.pos} (${ruleSummary(r)}) ?`,
                              async () => {
                                if (digest === undefined) throw new Error("digest absent");
                                await p.ipc.invoke(IPC_ADMIN.fwRuleDelete, p.hostId, scope, r.pos, digest);
                              },
                              reload,
                            )
                          }
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div style={{ marginTop: 8 }}>
                <Button
                  primary
                  label="Ajouter une règle"
                  disabled={digest === undefined}
                  onClick={() => setForm({ key: Date.now() })}
                />
              </div>
              {form && digest !== undefined && (
                <RuleDialog
                  key={`fw-rule-dialog:${form.key}`}
                  ipc={p.ipc}
                  hostId={p.hostId}
                  scope={scope}
                  {...(form.rule ? { rule: form.rule } : {})}
                  digest={digest}
                  active={active}
                  onClose={() => setForm(null)}
                  onSaved={() => {
                    setForm(null);
                    reload();
                  }}
                />
              )}
            </>
          );
        }}
      </LoadView>
    </div>
  );
}

function AliasForm({
  p,
  scope,
  alias,
  onClose,
  onSaved,
}: {
  p: FwProps;
  scope: FwScope;
  alias?: FwAlias;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(alias?.name ?? "");
  const [cidr, setCidr] = useState(alias?.cidr ?? "");
  const [comment, setComment] = useState(alias?.comment ?? "");
  const problem = !isFwName(name) ? "Nom invalide." : !isCidr(cidr.trim()) ? "Adresse ou CIDR invalide." : null;
  return (
    <FormShell
      title={alias ? `Alias ${alias.name}` : "Nouvel alias"}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(
          IPC_ADMIN.fwAliasSave,
          p.hostId,
          scope,
          { name, cidr: cidr.trim(), ...(comment !== "" ? { comment } : {}) },
          alias === undefined,
          alias?.digest,
        );
        onSaved();
      }}
    >
      <Field label="Nom">
        <Input value={name} disabled={alias !== undefined} onChange={setName} />
      </Field>
      <Field label="Adresse ou CIDR">
        <Input value={cidr} onChange={setCidr} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

function AliasesView({ p, scope }: { p: FwProps; scope: FwScope }) {
  const key = JSON.stringify(scope);
  const { load, reload } = useLoad<FwAlias[]>(
    () => p.ipc.invoke(IPC_ADMIN.fwAliases, p.hostId, scope),
    [p.hostId, key],
  );
  const [form, setForm] = useState<{ key: number; alias?: FwAlias } | null>(null);
  return (
    <div>
      <h5 style={subtitle}>Alias</h5>
      <LoadView load={load}>
        {(aliases) => (
          <>
            <table style={table}>
              <tbody>
                {aliases.map((a) => (
                  <tr key={`fw-alias:${key}:${a.name}`}>
                    <td style={cell}>{a.name}</td>
                    <td style={cell}>{a.cidr}</td>
                    <td style={cell}>{a.comment ?? "-"}</td>
                    <td style={{ ...cell, whiteSpace: "nowrap" }}>
                      <Button label="Modifier" onClick={() => setForm({ key: Date.now(), alias: a })} />{" "}
                      <Button
                        label="Supprimer"
                        onClick={() =>
                          confirmDelete(
                            `Supprimer l’alias ${a.name} ?`,
                            async () => {
                              if (a.digest === undefined) throw new Error("digest absent");
                              await p.ipc.invoke(IPC_ADMIN.fwAliasDelete, p.hostId, scope, a.name, a.digest);
                            },
                            reload,
                          )
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ marginTop: 8 }}>
              <Button primary label="Ajouter un alias" onClick={() => setForm({ key: Date.now() })} />
            </div>
            {form && (
              <AliasForm
                key={`fw-alias-form:${form.key}`}
                p={p}
                scope={scope}
                {...(form.alias ? { alias: form.alias } : {})}
                onClose={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </>
        )}
      </LoadView>
    </div>
  );
}

function IpsetForm({
  p,
  scope,
  onClose,
  onSaved,
}: {
  p: FwProps;
  scope: FwScope;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [comment, setComment] = useState("");
  return (
    <FormShell
      title="Nouvel IPset"
      problem={isFwName(name) ? null : "Nom invalide."}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.fwIpsetSave, p.hostId, scope, name, comment === "" ? undefined : comment);
        onSaved();
      }}
    >
      <Field label="Nom">
        <Input value={name} onChange={setName} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

function EntryForm({
  p,
  scope,
  name,
  onClose,
  onSaved,
}: {
  p: FwProps;
  scope: FwScope;
  name: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [cidr, setCidr] = useState("");
  const [comment, setComment] = useState("");
  const [nomatch, setNomatch] = useState(false);
  return (
    <FormShell
      title={`Nouvelle entrée de ${name}`}
      problem={isEntryCidr(cidr.trim()) ? null : "Adresse ou CIDR invalide."}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(IPC_ADMIN.fwIpsetEntryAdd, p.hostId, scope, name, {
          cidr: cidr.trim(),
          nomatch,
          ...(comment !== "" ? { comment } : {}),
        });
        onSaved();
      }}
    >
      <Field label="Adresse ou CIDR">
        <Input value={cidr} onChange={setCidr} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
      <Checkbox label="Exclure (nomatch)" value={nomatch} onChange={setNomatch} />
    </FormShell>
  );
}

function IpsetEntries({ p, scope, name }: { p: FwProps; scope: FwScope; name: string }) {
  const key = JSON.stringify(scope);
  const { load, reload } = useLoad<FwIpsetEntry[]>(
    () => p.ipc.invoke(IPC_ADMIN.fwIpsetEntries, p.hostId, scope, name),
    [p.hostId, key, name],
  );
  const [form, setForm] = useState<number | null>(null);
  return (
    <div style={{ marginLeft: 16 }}>
      <LoadView load={load}>
        {(entries) => (
          <>
            <table style={table}>
              <tbody>
                {entries.map((e) => (
                  <tr key={`fw-entry:${key}:${name}:${e.cidr}`}>
                    <td style={cell}>{e.cidr}</td>
                    <td style={cell}>{e.nomatch ? "exclu" : ""}</td>
                    <td style={cell}>{e.comment ?? "-"}</td>
                    <td style={cell}>
                      <Button
                        label="Supprimer"
                        onClick={() =>
                          confirmDelete(
                            `Supprimer l’entrée ${e.cidr} de ${name} ?`,
                            async () => {
                              if (e.digest === undefined) throw new Error("digest absent");
                              await p.ipc.invoke(IPC_ADMIN.fwIpsetEntryDelete, p.hostId, scope, name, e.cidr, e.digest);
                            },
                            reload,
                          )
                        }
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Button label="Ajouter une entrée" onClick={() => setForm(Date.now())} />
            {form !== null && (
              <EntryForm
                key={`fw-entry-form:${form}`}
                p={p}
                scope={scope}
                name={name}
                onClose={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </>
        )}
      </LoadView>
    </div>
  );
}

function IpsetsView({ p, scope }: { p: FwProps; scope: FwScope }) {
  const key = JSON.stringify(scope);
  const { load, reload } = useLoad<FwIpset[]>(() => p.ipc.invoke(IPC_ADMIN.fwIpsets, p.hostId, scope), [p.hostId, key]);
  const [form, setForm] = useState<number | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <h5 style={subtitle}>IPsets</h5>
      <LoadView load={load}>
        {(sets) => (
          <>
            {sets.map((s) => (
              <div key={`fw-ipset:${key}:${s.name}`}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0" }}>
                  <span style={{ flex: 1 }}>
                    {s.name}
                    {s.comment !== undefined ? ` (${s.comment})` : ""}
                  </span>
                  <Button
                    label={open === s.name ? "Masquer" : "Entrées"}
                    onClick={() => setOpen(open === s.name ? null : s.name)}
                  />
                  <Button
                    label="Supprimer"
                    onClick={() =>
                      confirmDelete(
                        `Supprimer l’IPset ${s.name} et ses entrées ?`,
                        () => p.ipc.invoke(IPC_ADMIN.fwIpsetDelete, p.hostId, scope, s.name),
                        reload,
                      )
                    }
                  />
                </div>
                {open === s.name && <IpsetEntries p={p} scope={scope} name={s.name} />}
              </div>
            ))}
            <div style={{ marginTop: 8 }}>
              <Button primary label="Ajouter un IPset" onClick={() => setForm(Date.now())} />
            </div>
            {form !== null && (
              <IpsetForm
                key={`fw-ipset-form:${form}`}
                p={p}
                scope={scope}
                onClose={() => setForm(null)}
                onSaved={() => {
                  setForm(null);
                  reload();
                }}
              />
            )}
          </>
        )}
      </LoadView>
    </div>
  );
}

/** Options, rules, aliases and IPsets of one level (datacenter, node or guest). */
export function FirewallPanel({ ipc, hostId, scope }: FwProps & { scope: FwScope }) {
  const key = JSON.stringify(scope);
  const p = { ipc, hostId };
  const { load, reload } = useLoad<{ options: FwOptions; digest?: string }>(
    () => ipc.invoke(IPC_ADMIN.fwOptions, hostId, scope),
    [hostId, key],
  );
  return (
    <LoadView load={load}>
      {(o) => (
        <>
          <OptionsView p={p} scope={scope} options={o.options} digest={o.digest} reload={reload} />
          <RulesView
            key={`fw-rules:${key}`}
            p={p}
            scope={scope}
            fallbackDigest={o.digest}
            active={o.options.enable === true}
          />
          <AliasesView p={p} scope={scope} />
          <IpsetsView p={p} scope={scope} />
        </>
      )}
    </LoadView>
  );
}

/** Firewall section of a guest detail: one level, the guest's own. */
export function FirewallSection({
  ipc,
  hostId,
  node,
  type,
  vmid,
}: FwProps & { node: string; type: "qemu" | "lxc"; vmid: number }) {
  return (
    <div style={{ marginTop: 16 }}>
      <h5 style={{ margin: "0 0 8px" }}>Pare-feu</h5>
      <FirewallPanel ipc={ipc} hostId={hostId} scope={{ kind: "guest", node, type, vmid }} />
    </div>
  );
}
