import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HostRegistry } from "./registry";
import { type CredentialStore, HostSecrets } from "./secrets";

const DIAL = "docker system dial-stdio";

class MemoryStore implements CredentialStore {
  readonly data = new Map<string, string>();
  async get(key: string) {
    return this.data.get(key);
  }
  async set(key: string, v: string) {
    this.data.set(key, v);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
}

describe("HostSecrets", () => {
  it("roundtrips a private key under host.<id>.privateKey", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPrivateKey("h1", "PEM");
    expect(store.data.get("host.h1.privateKey")).toBe("PEM");
    expect(await s.getPrivateKey("h1")).toBe("PEM");
    await s.delete("h1");
    await expect(s.getPrivateKey("h1")).rejects.toThrow("no key for host h1");
  });

  it("keeps a password under host.<id>.password, apart from the private key", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPassword("h1", "s3cret");
    await s.setPrivateKey("h1", "PEM");
    expect(store.data.get("host.h1.password")).toBe("s3cret");
    expect(await s.getPassword("h1")).toBe("s3cret");
    await s.deleteSecret("h1", "privateKey");
    expect(await s.getPassword("h1")).toBe("s3cret");
    await s.delete("h1");
    expect(store.data.size).toBe(0);
    const err = await s.getPassword("h1").catch((e: Error) => e);
    expect((err as Error).message).toBe("no password for host h1");
  });

  it("gives the credential of the host's auth method", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPrivateKey("h1", "PEM");
    await s.setPassword("h1", "s3cret");
    expect(await s.authFor({ id: "h1", auth: "key" })).toEqual({ privateKey: "PEM" });
    expect(await s.authFor({ id: "h1", auth: "password" })).toEqual({ password: "s3cret" });
  });

  it("delete tries every entry even when one fails, then reports the failure", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPrivateKey("h1", "PEM");
    await s.setPassword("h1", "pw");
    const del = store.delete.bind(store);
    store.delete = async (key: string) => {
      if (key === "host.h1.privateKey") throw new Error("keychain locked");
      return del(key);
    };
    await expect(s.delete("h1")).rejects.toThrow("keychain locked");
    expect([...store.data.keys()]).toEqual(["host.h1.privateKey"]);
  });

  it("rejects when absent", async () => {
    await expect(new HostSecrets(new MemoryStore()).getPrivateKey("x")).rejects.toThrow("no key for host x");
  });

  it("only passes keys accepted by Freelens credentials", async () => {
    const valid = /^[A-Za-z0-9._-]{1,128}$/;
    const check = (key: string) => {
      if (!valid.test(key)) throw new TypeError(`invalid credential key: ${key}`);
    };
    const data = new Map<string, string>();
    const store: CredentialStore = {
      async get(key) {
        check(key);
        return data.get(key);
      },
      async set(key, v) {
        check(key);
        data.set(key, v);
      },
      async delete(key) {
        check(key);
        data.delete(key);
      },
    };
    const reg = new HostRegistry(join(await mkdtemp(join(tmpdir(), "secrets-")), "hosts.json"));
    const names = ["Mon serveur \u00e9t\u00e9 #1 (prod) / \u00fc\u00df!", "\u00e9\u00e8\u00e0", "x".repeat(500)];
    const secrets = new HostSecrets(store);
    for (const name of names) {
      const host = await reg.upsert(
        { name, transport: "ssh", address: "a", port: 22, username: "u", auth: "key", dockerCommand: DIAL },
        "fp",
      );
      await secrets.setPrivateKey(host.id, "PEM");
      expect(await secrets.getPrivateKey(host.id)).toBe("PEM");
      await secrets.setPassword(host.id, "pw");
      expect(await secrets.getPassword(host.id)).toBe("pw");
      await secrets.delete(host.id);
    }
    const dup = await reg.upsert(
      {
        name: "x".repeat(500),
        transport: "ssh",
        address: "a",
        port: 22,
        username: "u",
        auth: "key",
        dockerCommand: DIAL,
      },
      "fp",
    );
    await secrets.setPrivateKey(dup.id, "PEM");
    await secrets.setPassword(dup.id, "pw");
  });
});
