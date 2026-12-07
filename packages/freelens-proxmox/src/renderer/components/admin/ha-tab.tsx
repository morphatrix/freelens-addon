import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { HA_STATES, isHaSid, isRuleId } from "../../../common/admin/node-admin";
import { IPC_ADMIN } from "../../../common/ipc-admin";
import { cell, Field, FormShell, LoadView, notifyError, splitList, useLoad } from "./access-shared";

import type { HaResource, HaRule } from "../../../common/admin/node-admin";
import type { AdminTabProps } from "./admin-page";

const { Button, Checkbox, ConfirmDialog, Input, Select } = Renderer.Component;

const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v) : "-");

/** Asks, then runs; a failure is shown as a notification. */
function confirmThen(message: string, run: () => Promise<void>, done: () => void): void {
  ConfirmDialog.open({
    message,
    labelOk: "Supprimer",
    labelCancel: "Annuler",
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

const intOrUndefined = (s: string): number | undefined => (s.trim() === "" ? undefined : Number(s));

function ResourceForm({
  p,
  resource,
  onClose,
  onSaved,
}: {
  p: AdminTabProps;
  resource?: HaResource;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [sid, setSid] = useState(resource?.sid ?? "");
  const [state, setState] = useState(resource?.state ?? "started");
  const [maxRestart, setMaxRestart] = useState(resource?.max_restart?.toString() ?? "");
  const [maxRelocate, setMaxRelocate] = useState(resource?.max_relocate?.toString() ?? "");
  const [comment, setComment] = useState(resource?.comment ?? "");
  const mr = intOrUndefined(maxRestart);
  const ml = intOrUndefined(maxRelocate);
  const problem = !isHaSid(sid)
    ? "Identifiant invalide (vm:100 ou ct:100)."
    : (mr !== undefined && !(Number.isInteger(mr) && mr >= 0 && mr <= 10)) ||
        (ml !== undefined && !(Number.isInteger(ml) && ml >= 0 && ml <= 10))
      ? "Les essais vont de 0 à 10."
      : null;
  return (
    <FormShell
      title={resource ? `Ressource HA ${resource.sid}` : "Nouvelle ressource HA"}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(
          IPC_ADMIN.haResourceSave,
          p.hostId,
          {
            sid,
            state,
            ...(mr !== undefined ? { max_restart: mr } : {}),
            ...(ml !== undefined ? { max_relocate: ml } : {}),
            comment,
          },
          resource === undefined,
        );
        onSaved();
      }}
    >
      <Field label="Identifiant (vm:100 ou ct:100)">
        <Input value={sid} disabled={resource !== undefined} onChange={setSid} />
      </Field>
      <Field label="État demandé">
        <Select
          value={state}
          options={HA_STATES.map((s) => ({ value: s, label: s }))}
          onChange={(o) => o && setState(o.value)}
        />
      </Field>
      <Field label="Redémarrages max (0 à 10)">
        <Input value={maxRestart} onChange={setMaxRestart} />
      </Field>
      <Field label="Relocalisations max (0 à 10)">
        <Input value={maxRelocate} onChange={setMaxRelocate} />
      </Field>
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

function RuleForm({
  p,
  rule,
  onClose,
  onSaved,
}: {
  p: AdminTabProps;
  rule?: HaRule;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [id, setId] = useState(rule?.rule ?? "");
  const [type, setType] = useState<HaRule["type"]>(rule?.type ?? "node-affinity");
  const [resources, setResources] = useState((rule?.resources ?? []).join(","));
  const [nodes, setNodes] = useState((rule?.nodes ?? []).join(","));
  const [strict, setStrict] = useState(rule?.strict ?? false);
  const [affinity, setAffinity] = useState<"positive" | "negative">(rule?.affinity ?? "positive");
  const [comment, setComment] = useState(rule?.comment ?? "");
  const res = splitList(resources);
  const problem = !isRuleId(id)
    ? "Nom de règle invalide."
    : res.length === 0 || !res.every(isHaSid)
      ? "Ressources invalides (vm:100,ct:101)."
      : type === "node-affinity" && splitList(nodes).length === 0
        ? "Au moins un nœud est requis."
        : null;
  return (
    <FormShell
      title={rule ? `Règle HA ${rule.rule}` : "Nouvelle règle HA"}
      problem={problem}
      onClose={onClose}
      onSubmit={async () => {
        await p.ipc.invoke(
          IPC_ADMIN.haRuleSave,
          p.hostId,
          {
            rule: id,
            type,
            resources: res,
            comment,
            ...(type === "node-affinity" ? { nodes: splitList(nodes), strict } : { affinity }),
          },
          rule === undefined,
        );
        onSaved();
      }}
    >
      <Field label="Nom">
        <Input value={id} disabled={rule !== undefined} onChange={setId} />
      </Field>
      <Field label="Type">
        <Select
          value={type}
          isDisabled={rule !== undefined}
          options={[
            { value: "node-affinity", label: "Affinité de nœud" },
            { value: "resource-affinity", label: "Affinité de ressource" },
          ]}
          onChange={(o) => o && setType(o.value as HaRule["type"])}
        />
      </Field>
      <Field label="Ressources (séparées par des virgules)">
        <Input value={resources} onChange={setResources} />
      </Field>
      {type === "node-affinity" ? (
        <>
          <Field label="Nœuds (nom ou nom:priorité, séparés par des virgules)">
            <Input value={nodes} onChange={setNodes} />
          </Field>
          <Checkbox label="Strict" value={strict} onChange={setStrict} />
        </>
      ) : (
        <Field label="Affinité">
          <Select
            value={affinity}
            options={[
              { value: "positive", label: "Positive (ensemble)" },
              { value: "negative", label: "Négative (séparées)" },
            ]}
            onChange={(o) => o && setAffinity(o.value as "positive" | "negative")}
          />
        </Field>
      )}
      <Field label="Commentaire">
        <Input value={comment} onChange={setComment} />
      </Field>
    </FormShell>
  );
}

/** High availability: manager status, resources and rules (node and resource affinity). */
export function HaTab(p: AdminTabProps) {
  const status = useLoad(
    () => p.ipc.invoke(IPC_ADMIN.haStatus, p.hostId) as Promise<Record<string, unknown>[]>,
    [p.hostId],
  );
  const resources = useLoad(() => p.ipc.invoke(IPC_ADMIN.haResources, p.hostId) as Promise<HaResource[]>, [p.hostId]);
  const rules = useLoad(() => p.ipc.invoke(IPC_ADMIN.haRules, p.hostId) as Promise<HaRule[]>, [p.hostId]);
  const [resForm, setResForm] = useState<{ key: number; item?: HaResource } | null>(null);
  const [ruleForm, setRuleForm] = useState<{ key: number; item?: HaRule } | null>(null);
  return (
    <div>
      <h5 style={{ margin: "0 0 8px" }}>Statut</h5>
      <LoadView load={status.load}>
        {(rows) => (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <tbody>
              {rows.map((r, i) => (
                <tr key={`ha-status:${str(r.id)}:${i}`}>
                  <td style={cell}>{str(r.type)}</td>
                  <td style={cell}>{str(r.id)}</td>
                  <td style={cell}>{str(r.node)}</td>
                  <td style={cell}>{str(r.status)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </LoadView>

      <h5 style={{ margin: "16px 0 8px" }}>Ressources</h5>
      <LoadView load={resources.load}>
        {(rows) => (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <tbody>
              {rows.map((r) => (
                <tr key={`ha-resource:${r.sid}`}>
                  <td style={cell}>{r.sid}</td>
                  <td style={cell}>{r.state ?? "-"}</td>
                  <td style={cell}>
                    {r.max_restart ?? "-"} / {r.max_relocate ?? "-"}
                  </td>
                  <td style={cell}>{r.comment ?? ""}</td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <Button outlined label="Modifier" onClick={() => setResForm({ key: Date.now(), item: r })} />{" "}
                    <Button
                      accent
                      label="Supprimer"
                      onClick={() =>
                        confirmThen(
                          `Retirer ${r.sid} de la haute disponibilité ?`,
                          () => p.ipc.invoke(IPC_ADMIN.haResourceDelete, p.hostId, r.sid) as Promise<void>,
                          resources.reload,
                        )
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </LoadView>
      <div style={{ marginTop: 8 }}>
        <Button primary label="Ajouter une ressource" onClick={() => setResForm({ key: Date.now() })} />
      </div>

      <h5 style={{ margin: "16px 0 8px" }}>Règles</h5>
      <LoadView load={rules.load}>
        {(rows) => (
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <tbody>
              {rows.map((r) => (
                <tr key={`ha-rule:${r.rule}`}>
                  <td style={cell}>{r.rule}</td>
                  <td style={cell}>{r.type === "node-affinity" ? "Nœud" : "Ressource"}</td>
                  <td style={cell}>{r.resources.join(", ")}</td>
                  <td style={cell}>
                    {r.type === "node-affinity"
                      ? `${(r.nodes ?? []).join(", ")}${r.strict ? " (strict)" : ""}`
                      : r.affinity === "negative"
                        ? "séparées"
                        : "ensemble"}
                  </td>
                  <td style={{ ...cell, whiteSpace: "nowrap" }}>
                    <Button outlined label="Modifier" onClick={() => setRuleForm({ key: Date.now(), item: r })} />{" "}
                    <Button
                      accent
                      label="Supprimer"
                      onClick={() =>
                        confirmThen(
                          `Supprimer la règle ${r.rule} ?`,
                          () => p.ipc.invoke(IPC_ADMIN.haRuleDelete, p.hostId, r.rule) as Promise<void>,
                          rules.reload,
                        )
                      }
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </LoadView>
      <div style={{ marginTop: 8 }}>
        <Button primary label="Ajouter une règle" onClick={() => setRuleForm({ key: Date.now() })} />
      </div>

      {resForm !== null && (
        <ResourceForm
          key={`ha-resource-form:${resForm.key}`}
          p={p}
          {...(resForm.item ? { resource: resForm.item } : {})}
          onClose={() => setResForm(null)}
          onSaved={() => {
            setResForm(null);
            resources.reload();
            status.reload();
          }}
        />
      )}
      {ruleForm !== null && (
        <RuleForm
          key={`ha-rule-form:${ruleForm.key}`}
          p={p}
          {...(ruleForm.item ? { rule: ruleForm.item } : {})}
          onClose={() => setRuleForm(null)}
          onSaved={() => {
            setRuleForm(null);
            rules.reload();
          }}
        />
      )}
    </div>
  );
}
