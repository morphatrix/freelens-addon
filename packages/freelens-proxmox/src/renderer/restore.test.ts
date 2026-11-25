import { describe, expect, it } from "vitest";
import { restoreCheck } from "./restore";

const existing = new Set([101, 102]);

describe("restoreCheck", () => {
  it("accepts a free target whatever was typed", () => {
    expect(restoreCheck({ target: 200, existing, typed: "" })).toEqual({ force: false, ok: true });
    expect(restoreCheck({ target: 200, existing, typed: "abc" })).toEqual({ force: false, ok: true });
  });

  it("requires the vmid to be typed for an existing target", () => {
    expect(restoreCheck({ target: 101, existing, typed: "" })).toEqual({ force: true, ok: false });
  });

  it("accepts the typed vmid, spaces ignored", () => {
    expect(restoreCheck({ target: 101, existing, typed: " 101 " })).toEqual({ force: true, ok: true });
  });

  it("refuses a partial or different vmid", () => {
    expect(restoreCheck({ target: 101, existing, typed: "10" }).ok).toBe(false);
    expect(restoreCheck({ target: 101, existing, typed: "102" }).ok).toBe(false);
  });
});
