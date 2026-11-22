import { describe, expect, it } from "vitest";
import { fingerprintOf, knownHostsFingerprint } from "./host-key";

const KEY_B64 = "AAAAC3NzaC1lZDI1NTE5AAAAIORq+m9/mN2SwL8Gep7P9BUjwRc2Z0GgZZcLFqR2rBDj";
// ssh-keygen -lf on "ssh-ed25519 <KEY_B64>"
const KEY_FP = "SHA256:y0HHu7yWtdRQwJ1Zb3+QdPQeHjWIsySZ3q7W79LxjcM";
// ssh-keygen -H on "10.0.0.5 ssh-ed25519 <KEY_B64>"
const HASHED_LINE = `|1|kEWWeFxqL9OH3HoBqIgrGKWGxJg=|1Rc46hyUMEsxX6NnNgEW6bWK8jg= ssh-ed25519 ${KEY_B64}`;
const OTHER_B64 = Buffer.from("other-key-blob").toString("base64");

describe("fingerprintOf", () => {
  it("matches ssh-keygen -lf", () => {
    expect(fingerprintOf(Buffer.from(KEY_B64, "base64"))).toBe(KEY_FP);
  });
});

describe("knownHostsFingerprint", () => {
  it("reads a plain line", () => {
    const text = `# comment\nother.lan ssh-ed25519 ${OTHER_B64}\nalpha,10.0.0.5 ssh-ed25519 ${KEY_B64}\n`;
    expect(knownHostsFingerprint(text, "10.0.0.5", 22)).toBe(KEY_FP);
  });

  it("reads a [host]:port line", () => {
    const text = `10.0.0.5 ssh-ed25519 ${OTHER_B64}\n[10.0.0.5]:2222 ssh-ed25519 ${KEY_B64}\n`;
    expect(knownHostsFingerprint(text, "10.0.0.5", 2222)).toBe(KEY_FP);
  });

  it("reads a hashed line", () => {
    expect(knownHostsFingerprint(`${HASHED_LINE}\n`, "10.0.0.5", 22)).toBe(KEY_FP);
    expect(knownHostsFingerprint(`${HASHED_LINE}\n`, "10.0.0.6", 22)).toBeUndefined();
  });

  it("returns undefined for an absent host", () => {
    expect(knownHostsFingerprint(`other.lan ssh-ed25519 ${KEY_B64}\n`, "10.0.0.5", 22)).toBeUndefined();
  });

  it("prefers ed25519 over rsa, as ssh2 negotiates", () => {
    const text = `10.0.0.5 ssh-rsa ${OTHER_B64}\n10.0.0.5 ssh-ed25519 ${KEY_B64}\n`;
    expect(knownHostsFingerprint(text, "10.0.0.5", 22)).toBe(KEY_FP);
  });

  it("ignores revoked lines", () => {
    expect(knownHostsFingerprint(`@revoked 10.0.0.5 ssh-ed25519 ${KEY_B64}\n`, "10.0.0.5", 22)).toBeUndefined();
  });
});
