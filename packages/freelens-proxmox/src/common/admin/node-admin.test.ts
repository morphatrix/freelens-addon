import { describe, expect, it } from "vitest";
import {
  checkHaResource,
  checkHaRule,
  checkJournal,
  checkSyslog,
  isCephMissing,
  isPackageName,
  parseHaResources,
  parseHaRules,
  parseServices,
  parseUpdates,
  pemCertificates,
  pemKey,
} from "./node-admin";

describe("ha resources", () => {
  it("accepts vm and ct sids and builds params", () => {
    expect(checkHaResource({ sid: "vm:100", state: "started", max_restart: 3, max_relocate: 0, comment: "x" })).toEqual(
      {
        sid: "vm:100",
        params: { state: "started", max_restart: 3, max_relocate: 0, comment: "x" },
        cleared: [],
      },
    );
    expect(checkHaResource({ sid: "ct:2001" }).sid).toBe("ct:2001");
  });
  it("refuses bad sid, state and bounds", () => {
    for (const sid of ["vm:1", "vm:100;x", "lxc:100", "vm:", 100, undefined, "vm:100/../x"])
      expect(() => checkHaResource({ sid })).toThrow("ressource invalide");
    expect(() => checkHaResource({ sid: "vm:100", state: "running" })).toThrow("etat invalide");
    expect(() => checkHaResource({ sid: "vm:100", max_restart: 11 })).toThrow("max_restart invalide");
    expect(() => checkHaResource({ sid: "vm:100", max_relocate: -1 })).toThrow("max_relocate invalide");
    expect(() => checkHaResource({ sid: "vm:100", max_relocate: 1.5 })).toThrow("max_relocate invalide");
    expect(() => checkHaResource(null)).toThrow("ressource invalide");
  });
  it("empty comment is cleared", () => {
    expect(checkHaResource({ sid: "vm:100", comment: "" })).toMatchObject({ params: {}, cleared: ["comment"] });
  });
});

describe("ha rules", () => {
  it("node-affinity", () => {
    expect(
      checkHaRule({
        rule: "prefer-a",
        type: "node-affinity",
        resources: ["vm:100", "ct:101"],
        nodes: ["pve1:2", "pve2"],
        strict: true,
        comment: "c",
      }),
    ).toEqual({
      rule: "prefer-a",
      type: "node-affinity",
      params: { resources: "vm:100,ct:101", nodes: "pve1:2,pve2", strict: 1, comment: "c" },
      cleared: [],
    });
  });
  it("resource-affinity", () => {
    expect(
      checkHaRule({ rule: "apart", type: "resource-affinity", resources: ["vm:100", "vm:101"], affinity: "negative" }),
    ).toMatchObject({ type: "resource-affinity", params: { resources: "vm:100,vm:101", affinity: "negative" } });
  });
  it("refuses forged values", () => {
    const base = { rule: "r1", type: "node-affinity", resources: ["vm:100"], nodes: ["pve1"] };
    expect(() => checkHaRule({ ...base, rule: "1bad" })).toThrow("regle invalide");
    expect(() => checkHaRule({ ...base, rule: "a" })).toThrow("regle invalide");
    expect(() => checkHaRule({ ...base, type: "colocation" })).toThrow("type de regle invalide");
    expect(() => checkHaRule({ ...base, resources: [] })).toThrow("ressource invalide");
    expect(() => checkHaRule({ ...base, resources: ["vm:100,vm:101"] })).toThrow("ressource invalide");
    expect(() => checkHaRule({ ...base, nodes: [] })).toThrow("noeud invalide");
    expect(() => checkHaRule({ ...base, nodes: ["pve1:5000"] })).toThrow("noeud invalide");
    expect(() => checkHaRule({ ...base, nodes: ["a;b"] })).toThrow("noeud invalide");
    expect(() => checkHaRule({ ...base, strict: "1" })).toThrow("parametre invalide");
    expect(() => checkHaRule({ ...base, affinity: "positive" })).toThrow("parametre invalide");
    expect(() =>
      checkHaRule({ rule: "r1", type: "resource-affinity", resources: ["vm:100"], affinity: "both" }),
    ).toThrow("affinite invalide");
    expect(() => checkHaRule({ rule: "r1", type: "resource-affinity", resources: ["vm:100"], nodes: ["a"] })).toThrow(
      "parametre invalide",
    );
  });
});

