import { describe, expect, it } from "vitest";
import {
  certExpiry,
  expiryLabel,
  filterLines,
  isCriticalService,
  stripJournalCursors,
  updatesSummary,
} from "./node-view";

describe("certExpiry", () => {
  it("returns 30 days for a certificate expiring in 30 days", () => {
    const now = 1_700_000_000;
    expect(certExpiry([{ filename: "pveproxy-ssl.pem", notafter: now + 30 * 86400 }], now)).toEqual([
      { file: "pveproxy-ssl.pem", daysLeft: 30 },
    ]);
  });
  it("is negative once expired and skips unreadable entries", () => {
    const now = 1_700_000_000;
    const r = certExpiry([{ filename: "a.pem", notafter: now - 86400 }, { filename: "b.pem" }, { notafter: 1 }], now);
    expect(r).toEqual([{ file: "a.pem", daysLeft: -1 }]);
  });
  it("rounds toward zero within a day of the end", () => {
    const now = 1_700_000_000;
    expect(certExpiry([{ filename: "a.pem", notafter: now - 3600 }], now)[0]?.daysLeft).toBe(0);
    expect(certExpiry([{ filename: "a.pem", notafter: now + 3600 }], now)[0]?.daysLeft).toBe(0);
  });
});

describe("updatesSummary", () => {
  it("counts security packages", () => {
    expect(
      updatesSummary([{ name: "a", origin: "Debian Security" }, { name: "b", origin: "Proxmox" }, { name: "c" }]),
    ).toEqual({ count: 3, security: 1 });
  });
});

describe("isCriticalService / filterLines", () => {
  it("flags the connection services", () => {
    expect(isCriticalService("pveproxy")).toBe(true);
    expect(isCriticalService("cron")).toBe(false);
  });
  it("filters on loaded lines", () => {
    expect(filterLines(["Foo bar", "baz"], "FOO")).toEqual(["Foo bar"]);
    expect(filterLines(["a"], " ")).toEqual(["a"]);
  });
});

describe("expiryLabel", () => {
  const now = 1_700_000_000;
  it("labels expired, near and distant ends", () => {
    expect(expiryLabel(-3, now - 3 * 86400, now)).toBe("expiré depuis 3 j");
    expect(expiryLabel(0, now - 3600, now)).toBe("expiré");
    expect(expiryLabel(0, now + 3600, now)).toBe("< 1 j");
    expect(expiryLabel(30, now + 30 * 86400, now)).toBe("30 j");
  });
});

describe("stripJournalCursors", () => {
  const cur = "s=0123abcd;i=4f2;b=9c8e;m=1a2b3c;t=60a1b2;x=ff00";
  it("drops the cursor lines at the start and at the end", () => {
    expect(stripJournalCursors([cur, "line one", "line two", cur])).toEqual(["line one", "line two"]);
  });
  it("keeps ordinary lines, even when they resemble a cursor in the middle", () => {
    expect(stripJournalCursors(["a", cur, "b"])).toEqual(["a", cur, "b"]);
    expect(stripJournalCursors([])).toEqual([]);
  });
});
