import { describe, expect, it } from "vitest";
import { encodeInput, encodeResize, TERM_PING, TermproxyHandshake } from "./termproxy";

describe("termproxy codec", () => {
  it("counts UTF-8 bytes in input frames", () => {
    expect(encodeInput("é")).toBe("0:2:é");
    expect(encodeInput("a😀")).toBe("0:5:a😀");
  });

  it("encodes resize and ping", () => {
    expect(encodeResize(80, 24)).toBe("1:80:24:");
    expect(TERM_PING).toBe("2");
  });

  it("builds the hello line", () => {
    expect(new TermproxyHandshake("u@pve!t", "TICKET").hello()).toBe("u@pve!t:TICKET\n");
  });

  it("consumes OK and returns the rest of the same chunk", () => {
    const h = new TermproxyHandshake("u", "t");
    const r = h.feed(Buffer.from("OKdata"));
    expect(r.ready).toBe(true);
    expect(r.rest.toString()).toBe("data");
  });

  it("waits for OK split across chunks", () => {
    const h = new TermproxyHandshake("u", "t");
    expect(h.feed(Buffer.from("O")).ready).toBe(false);
    const r = h.feed(Buffer.from("Kabc"));
    expect(r.ready).toBe(true);
    expect(r.rest.toString()).toBe("abc");
  });

  it("passes everything through once ready", () => {
    const h = new TermproxyHandshake("u", "t");
    h.feed(Buffer.from("OK"));
    const r = h.feed(Buffer.from("more"));
    expect(r.ready).toBe(true);
    expect(r.rest.toString()).toBe("more");
  });

  it("rejects a non-OK first chunk", () => {
    const h = new TermproxyHandshake("u", "t");
    expect(() => h.feed(Buffer.from("NOpe"))).toThrow("authentification refusee par le proxy");
  });

  it("rejects O then X", () => {
    const h = new TermproxyHandshake("u", "t");
    expect(h.feed(Buffer.from("O")).ready).toBe(false);
    expect(() => h.feed(Buffer.from("X"))).toThrow("authentification refusee par le proxy");
  });
});
