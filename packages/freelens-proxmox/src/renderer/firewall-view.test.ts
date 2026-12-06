import { describe, expect, it } from "vitest";
import {
  accessWarning,
  activeGateProblem,
  activeMessage,
  blankToUndefined,
  draftFromForm,
  emptyRuleForm,
  fwEffectiveActive,
  moveTarget,
  needsAccessConfirm,
  optionsDiff,
  referencedGroups,
  ruleSummary,
} from "./firewall-view";

import type { FwRule } from "../common/admin/firewall";

const rule = (o: Partial<FwRule>): FwRule => ({ pos: 0, type: "in", action: "ACCEPT", enable: true, ...o });

describe("ruleSummary", () => {
  it("describes a rule", () => {
    expect(ruleSummary(rule({ proto: "tcp", dport: "8006" }))).toBe("IN ACCEPT tcp → 8006");
  });
  it("describes a group rule and a macro", () => {
    expect(ruleSummary(rule({ type: "group", action: "web" }))).toBe("GROUP web");
    expect(ruleSummary(rule({ macro: "SSH", source: "10.0.0.0/24" }))).toBe("IN ACCEPT SSH depuis 10.0.0.0/24");
  });
});

describe("accessWarning", () => {
  const web = rule({ proto: "tcp", dport: "8006" });
  const ssh = rule({ proto: "tcp", dport: "22" });
  it("warns with no rule", () => {
    expect(accessWarning([], "DROP")).not.toBeNull();
    expect(accessWarning([], undefined)).not.toBeNull();
    expect(accessWarning([], "REJECT")).not.toBeNull();
  });
  it("is silent for ACCEPT", () => {
    expect(accessWarning([], "ACCEPT")).toBeNull();
  });
  it("is silent with 8006 and 22 accepted", () => {
    expect(accessWarning([web, ssh], "DROP")).toBeNull();
  });
  it("names the port left", () => {
    const w = accessWarning([ssh], "DROP");
    expect(w).toContain("8006");
    expect(w).not.toContain("22.");
  });
  it("accepts lists, ranges and the SSH macro", () => {
    expect(accessWarning([rule({ dport: "22,8006" })], "DROP")).toBeNull();
    expect(accessWarning([rule({ dport: "8000:8100" }), rule({ macro: "SSH" })], "DROP")).toBeNull();
    expect(accessWarning([rule({ dport: "8007:8100" }), rule({ macro: "SSH" })], "DROP")).toContain("8006");
  });
  it("ignores disabled, out, udp, source restricted and non matching rules", () => {
    expect(accessWarning([rule({ dport: "22,8006", enable: false })], "DROP")).not.toBeNull();
    expect(accessWarning([rule({ dport: "22,8006", type: "out" })], "DROP")).not.toBeNull();
    expect(accessWarning([rule({ dport: "22,8006", proto: "udp" })], "DROP")).not.toBeNull();
    expect(accessWarning([rule({ dport: "22,8006", source: "10.0.0.1" })], "DROP")).not.toBeNull();
    expect(accessWarning([rule({ macro: "HTTPS" })], "DROP")).not.toBeNull();
  });
  it("lets an earlier DROP win", () => {
    const drop = rule({ action: "DROP", dport: "8006" });
    expect(accessWarning([drop, web, ssh], "DROP")).toContain("8006");
  });
  it("resolves group rules only when known", () => {
    const g = rule({ type: "group", action: "mgmt" });
    expect(accessWarning([g], "DROP")).not.toBeNull();
    expect(accessWarning([g], "DROP", { mgmt: [web, ssh] })).toBeNull();
    expect(accessWarning([{ ...g, enable: false }], "DROP", { mgmt: [web, ssh] })).not.toBeNull();
  });
});

describe("referencedGroups", () => {
  it("lists enabled groups once", () => {
    expect(
      referencedGroups([
        rule({ type: "group", action: "a" }),
        rule({ type: "group", action: "a" }),
        rule({ type: "group", action: "b", enable: false }),
        rule({}),
      ]),
    ).toEqual(["a"]);
  });
});

