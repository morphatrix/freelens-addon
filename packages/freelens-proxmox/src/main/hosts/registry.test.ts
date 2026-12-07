import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HostRegistry } from "./registry";

import type { HostConfig } from "../../common/types";

const FP = `${Array.from({ length: 32 }, () => "AB").join(":")}`;

const host = (over: Partial<HostConfig> = {}): HostConfig => ({
  id: "pve1",
  name: "PVE 1",
  address: "10.0.0.20",
  port: 8006,
  tokenId: "root@pam!freelens",
  ...over,
});

let dir: string;
let file: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pve-registry-"));
  file = join(dir, "hosts.json");
});

describe("HostRegistry", () => {
  it("returns an empty list when the file is missing", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.load();
    expect(reg.list()).toEqual([]);
  });

  it("roundtrips save and load, with a fingerprint", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host({ tlsFingerprint: FP }));
    const reg2 = new HostRegistry(file, () => undefined);
    await reg2.load();
    expect(reg2.list()).toEqual([host({ tlsFingerprint: FP })]);
    expect(reg2.get("pve1")?.name).toBe("PVE 1");
    expect(await readdir(dir)).toEqual(["hosts.json"]);
  });

  it("replaces a host with the same id and deletes", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host());
    await reg.save(host({ name: "Renamed" }));
    expect(reg.list()).toHaveLength(1);
    expect(reg.get("pve1")?.name).toBe("Renamed");
    await reg.delete("pve1");
    expect(reg.list()).toEqual([]);
  });

  it("never writes a stray tokenSecret", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save({ ...host(), tokenSecret: "s3cr3t-value" } as HostConfig);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("tokenSecret");
    expect(raw).not.toContain("s3cr3t-value");
  });

  it("skips invalid entries with a warning free of field values", async () => {
    const bad = [
      host({ id: "badtoken", tokenId: "LEAKY-bad-token" }),
      host({ id: "badport", port: 70000 }),
      host({ id: "badfp", tlsFingerprint: "nothex-SECRETISH" }),
      { ...host({ id: "" }) },
      { ...host({ id: "noaddr", address: "" }) },
      host({ id: "ok" }),
    ];
    await writeFile(file, JSON.stringify([...bad, null, 42]), "utf8");
    const warn = vi.fn();
    const reg = new HostRegistry(file, warn);
    await reg.load();
    expect(reg.list().map((h) => h.id)).toEqual(["ok"]);
    expect(warn).toHaveBeenCalled();
    const all = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(all).not.toContain("LEAKY");
    expect(all).not.toContain("SECRETISH");
  });

  it("rejects a corrupt file", async () => {
    await writeFile(file, "{not json", "utf8");
    await expect(new HostRegistry(file, () => undefined).load()).rejects.toThrow("corrupt");
  });
});

describe("HostRegistry fallbacks", () => {
  const fb = { node: "pve2", address: "10.0.0.21", fingerprint: FP };

  it("persists and reloads fallbacks and primaryNode", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host({ primaryNode: "pve1", fallbacks: [fb] }));
    const reg2 = new HostRegistry(file, () => undefined);
    await reg2.load();
    expect(reg2.get("pve1")).toEqual(host({ primaryNode: "pve1", fallbacks: [fb] }));
  });

  it("drops an invalid fallback entry but keeps the host", async () => {
    await writeFile(
      file,
      JSON.stringify([
        host({
          fallbacks: [
            { ...fb, fingerprint: "nope" },
            { ...fb, node: "pve3" },
          ],
        }),
      ]),
      "utf8",
    );
    const reg = new HostRegistry(file, () => undefined);
    await reg.load();
    expect(reg.list()).toEqual([host({ fallbacks: [{ ...fb, node: "pve3" }] })]);
  });

  it("caps the list at 64 entries", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ ...fb, node: `n${i}` }));
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host({ fallbacks: many }));
    expect(reg.get("pve1")?.fallbacks).toHaveLength(64);
  });

  it("setLearned writes only on change", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host());
    expect(await reg.setLearned("pve1", host(), "pve1", [fb])).toBe(true);
    const before = (await stat(file)).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    expect(await reg.setLearned("pve1", host(), "pve1", [fb])).toBe(false);
    expect((await stat(file)).mtimeMs).toBe(before);
    expect(await reg.setLearned("nope", host(), "pve1", [fb])).toBe(false);
    expect(reg.get("pve1")?.fallbacks).toEqual([fb]);
  });

  it("setLearned does not write over an endpoint change queued before it", async () => {
    const reg = new HostRegistry(file, () => undefined);
    await reg.save(host());
    // Both queued while the learning read the old endpoint: the re-point runs first.
    const moved = reg.save(host({ address: "10.9.9.9" }));
    const learned = reg.setLearned("pve1", host(), "pve1", [fb]);
    await moved;
    await expect(learned).resolves.toBe(false);
    expect(reg.get("pve1")).toEqual(host({ address: "10.9.9.9" }));
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([host({ address: "10.9.9.9" })]);
    for (const over of [{ port: 8007 }, { tokenId: "other@pam!x" }]) {
      await reg.save(host(over));
      expect(await reg.setLearned("pve1", host(), "pve1", [fb])).toBe(false);
      expect(reg.get("pve1")).not.toHaveProperty("fallbacks");
    }
  });
});
