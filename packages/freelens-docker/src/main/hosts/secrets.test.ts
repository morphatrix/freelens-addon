import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HostRegistry } from "./registry";
import { type CredentialStore, HostSecrets } from "./secrets";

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
      const host = await reg.upsert({ name, transport: "ssh", address: "a", port: 22, username: "u" }, "fp");
      await secrets.setPrivateKey(host.id, "PEM");
      expect(await secrets.getPrivateKey(host.id)).toBe("PEM");
      await secrets.delete(host.id);
    }
    const dup = await reg.upsert(
      { name: "x".repeat(500), transport: "ssh", address: "a", port: 22, username: "u" },
      "fp",
    );
    await secrets.setPrivateKey(dup.id, "PEM");
  });
});