describe("needsAccessConfirm", () => {
  it("follows the main rule", () => {
    expect(needsAccessConfirm("cluster", {}, { enable: true }, [])).toBe(true);
    expect(needsAccessConfirm("guest", {}, { enable: true }, [])).toBe(false);
    expect(needsAccessConfirm("node", { enable: true }, { policy_in: "DROP" }, [])).toBe(true);
    expect(needsAccessConfirm("node", { enable: false }, { policy_in: "DROP" }, [])).toBe(false);
    expect(needsAccessConfirm("cluster", { enable: true }, { policy_in: "ACCEPT" }, [])).toBe(false);
    expect(needsAccessConfirm("cluster", { enable: true }, {}, ["policy_in"])).toBe(true);
  });
});

describe("optionsDiff", () => {
  it("keeps only changes", () => {
    expect(optionsDiff({ enable: false, policy_in: "DROP" }, { enable: true, policy_in: "DROP" })).toEqual({
      set: { enable: true },
      del: [],
    });
    expect(optionsDiff({ policy_in: "DROP" }, { policy_in: "" })).toEqual({ set: {}, del: ["policy_in"] });
  });
});

describe("moveTarget", () => {
  it("stops at the ends", () => {
    expect(moveTarget(0, "up", 3)).toBeNull();
    expect(moveTarget(2, "down", 3)).toBeNull();
    expect(moveTarget(1, "up", 3)).toBe(0);
    expect(moveTarget(1, "down", 3)).toBe(2);
  });
});

describe("draftFromForm", () => {
  it("leaves empty fields out and strips them from a group rule", () => {
    const f = { ...emptyRuleForm(), dport: " 22 ", proto: "tcp" };
    expect(draftFromForm(f)).toEqual({ type: "in", action: "ACCEPT", enable: true, dport: "22", proto: "tcp" });
    expect(draftFromForm({ ...f, type: "group", action: "mgmt" })).toEqual({
      type: "group",
      action: "mgmt",
      enable: true,
    });
  });
});

describe("active firewall confirmation", () => {
  it("leaves an inactive firewall alone", () => {
    expect(activeMessage("Supprimer ?", false, "w")).toBe("Supprimer ?");
    expect(activeGateProblem(false, false)).toBeNull();
  });
  it("says so and carries the warning", () => {
    expect(activeMessage("Supprimer ?", true, null)).toBe("Supprimer ? Le pare-feu est actif.");
    expect(activeMessage("Supprimer ?", true, "Risque.")).toBe("Supprimer ? Le pare-feu est actif. Risque.");
    expect(activeGateProblem(true, false)).not.toBeNull();
    expect(activeGateProblem(true, true)).toBeNull();
  });
  it("normalizes a blank select value", () => {
    expect(blankToUndefined("")).toBeUndefined();
    expect(blankToUndefined("DROP")).toBe("DROP");
    expect(blankToUndefined(true)).toBeUndefined();
  });
});

describe("fwEffectiveActive", () => {
  it("treats a node firewall as active when the node option is unset and the datacenter is on", () => {
    expect(fwEffectiveActive("node", {}, { enable: true })).toBe(true);
    expect(fwEffectiveActive("node", { enable: true }, { enable: true })).toBe(true);
  });
  it("is inactive on a node with enable off or a datacenter that is off", () => {
    expect(fwEffectiveActive("node", { enable: false }, { enable: true })).toBe(false);
    expect(fwEffectiveActive("node", {}, { enable: false })).toBe(false);
    expect(fwEffectiveActive("node", {}, undefined)).toBe(false);
  });
  it("uses the own option at the other levels", () => {
    expect(fwEffectiveActive("cluster", { enable: true }, undefined)).toBe(true);
    expect(fwEffectiveActive("cluster", {}, undefined)).toBe(false);
    expect(fwEffectiveActive("guest", { enable: true }, undefined)).toBe(true);
  });
});
