import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { FW_ACTIONS, FW_LOG_LEVELS, FW_PROTOS } from "../../../common/admin/firewall";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { draftFromForm, emptyRuleForm, formFromRule, ruleFormProblem } from "../../firewall-view";
import { Field, FormShell, LoadView, useLoad } from "./access-shared";

import type { FwGroup, FwMacro, FwRule, FwScope } from "../../../common/admin/firewall";
import type { RuleForm } from "../../firewall-view";
import type { IpcLike } from "../../store";

const { Checkbox, Input, Select } = Renderer.Component;

const opts = (values: readonly string[], blank?: string) => [
  ...(blank !== undefined ? [{ value: "", label: blank }] : []),
  ...values.map((v) => ({ value: v, label: v })),
];

export interface RuleDialogProps {
  ipc: IpcLike;
  hostId: string;
  scope: FwScope;
  /** Rule being edited; absent for a new one. */
  rule?: FwRule;
  /** Digest read with the list; passed back as is. */
  digest: string;
  /** The firewall of this level is active: the change needs an explicit confirmation. */
  active: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function RuleDialog({ ipc, hostId, scope, rule, digest, active, onClose, onSaved }: RuleDialogProps) {
  const [form, setForm] = useState<RuleForm>(rule ? formFromRule(rule) : emptyRuleForm());
  const [confirmed, setConfirmed] = useState(false);
  const lists = useLoad<{ macros: FwMacro[]; groups: FwGroup[] }>(async () => {
    const [macros, groups] = await Promise.all([
      ipc.invoke(IPC_ADMIN.fwMacros, hostId),
      scope.kind === "group" ? Promise.resolve([]) : ipc.invoke(IPC_ADMIN.fwGroups, hostId),
    ]);
    return { macros, groups };
  }, [hostId]);
  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => setForm((f) => ({ ...f, [k]: v }));
  const isGroup = form.type === "group";
  const problem =
    ruleFormProblem(form) ?? (active && !confirmed ? "Confirmer la modification d’un pare-feu actif." : null);
  const types = scope.kind === "group" ? ["in", "out"] : ["in", "out", "group"];
  return (
    <FormShell
      title={rule ? `Règle ${rule.pos}` : "Nouvelle règle"}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await ipc.invoke(IPC_ADMIN.fwRuleSave, hostId, scope, draftFromForm(form), rule?.pos, digest);
        onSaved();
      }}
    >
      <LoadView load={lists.load}>
        {({ macros, groups }) => (
          <>
            <Field label="Type">
              <Select
                value={form.type as string}
                options={opts(types)}
                onChange={(o) => {
                  if (!o) return;
                  const type = o.value as RuleForm["type"];
                  setForm((f) => ({ ...f, type, action: type === "group" ? (groups[0]?.group ?? "") : "ACCEPT" }));
                }}
              />
            </Field>
            <Field label={isGroup ? "Groupe de sécurité" : "Action"}>
              <Select
                value={form.action}
                options={isGroup ? opts(groups.map((g) => g.group)) : opts(FW_ACTIONS)}
                onChange={(o) => o && set("action", o.value)}
              />
            </Field>
            <Checkbox label="Active" value={form.enable} onChange={(v) => set("enable", v)} />
            {!isGroup && (
              <>
                <Field label="Macro">
                  <Select
                    value={form.macro}
                    options={opts(
                      macros.map((m) => m.macro),
                      "(aucune)",
                    )}
                    onChange={(o) => o && set("macro", o.value)}
                  />
                </Field>
                <Field label="Protocole">
                  <Select
                    value={form.proto}
                    options={opts(FW_PROTOS, "(tous)")}
                    onChange={(o) => o && set("proto", o.value)}
                  />
                </Field>
                <Field label="Source (IP, CIDR, alias ou +ipset)">
                  <Input value={form.source} onChange={(v) => set("source", v)} />
                </Field>
                <Field label="Destination">
                  <Input value={form.dest} onChange={(v) => set("dest", v)} />
                </Field>
                <Field label="Port source">
                  <Input value={form.sport} onChange={(v) => set("sport", v)} />
                </Field>
                <Field label="Port destination (ex. 22,8000:8100)">
                  <Input value={form.dport} onChange={(v) => set("dport", v)} />
                </Field>
                <Field label="Journal">
                  <Select
                    value={form.log}
                    options={opts(FW_LOG_LEVELS, "(défaut)")}
                    onChange={(o) => o && set("log", o.value)}
                  />
                </Field>
              </>
            )}
            <Field label="Interface">
              <Input value={form.iface} onChange={(v) => set("iface", v)} />
            </Field>
            <Field label="Commentaire">
              <Input value={form.comment} onChange={(v) => set("comment", v)} />
            </Field>
            {active && (
              <Checkbox
                label="Je confirme la modification sur un pare-feu actif"
                value={confirmed}
                onChange={setConfirmed}
              />
            )}
          </>
        )}
      </LoadView>
    </FormShell>
  );
}
