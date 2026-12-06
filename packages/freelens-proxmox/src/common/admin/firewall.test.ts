import { describe, expect, it } from "vitest";
import {
  checkOptions,
  checkRule,
  fwBase,
  isAddressList,
  isDigest,
  isFwName,
  isPortList,
  parseFwOptions,
  parseRules,
  parseScope,
} from "./firewall";

const MACROS = ["SSH", "HTTP", "Ping"];
const guest = { kind: "guest", node: "pve1", type: "qemu", vmid: 101 } as const;

describe("scope", () => {
  it("builds the base path per level", () => {
    expect(fwBase({ kind: "cluster" })).toBe("/cluster/firewall");
    expect(fwBase({ kind: "node", node: "pve1" })).toBe("/nodes/pve1/firewall");
    expect(fwBase(guest)).toBe("/nodes/pve1/qemu/101/firewall");
    expect(fwBase({ kind: "group", group: "web" })).toBe("/cluster/firewall/groups/web");
  });
  it("refuses a malformed scope", () => {
    expect(() => parseScope({ kind: "node", node: "../x" })).toThrow("niveau invalide");
    expect(() => parseScope({ kind: "guest", node: "n", type: "vm", vmid: 1 })).toThrow("niveau invalide");
    expect(() => parseScope({ kind: "guest", node: "n", type: "lxc", vmid: 1.5 })).toThrow("niveau invalide");
    expect(() => parseScope(null)).toThrow("niveau invalide");
    expect(parseScope({ kind: "cluster" })).toEqual({ kind: "cluster" });
  });
});

describe("validators", () => {
  it("names, digests, ports, addresses", () => {
    expect(isFwName("web-01")).toBe(true);
    expect(isFwName("1web")).toBe(false);
    expect(isFwName("a")).toBe(false);
    expect(isDigest("a".repeat(40))).toBe(true);
    expect(isDigest("A".repeat(40))).toBe(false);
    expect(isPortList("8006")).toBe(true);
    expect(isPortList("80,443,1000:2000")).toBe(true);
    expect(isPortList("22;rm")).toBe(false);
    expect(isPortList("70000")).toBe(false);
    for (const ok of [
      "10.0.0.1",
      "10.0.0.0/24",
      "10.0.0.1-10.0.0.9",
      "web",
      "dc/web",
      "guest/web",
      "+admins",
      "+dc/admins",
      "fe80::1",
      "2001:db8::/32",
      "10.0.0.1,+x1,al-1",
    ])
      expect(isAddressList(ok), ok).toBe(true);
    for (const bad of ["0.0.0.0/0 -j", "10.0.0.256", "10.0.0.0/33", "", "a;b", "10.0.0.1,", "x/y/z", "fe80:::1"])
      expect(isAddressList(bad), bad).toBe(false);
  });
});

describe("checkRule", () => {
  const ok = { type: "in", action: "ACCEPT", enable: true, proto: "tcp", dport: "8006" } as const;
  it("accepts a plain rule and maps to PVE params", () => {
    const r = checkRule(ok, { kind: "cluster" }, MACROS);
    expect(r.params).toMatchObject({ type: "in", action: "ACCEPT", enable: 1, proto: "tcp", dport: "8006" });
    expect(r.cleared).toEqual(expect.arrayContaining(["macro", "source"]));
  });
  it("refuses injection and bad values", () => {
    const c = { kind: "cluster" } as const;
    expect(() => checkRule({ ...ok, dport: "22;rm" }, c, MACROS)).toThrow("port invalide");
    expect(() => checkRule({ ...ok, source: "0.0.0.0/0 -j" }, c, MACROS)).toThrow("source invalide");
    expect(() => checkRule({ ...ok, dest: "x y" }, c, MACROS)).toThrow("destination invalide");
    expect(() => checkRule({ ...ok, macro: "Nope" }, c, MACROS)).toThrow("macro inconnue");
    expect(() => checkRule({ ...ok, proto: "xx" }, c, MACROS)).toThrow("protocole invalide");
    expect(() => checkRule({ ...ok, type: "foo" as never }, c, MACROS)).toThrow("type invalide");
    expect(() => checkRule({ ...ok, action: "ALLOW" }, c, MACROS)).toThrow("action invalide");
    expect(() => checkRule({ ...ok, log: "loud" }, c, MACROS)).toThrow("niveau de journal invalide");
    expect(() => checkRule({ ...ok, comment: "a\nb" }, c, MACROS)).toThrow("commentaire invalide");
    expect(() => checkRule({ ...ok, comment: "x".repeat(1025) }, c, MACROS)).toThrow("commentaire invalide");
    expect(() => checkRule({ ...ok, enable: 1 as never }, c, MACROS)).toThrow("parametre invalide");
  });
  it("accepts a macro of the list", () => {
    const r = checkRule({ type: "in", action: "DROP", enable: false, macro: "SSH" }, { kind: "cluster" }, MACROS);
    expect(r.params).toMatchObject({ macro: "SSH", enable: 0 });
  });
  it("group rule: action is a group name, nothing else", () => {
    const g = checkRule({ type: "group", action: "web", enable: true }, guest, MACROS);
    expect(g.params).toMatchObject({ type: "group", action: "web" });
    expect(() => checkRule({ type: "group", action: "ACCEPT;", enable: true }, guest, MACROS)).toThrow(
      "action invalide",
    );
    expect(() => checkRule({ type: "group", action: "web", enable: true, dport: "1" }, guest, MACROS)).toThrow(
      "regle de groupe invalide",
    );
    expect(() =>
      checkRule({ type: "group", action: "web", enable: true }, { kind: "group", group: "w" }, MACROS),
    ).toThrow("type invalide");
  });
  it("iface depends on level", () => {
    expect(checkRule({ ...ok, iface: "net0" }, guest, MACROS).params.iface).toBe("net0");
    expect(() => checkRule({ ...ok, iface: "eth0" }, guest, MACROS)).toThrow("interface invalide");
    expect(checkRule({ ...ok, iface: "vmbr0" }, { kind: "node", node: "n" }, MACROS).params.iface).toBe("vmbr0");
    expect(() => checkRule({ ...ok, iface: "a b" }, { kind: "node", node: "n" }, MACROS)).toThrow("interface invalide");
  });
});

