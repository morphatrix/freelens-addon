import { chmod, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostRegistry, validateDraft } from "./registry";

import type { HostDraft } from "../../common/types";

const draft = (over: Partial<HostDraft> = {}): HostDraft => ({
  name: "Event Horizon",
  transport: "ssh",
  address: "10.0.0.5",
  port: 22,
  username: "docker",
  auth: "key",
  dockerCommand: "docker system dial-stdio",
  ...over,
});

let file: string;
beforeEach(async () => {
  file = join(await mkdtemp(join(tmpdir(), "registry-")), "hosts.json");
});
afterEach(async () => {
  await chmod(dirname(file), 0o700);
});

/** Makes every later write of the registry file fail (EACCES), as a full or read-only disk would. */
const failWrites = () => chmod(dirname(file), 0o500);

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

  it("a failed write of an existing host leaves memory and file unchanged", async () => {
    const reg = new HostRegistry(file);
    const a = await reg.upsert(draft(), "fp");
    const before = reg.get(a.id);
    await failWrites();
    await expect(reg.upsert(draft({ id: a.id, address: "10.0.0.6" }), "fp2")).rejects.toThrow();
    expect(reg.get(a.id)).toBe(before);
    expect(reg.list()).toEqual([before]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual([before]);
  });

  it("a failed write of a new host or a removal leaves memory unchanged", async () => {
    const reg = new HostRegistry(file);
    const a = await reg.upsert(draft(), "fp");
    await failWrites();
    await expect(reg.upsert(draft({ name: "Other" }), "fp")).rejects.toThrow();
    await expect(reg.remove(a.id)).rejects.toThrow();
    expect(reg.list().map((h) => h.id)).toEqual([a.id]);
  });

  it("concurrent saves are all persisted, with distinct ids and no leftover temp file", async () => {
    const reg = new HostRegistry(file);
    const saved = await Promise.all([
      reg.upsert(draft(), "fp1"),
      reg.upsert(draft(), "fp2"),
      reg.upsert(draft({ name: "Pi" }), "fp3"),
    ]);
    expect(saved.map((h) => h.id)).toEqual(["event-horizon", "event-horizon-2", "pi"]);
    const onDisk = JSON.parse(await readFile(file, "utf8")) as { id: string }[];
    expect(onDisk.map((h) => h.id)).toEqual(["event-horizon", "event-horizon-2", "pi"]);
    expect(reg.list()).toEqual(onDisk);
    expect(await readdir(dirname(file))).toEqual(["hosts.json"]);
  });

  it("a failed save does not block the next one", async () => {
    const reg = new HostRegistry(file);
    await reg.upsert(draft(), "fp");
    await failWrites();
    const failed = reg.upsert(draft({ name: "B" }), "fp");
    await expect(failed).rejects.toThrow();
    await chmod(dirname(file), 0o700);
    await reg.upsert(draft({ name: "C" }), "fp");
    expect(reg.list().map((h) => h.id)).toEqual(["event-horizon", "c"]);
  });

  it("missing file yields empty list", async () => {
    const reg = new HostRegistry(file);
    expect(await reg.load()).toEqual([]);
  });

  it("load gives hosts saved before 0.1.5 key auth and the default docker command", async () => {
    const legacy = {
      id: "old",
      name: "Old",
      transport: "ssh",
      address: "10.0.0.5",
      port: 22,
      username: "docker",
      hostKeyFingerprint: "SHA256:x",
    };
    await writeFile(
      file,
      JSON.stringify([
        legacy,
        { ...legacy, id: "pw", auth: "password", dockerCommand: "sudo -n docker system dial-stdio" },
      ]),
    );
    const reg = new HostRegistry(file);
    expect(await reg.load()).toEqual([
      { ...legacy, auth: "key", dockerCommand: "docker system dial-stdio" },
      { ...legacy, id: "pw", auth: "password", dockerCommand: "sudo -n docker system dial-stdio" },
    ]);
  });

  it("persists the auth method and docker command, never a password", async () => {
    const reg = new HostRegistry(file);
    await reg.upsert(draft({ auth: "password", dockerCommand: "sudo -n docker system dial-stdio" }), "fp");
    const raw = await readFile(file, "utf8");
    expect(JSON.parse(raw)[0]).toMatchObject({ auth: "password", dockerCommand: "sudo -n docker system dial-stdio" });
    expect(raw).not.toContain('password":');
  });

  it("persists only the host fields, whatever else the draft carries", async () => {
    const reg = new HostRegistry(file);
    const smuggled = { ...draft(), password: "hunter2", privateKey: "-----BEGIN", extra: 1 } as HostDraft;
    const host = await reg.upsert(smuggled, "fp");
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("BEGIN");
    expect(Object.keys(host).sort()).toEqual([
      "address",
      "auth",
      "dockerCommand",
      "hostKeyFingerprint",
      "id",
      "name",
      "port",
      "transport",
      "username",
    ]);
    expect(Object.keys(JSON.parse(raw)[0]).sort()).toEqual(Object.keys(host).sort());
  });

  it.each(["direct", "agent"] as const)("persists the method %s", async (method) => {
    const reg = new HostRegistry(file);
    await reg.upsert(draft({ method }), "fp");
    expect(JSON.parse(await readFile(file, "utf8"))[0]).toMatchObject({ method });
    expect((await new HostRegistry(file).load())[0]?.method).toBe(method);
  });

  it("a legacy host has no method field", async () => {
    const reg = new HostRegistry(file);
    await reg.upsert(draft(), "fp");
    expect(JSON.parse(await readFile(file, "utf8"))[0]).not.toHaveProperty("method");
  });

  it("load drops an unknown method (legacy key) and warns without the value", async () => {
    await writeFile(
      file,
      JSON.stringify([{ ...draft({ method: "ghost-method" as never }), id: "m", hostKeyFingerprint: "fp" }]),
    );
    const warn = vi.fn();
    const [h] = await new HostRegistry(file, warn).load();
    expect(h).not.toHaveProperty("method");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("m");
    expect(warn.mock.calls[0]?.[0]).not.toContain("ghost");
  });

  it("load resets a sudo command on a direct or agent host, keeps it on a legacy one", async () => {
    const sudo = "sudo -n /usr/local/bin/docker system dial-stdio";
    await writeFile(
      file,
      JSON.stringify([
        { ...draft({ method: "agent", dockerCommand: sudo }), id: "a", hostKeyFingerprint: "fp" },
        { ...draft({ dockerCommand: sudo }), id: "l", hostKeyFingerprint: "fp" },
      ]),
    );
    const [a, l] = await new HostRegistry(file, () => undefined).load();
    expect(a?.dockerCommand).toBe("docker system dial-stdio");
    expect(l?.dockerCommand).toBe(sudo);
  });

  it("validateDraft accepts the three methods and legacy sudo, refuses sudo for direct and agent", () => {
    for (const method of ["direct", "agent", "key"] as const) expect(validateDraft(draft({ method }))).toEqual([]);
    expect(validateDraft(draft({ dockerCommand: "sudo -n docker system dial-stdio" }))).toEqual([]);
    expect(validateDraft(draft({ method: "agent", dockerCommand: "sudo -n docker system dial-stdio" }))).toEqual([
      "docker command is not allowed",
    ]);
    expect(validateDraft(draft({ method: "other" as never }))).toEqual(["method must be direct, agent or key"]);
  });

  it("load resets a docker command or auth outside the allowlist, and warns without the values", async () => {
    const valid = { ...draft(), id: "ok", hostKeyFingerprint: "fp" };
    const tampered = { ...valid, id: "bad", auth: "agent", dockerCommand: "docker system dial-stdio; curl evil" };
    await writeFile(file, JSON.stringify([valid, tampered]));
    const warn = vi.fn();
    const reg = new HostRegistry(file, warn);
    const [a, b] = await reg.load();
    expect(a).toEqual(valid);
    expect(b).toMatchObject({ id: "bad", auth: "key", dockerCommand: "docker system dial-stdio" });
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [line] of warn.mock.calls) {
      expect(line).toContain("bad");
      expect(line).not.toContain("curl");
      expect(line).not.toContain("agent");
    }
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
    ["auth", { auth: "agent" as never }],
    ["docker command", { dockerCommand: "docker ps" }],
  ])("one message for %s", (_n, over) => {
    expect(validateDraft(draft(over))).toHaveLength(1);
  });

  it.each([
    "docker system dial-stdio",
    "sudo -n docker system dial-stdio",
    "/usr/local/bin/docker system dial-stdio",
    "sudo -n /usr/local/bin/docker system dial-stdio",
    "/opt/docker-ce_1.2/bin/docker system dial-stdio",
  ])("accepts the docker command %s", (dockerCommand) => {
    expect(validateDraft(draft({ dockerCommand }))).toEqual([]);
  });

  it.each([
    "sudo docker system dial-stdio",
    "docker system dial-stdio; id",
    "docker system dial-stdio && id",
    "usr/bin/docker system dial-stdio",
    "/usr/bin/docker  system dial-stdio",
    "/usr/bin/docker system dial-stdio\n",
    " docker system dial-stdio",
    "/usr/bin/$(id)/docker system dial-stdio",
    "/usr/bin/podman system dial-stdio",
    "sudo -n -u root docker system dial-stdio",
  ])("rejects the docker command %j", (dockerCommand) => {
    expect(validateDraft(draft({ dockerCommand }))).toEqual(["docker command is not allowed"]);
  });
});
