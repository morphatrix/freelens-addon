import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateKeyPair, parsePrivateKey } from "./keygen";

describe("generateKeyPair", () => {
  it("produces an ed25519 pair whose public key parsePrivateKey recovers", () => {
    const { privateKey, publicKey } = generateKeyPair("freelens-docker");
    expect(publicKey.startsWith("ssh-ed25519 ")).toBe(true);
    expect(privateKey).toContain("PRIVATE KEY");
    expect(parsePrivateKey(privateKey).publicKey).toBe(publicKey);
  });
});

describe("parsePrivateKey", () => {
  it("rejects an encrypted key", () => {
    // Throwaway key: ssh-keygen -t ed25519 -N testpass
    const pem = readFileSync(new URL("./fixtures/encrypted-ed25519.txt", import.meta.url), "utf8");
    expect(() => parsePrivateKey(pem)).toThrow("encrypted keys are not supported");
  });

  it("rejects a public key", () => {
    const { publicKey } = generateKeyPair("x");
    expect(() => parsePrivateKey(publicKey)).toThrow();
  });
});
