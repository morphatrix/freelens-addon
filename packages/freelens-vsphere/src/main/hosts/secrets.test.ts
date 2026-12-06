import { describe, expect, it } from "vitest";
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
  it("stores the password under host.<id>.password", async () => {
    const store = new MemoryStore();
    const s = new HostSecrets(store);
    await s.setPassword("h1", "p&<>\"'!\\é");
    expect(store.data.get("host.h1.password")).toBe("p&<>\"'!\\é");
    expect(await s.getPassword("h1")).toBe("p&<>\"'!\\é");
    await s.delete("h1");
    expect(store.data.size).toBe(0);
  });

  it("throws without echoing a secret when absent", async () => {
    await expect(new HostSecrets(new MemoryStore()).getPassword("h1")).rejects.toThrow("no password for host h1");
  });
});
