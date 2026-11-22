import { describe, expect, it } from "vitest";
import { LogsBuffer } from "./logs-buffer";

describe("LogsBuffer", () => {
  it("keeps only the last maxLines lines", () => {
    const b = new LogsBuffer(5000);
    b.append(`${Array.from({ length: 5003 }, (_, i) => `l${i}`).join("\n")}\n`);
    const lines = b.lines();
    expect(lines).toHaveLength(5000);
    expect(lines[0]).toBe("l3");
    expect(lines[4999]).toBe("l5002");
  });

  it("completes a partial last line with the next chunk", () => {
    const b = new LogsBuffer(10);
    b.append("one\ntw");
    expect(b.lines()).toEqual(["one", "tw"]);
    b.append("o\nthree");
    expect(b.lines()).toEqual(["one", "two", "three"]);
    b.append("\n");
    expect(b.lines()).toEqual(["one", "two", "three"]);
  });

  it("drops the carriage return of CRLF lines, also when split across chunks", () => {
    const b = new LogsBuffer(10);
    b.append("a\r");
    b.append("\nb\r\n");
    expect(b.lines()).toEqual(["a", "b"]);
  });

  it("returns the indexes of matching lines, ignoring case", () => {
    const b = new LogsBuffer(10);
    b.append("GET /a\nPOST /b\nget /c\n");
    expect(b.search("get")).toEqual([0, 2]);
    expect(b.search("zzz")).toEqual([]);
    expect(b.search("")).toEqual([]);
  });
});
