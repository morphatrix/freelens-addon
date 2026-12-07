import { Renderer } from "@freelensapp/extensions";
import { useState } from "react";
import { effective } from "../../common/config";
import { agentIsOn } from "../config-edit";
import { type EditCtx, FieldDialog, type FieldSpec, guestType } from "./config-dialogs";
import { Pending, Row } from "./hardware-section";
import { ItemTable } from "./ui";

const { Button } = Renderer.Component;

export interface OptionsSectionProps {
  ctx: EditCtx;
  /** A template is shown read-only. */
  readOnly: boolean;
}

const OSTYPES = "other wxp w2k w2k3 w2k8 wvista win7 win8 win10 win11 l24 l26 solaris".split(" ");

interface Option extends FieldSpec {
  qemuOnly?: boolean;
}

const OPTIONS = (type: "qemu" | "lxc"): Option[] => [
  type === "qemu"
    ? { key: "name", label: "Nom", kind: "text" }
    : { key: "hostname", label: "Nom d’hôte", kind: "text" },
  { key: "description", label: "Description", kind: "multiline", optional: true },
  { key: "tags", label: "Tags", kind: "text", optional: true, hint: "Séparés par des points-virgules." },
  { key: "onboot", label: "Démarrage au boot", kind: "bool" },
  { key: "boot", label: "Ordre de boot", kind: "text", optional: true, hint: "Ex. order=scsi0;ide2", qemuOnly: true },
  { key: "agent", label: "Agent QEMU", kind: "bool", qemuOnly: true },
  { key: "protection", label: "Protection", kind: "bool" },
  { key: "ostype", label: "Type d’OS", kind: "select", options: OSTYPES, optional: true, qemuOnly: true },
  { key: "startup", label: "Ordre de démarrage", kind: "text", optional: true, hint: "Ex. order=1,up=30,down=60" },
];

export function OptionsSection({ ctx, readOnly }: OptionsSectionProps) {
  const type = guestType(ctx.resource);
  const [spec, setSpec] = useState<FieldSpec | null>(null);
  return (
    <div style={{ marginTop: 16 }}>
      <ItemTable>
        {OPTIONS(type)
          .filter((o) => type === "qemu" || !o.qemuOnly)
          .map((o) => {
            const entry = ctx.config.entries.find((e) => e.key === o.key);
            const v = entry?.value;
            return (
              <Row
                key={`option:${o.key}`}
                label={o.label}
                actions={readOnly ? undefined : <Button label="Modifier" onClick={() => setSpec(o)} />}
              >
                <span style={{ whiteSpace: "pre-wrap" }}>
                  {o.kind === "bool" ? (agentIsOn(v) ? "Oui" : "Non") : v === undefined || v === "" ? "-" : v}
                </span>
                <Pending entry={entry} />
              </Row>
            );
          })}
        {ctx.config.entries
          .filter((e) => /^(ci[a-z]*|ipconfig\d+|nameserver|searchdomain|sshkeys)$/.test(e.key))
          .map((e) => (
            <Row key={`ci:${e.key}`} label={e.key}>
              {effective(ctx.config, e.key) ?? "-"} (cloud-init, lecture seule)
            </Row>
          ))}
      </ItemTable>
      {spec !== null && <FieldDialog ctx={ctx} spec={spec} onClose={() => setSpec(null)} />}
    </div>
  );
}
