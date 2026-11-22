import { describe, expect, it } from "vitest";
import { stoppedInspect } from "../../test/docker-fixtures";
import { toDetail } from "../main/docker/mapping";
import { errorMessage, formatMemory, formatPorts, portRows, portsCell, uptimeOf } from "./format";

import type { ContainerDetail } from "../common/types";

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

  it("the ports cell of a host-network container reads host, with its exposed ports when known", () => {
    const base = { ports: [], networkMode: "host" };
    expect(portsCell(base)).toBe("host");
    expect(portsCell({ ...base, exposedPorts: ["53/tcp", "53/udp", "5380/tcp"] })).toBe(
      "host 53/tcp, 53/udp, 5380/tcp",
    );
    expect(portsCell({ ports: [{ containerPort: 80, protocol: "tcp", hostPort: 8080 }], networkMode: "bridge" })).toBe(
      "8080->80/tcp",
    );
  });

  it("port rows: host mode lists exposed ports on the host", () => {
    const d = { ports: [], networkMode: "host", exposedPorts: ["53/tcp", "5380/tcp"] } as Partial<ContainerDetail>;
    expect(portRows(d as ContainerDetail)).toEqual([
      { container: "53/tcp", host: "53" },
      { container: "5380/tcp", host: "5380" },
    ]);
  });

  it("port rows of a stopped container show its configured bindings as published", () => {
    expect(portRows(toDetail(stoppedInspect))).toEqual([
      { container: "3000/tcp", host: "0.0.0.0:3001" },
      { container: "22/tcp", host: "", note: "non publié" },
    ]);
  });

  it("port rows: published first, then exposed ports not published, marked once", () => {
    const d = {
      networkMode: "bridge",
      ports: [
        { containerPort: 80, protocol: "tcp", hostIp: "127.0.0.1", hostPort: 8080 },
        { containerPort: 22, protocol: "tcp" },
      ],
      exposedPorts: ["80/tcp", "22/tcp", "9000/udp"],
    } as Partial<ContainerDetail>;
    expect(portRows(d as ContainerDetail)).toEqual([
      { container: "80/tcp", host: "127.0.0.1:8080" },
      { container: "22/tcp", host: "", note: "non publié" },
      { container: "9000/udp", host: "", note: "non publié" },
    ]);
  });
});
