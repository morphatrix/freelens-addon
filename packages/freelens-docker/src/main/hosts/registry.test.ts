import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { HostRegistry, validateDraft } from "./registry";

import type { HostDraft } from "../../common/types";

const draft = (over: Partial<HostDraft> = {}): HostDraft => ({
  name: "Event Horizon",
  transport: "ssh",
  address: "10.0.0.5",
  port: 22,
  username: "docker",
  ...over,
});

let file: string;
beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), "registry-")), "hosts.json");
});

describe("HostRegistry", () => {
  it("persists without secrets", async () => {
    const reg = new HostRegistry(file);
    await reg.upsert(draft(), "SHA256:abc");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("PRIVATE KEY");
    expect(raw).not.toContain("privateKey");
    const reg2 = new HostRegistry(file);
    expect(await reg2.load()).toHaveLength(1);
    expect(reg2.list()[0].hostKeyFingerprint).toBe("SHA256:abc");
  });

  it("caps slug ids at 64 chars including the numeric suffix", async () => {
    const reg = new HostRegistry(file);
    const long = "a".repeat(40) + " " + "b".repeat(100);
    const ids: string[] = [];
    for (let i = 0; i < 12; i++) ids.push((await reg.upsert(draft({ name: long }), "fp")).id);
    for (const id of ids) {
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
    expect(new Set(ids).size).toBe(12);
  });

  it("assigns slug id", async () => {
    const reg = new HostRegistry(file);
    const a = await reg.upsert(draft(), "fp");
    const b = await reg.upsert(draft(), "fp");
    expect(a.id).toBe("event-horizon");
    expect(b.id).toBe("event-horizon-2");
  });

  it("updates an existing host by id", async () => {
    const reg = new HostRegistry(file);
    const a = await reg.upsert(draft(), "fp");
    const b = await reg.upsert(draft({ id: a.id, address: "10.0.0.6" }), "fp2");
    expect(b.id).toBe(a.id);
    expect(reg.list()).toHaveLength(1);
    expect(reg.get(a.id)?.address).toBe("10.0.0.6");
    expect(reg.get(a.id)?.hostKeyFingerprint).toBe("fp2");
  });

  it("removes a host", async () => {
    const reg = new HostRegistry(file);
    const a = await reg.upsert(draft(), "fp");
    await reg.remove(a.id);
    expect(reg.get(a.id)).toBeUndefined();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([]);
  });

  it("missing file yields empty list", async () => {
    const reg = new HostRegistry(file);
    expect(await reg.load()).toEqual([]);
  });

  it("corrupt file throws with path in message", async () => {
    await writeFile(file, "{not json");
    await expect(new HostRegistry(file).load()).rejects.toThrow(file);
  });
});

describe("validateDraft", () => {
  it("accepts a complete draft", () => {
    expect(validateDraft(draft())).toEqual([]);
  });
  it.each([
    ["name", { name: " " }],
    ["address", { address: "" }],
    ["port low", { port: 0 }],
    ["port high", { port: 65536 }],
    ["username", { username: "" }],
  ])("one message for %s", (_n, over) => {
    expect(validateDraft(draft(over))).toHaveLength(1);
  });
});