describe("checkOptions", () => {
  const D = "a".repeat(40);
  const c = { kind: "cluster" } as const;
  it("accepts keys of the level only", () => {
    expect(checkOptions({ policy_in: "DROP", ebtables: true }, [], c).params).toEqual({
      policy_in: "DROP",
      ebtables: 1,
    });
    expect(() => checkOptions({ dhcp: true }, [], c)).toThrow("option inconnue");
    expect(checkOptions({ dhcp: true, policy_in: "REJECT" }, ["radv"], guest)).toEqual({
      params: { dhcp: 1, policy_in: "REJECT" },
      del: ["radv"],
    });
    expect(() => checkOptions({ policy_in: "ALLOW" }, [], c)).toThrow("option invalide");
    expect(() => checkOptions({ log_level_in: "loud" }, [], guest)).toThrow("option invalide");
    expect(() => checkOptions({}, ["bogus"], c)).toThrow("option inconnue");
    expect(() => checkOptions({ enable: "yes" }, [], c)).toThrow("option invalide");
    expect(() => checkOptions({}, [], { kind: "group", group: "web" })).toThrow("niveau invalide");
  });
  it("log_ratelimit", () => {
    expect(checkOptions({ log_ratelimit: "enable=1,rate=1/second,burst=5" }, [], c).params.log_ratelimit).toBe(
      "enable=1,rate=1/second,burst=5",
    );
    expect(() => checkOptions({ log_ratelimit: "rate=1/year" }, [], c)).toThrow("option invalide");
  });
  it("node level keys", () => {
    expect(
      checkOptions({ nosmurfs: true, tcpflags: false, ndp: true, log_level_out: "nolog" }, [], {
        kind: "node",
        node: "n",
      }).params,
    ).toEqual({
      nosmurfs: 1,
      tcpflags: 0,
      ndp: 1,
      log_level_out: "nolog",
    });
    expect(D).toHaveLength(40);
  });
});

describe("parsers", () => {
  it("parseRules maps PVE rows", () => {
    const rules = parseRules([
      {
        pos: 0,
        type: "in",
        action: "ACCEPT",
        enable: 1,
        proto: "tcp",
        dport: "22",
        comment: "ssh",
        digest: "d".repeat(40),
        ipversion: 4,
      },
      { pos: 1, type: "group", action: "web", enable: 0 },
      { pos: 2, type: "weird", action: "x" },
      "junk",
    ]);
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({ pos: 0, enable: true, proto: "tcp", dport: "22", comment: "ssh" });
    expect(rules[1]).toMatchObject({ pos: 1, type: "group", enable: false });
    expect(parseRules(null)).toEqual([]);
  });
  it("parseFwOptions maps booleans and level keys, keeps digest", () => {
    const r = parseFwOptions(
      { enable: 1, policy_in: "DROP", ebtables: 0, digest: "d".repeat(40), other: "x" },
      "cluster",
    );
    expect(r.options).toEqual({ enable: true, policy_in: "DROP", ebtables: false });
    expect(r.digest).toBe("d".repeat(40));
    expect(parseFwOptions(null, "node").options).toEqual({});
  });
});
