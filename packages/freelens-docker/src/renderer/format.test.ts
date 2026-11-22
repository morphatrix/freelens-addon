import { describe, expect, it } from "vitest";
import { errorMessage, formatMemory, formatPorts, uptimeOf } from "./format";

describe("format", () => {
  it("memory without a cgroup is n/a", () => {
    expect(formatMemory(null)).toBe("n/a");
    expect(formatMemory(512 * 1024 ** 2)).toBe("512 MiB");
    expect(formatMemory(3 * 1024 ** 3)).toBe("3.0 GiB");
  });

  it("ports show published mappings once, unpublished ones bare", () => {
    expect(
      formatPorts([
        { containerPort: 80, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 8080 },
        { containerPort: 80, protocol: "tcp", hostIp: "::", hostPort: 8080 },
        { containerPort: 53, protocol: "udp" },
      ]),
    ).toBe("8080->80/tcp, 53/udp");
  });

  it("uptime is read from the status of a running container", () => {
    expect(uptimeOf({ state: "running", status: "Up 2 hours (healthy)" })).toBe("2 hours");
    expect(uptimeOf({ state: "exited", status: "Exited (0) 3 days ago" })).toBe("");
  });

  it("error messages drop Electron's invoke prefix", () => {
    expect(
      errorMessage(new Error("Error invoking remote method 'containers:action': Error: container not found: x")),
    ).toBe("container not found: x");
    expect(errorMessage("plain")).toBe("plain");
  });
});