describe("parsers", () => {
  it("parses ha resources and rules", () => {
    expect(parseHaResources([{ sid: "vm:100", state: "started", max_restart: 1, digest: "d" }, { x: 1 }])).toEqual([
      { sid: "vm:100", state: "started", max_restart: 1 },
    ]);
    expect(
      parseHaRules([
        { rule: "r1", type: "node-affinity", resources: "vm:100,ct:101", nodes: "pve1:1,pve2", strict: 1 },
        { rule: "r2", type: "resource-affinity", resources: "vm:1", affinity: "negative" },
        { rule: "r3", type: "weird", resources: "vm:1" },
      ]),
    ).toEqual([
      { rule: "r1", type: "node-affinity", resources: ["vm:100", "ct:101"], nodes: ["pve1:1", "pve2"], strict: true },
      { rule: "r2", type: "resource-affinity", resources: ["vm:1"], affinity: "negative" },
    ]);
    expect(parseHaRules(null)).toEqual([]);
  });
  it("parses services", () => {
    expect(
      parseServices([
        { service: "chrony", name: "chrony", desc: "Chrony", state: "running", "active-state": "active" },
        { name: "corosync", state: "stopped" },
        { desc: "no name" },
      ]),
    ).toEqual([
      { name: "chrony", desc: "Chrony", state: "running" },
      { name: "corosync", state: "stopped" },
    ]);
  });
  it("parses updates", () => {
    expect(
      parseUpdates([
        { Package: "cifs-utils", Title: "t", Version: "2", OldVersion: "1", Origin: "Debian", Priority: "optional" },
        { Title: "x" },
      ]),
    ).toEqual([
      { name: "cifs-utils", title: "t", version: "2", oldVersion: "1", origin: "Debian", priority: "optional" },
    ]);
  });
});

describe("checks", () => {
  it("package names", () => {
    expect(isPackageName("cifs-utils")).toBe(true);
    expect(isPackageName("libc6")).toBe(true);
    expect(isPackageName("g++")).toBe(true);
    for (const n of ["-x", "a", "A", "a b", "a;b", "../x", "", 3]) expect(isPackageName(n)).toBe(false);
  });
  it("journal", () => {
    expect(checkJournal({ lastentries: 5000 })).toEqual({ lastentries: 5000 });
    expect(checkJournal({ since: 10, until: 20 })).toEqual({ since: 10, until: 20 });
    expect(checkJournal({ since: 10 })).toEqual({ since: 10 });
    for (const o of [
      { lastentries: 6000 },
      { lastentries: 0 },
      { lastentries: 1.5 },
      { since: 20, until: 10 },
      { since: 10, until: 10 },
      { since: -1 },
      { lastentries: 10, since: 1 },
      {},
      null,
    ])
      expect(() => checkJournal(o)).toThrow();
  });
  it("syslog", () => {
    expect(checkSyslog(0, 500)).toEqual({ start: 0, limit: 500 });
    expect(() => checkSyslog(-1, 10)).toThrow("debut invalide");
    expect(() => checkSyslog(0, 501)).toThrow("limite invalide");
    expect(() => checkSyslog(0, 0)).toThrow("limite invalide");
    expect(() => checkSyslog(undefined, 10)).toThrow("debut invalide");
  });
  it("ceph missing marker", () => {
    expect(isCephMissing(new Error("binary not installed: /usr/bin/ceph-mon"))).toBe(true);
    expect(isCephMissing(new Error("timeout"))).toBe(false);
    expect(isCephMissing("binary not installed")).toBe(false);
  });
});

describe("pem", () => {
  const CERT = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
  const KEY = "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n";
  it("accepts a chain and a key", () => {
    expect(pemCertificates(CERT + CERT)).toBe(CERT + CERT);
    expect(pemKey(KEY)).toBe(KEY);
    expect(pemKey("-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----")).toBeTruthy();
    expect(pemKey("-----BEGIN EC PRIVATE KEY-----\nx\n-----END EC PRIVATE KEY-----")).toBeTruthy();
  });
  it("refuses garbage, wrong kind and oversize", () => {
    expect(() => pemCertificates("hello")).toThrow("certificat invalide");
    expect(() => pemCertificates(KEY)).toThrow("certificat invalide");
    expect(() => pemCertificates(undefined)).toThrow("certificat invalide");
    expect(() => pemCertificates(CERT + "x".repeat(65536))).toThrow("certificat invalide");
    expect(() => pemKey(CERT)).toThrow("cle invalide");
    expect(() => pemKey(KEY + "x".repeat(65536))).toThrow("cle invalide");
  });
  it("errors never echo the key", () => {
    try {
      pemKey("SECRETKEYMATERIAL");
    } catch (e) {
      expect(String(e)).not.toContain("SECRETKEYMATERIAL");
    }
  });
});
