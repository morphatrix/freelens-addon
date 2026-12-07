import { describe, expect, it } from "vitest";
import { GUEST_OS } from "./types";

describe("GUEST_OS", () => {
  const label = (id: string) => GUEST_OS.find((g) => g.id === id)?.label;
  it("labels match the vim25 guest ids", () => {
    expect(label("windows2019srvNext_64Guest")).toBe("Windows Server 2022");
    expect(label("windows2022srvNext_64Guest")).toBe("Windows Server 2025");
    expect(label("windows2019srv_64Guest")).toBe("Windows Server 2019");
  });
  it("does not offer Windows 11, which needs EFI, secure boot and a vTPM", () => {
    expect(label("windows11_64Guest")).toBeUndefined();
  });
  it("has unique ids", () => {
    expect(new Set(GUEST_OS.map((g) => g.id)).size).toBe(GUEST_OS.length);
  });
});
