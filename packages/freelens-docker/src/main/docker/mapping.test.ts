import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hostModeInspect, stoppedInspect } from "../../../test/docker-fixtures";
import { demuxLogFrames, toDetail, toStats, toSummary } from "./mapping";

import type Docker from "dockerode";

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;
}

const list = fixture<Docker.ContainerInfo[]>("containers-list.json");
const inspect = fixture<Docker.ContainerInspectInfo>("container-inspect.json");
const statsPi = fixture<Docker.ContainerStats>("container-stats-pi.json");
const statsComplete = fixture<Docker.ContainerStats>("container-stats-complete.json");

function frame(stream: number, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

describe("toSummary", () => {
  it("maps minimal container", () => {
    const id = "0123456789abcdef0123456789abcdef";
    const summary = toSummary({
      Id: id,
      Names: [],
      Image: "alpine",
      State: "running",
      Status: "Up 1 hour",
      Ports: [],
    } as never);
    expect(summary).toEqual({
      id,
      name: "0123456789ab",
      image: "alpine",
      state: "running",
      status: "Up 1 hour",
      ports: [],
    });
  });

  it("maps the network mode", () => {
    const technitium = list.find((c) => c.Names[0] === "/technitium3")!;
    expect(toSummary(technitium).networkMode).toBe("host");
    expect(toSummary(technitium).ports).toEqual([]);
    const gitea = list.find((c) => c.Names[0] === "/gitea2")!;
    expect(toSummary(gitea).networkMode).toBe("proxy");
  });

  it("strips leading slash", () => {
    const gitea = list.find((c) => c.Names[0] === "/gitea2")!;
    expect(toSummary(gitea).name).toBe("gitea2");
  });

  it("dedupes ipv4/ipv6 port bindings", () => {
    const nginx = list.find((c) => c.Names[0] === "/edge-nginx")!;
    expect(toSummary(nginx).ports).toEqual([
      { containerPort: 443, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 443 },
      { containerPort: 80, protocol: "tcp", hostIp: "0.0.0.0", hostPort: 80 },
    ]);
  });

  it("keeps unpublished ports without host binding", () => {
    const gitea = list.find((c) => c.Names[0] === "/gitea2")!;
    expect(toSummary(gitea).ports).toEqual([
      { containerPort: 3000, protocol: "tcp" },
      { containerPort: 22, protocol: "tcp" },
    ]);
  });
});

describe("toDetail", () => {
  const detail = toDetail(inspect);

  it("maps identity, command and restart policy", () => {
    expect(detail.name).toBe("gitea2");
    expect(detail.image).toBe("gitea/gitea:1.22");
    expect(detail.imageDigest).toBe(inspect.Image);
    expect(detail.state).toBe("running");
    expect(detail.command).toBe("/bin/s6-svscan /etc/s6");
    expect(detail.entrypoint).toEqual(["/usr/bin/entrypoint"]);
    expect(detail.restartPolicy).toBe("unless-stopped");
    expect(detail.restartCount).toBe(0);
  });

  it("maps network mode and exposed ports", () => {
    expect(detail.networkMode).toBe("proxy");
    expect(detail.exposedPorts).toEqual(["22/tcp", "3000/tcp"]);
  });

  it("maps a host-network container: no port bindings, exposed ports kept", () => {
    const d = toDetail(hostModeInspect);
    expect(d.networkMode).toBe("host");
    expect(d.ports).toEqual([]);
    expect(d.exposedPorts).toEqual(["53/tcp", "53/udp", "5380/tcp"]);
  });

  it("a stopped container keeps its configured bindings (NetworkSettings.Ports is empty)", () => {
    const d = toDetail(stoppedInspect);
    expect(d.state).toBe("exited");
    expect(d.ports).toEqual([
      { containerPort: 3000, protocol: "tcp", hostPort: 3001 },
      { containerPort: 22, protocol: "tcp", hostIp: "127.0.0.1" },
    ]);
  });

  it("maps mounts with readOnly", () => {
    expect(detail.mounts).toEqual([
      { type: "bind", source: "/mnt/backup/gitea2/data", destination: "/data", readOnly: false },
      {
        type: "bind",
        source: "/home/morphatrix/eventhorizon_gitea/ca-bundle.crt",
        destination: "/etc/ssl/certs/ca-certificates.crt",
        readOnly: true,
      },
    ]);
  });

  it("maps networks", () => {
    expect(detail.networks).toEqual([
      { name: "proxy", ip: "172.18.0.4", gateway: "172.18.0.1", aliases: ["gitea2", "gitea"] },
    ]);
  });

  it("splits env on the first equals sign", () => {
    const d = toDetail({
      ...inspect,
      Config: { ...inspect.Config, Env: ["A=b=c", "EMPTY=", "NOVALUE"] },
    });
    expect(d.env).toEqual([
      { name: "A", value: "b=c" },
      { name: "EMPTY", value: "" },
      { name: "NOVALUE", value: "" },
    ]);
    expect(detail.env.every((e) => e.value === "redacted")).toBe(true);
  });

  it("omits health without healthcheck and maps it otherwise", () => {
    expect(detail.health).toBeUndefined();
    const d = toDetail({
      ...inspect,
      State: {
        ...inspect.State,
        Health: { Status: "unhealthy", FailingStreak: 3, Log: [{ Output: "first" }, { Output: "boom" }] },
      },
    } as never);
    expect(d.health).toEqual({ status: "unhealthy", lastOutput: "boom" });
  });
});

describe("toStats", () => {
  it("returns memBytes null when memory usage is unavailable (Pi)", () => {
    const s = toStats("abc", statsPi);
    expect(s.memBytes).toBeNull();
    expect(s.memLimit).toBeNull();
    expect(s.cpuPercent).toBeGreaterThanOrEqual(0);
  });

  it("computes cpu and memory from a complete payload", () => {
    const cpu = statsComplete.cpu_stats;
    const pre = statsComplete.precpu_stats;
    const cpuDelta = cpu.cpu_usage.total_usage - pre.cpu_usage.total_usage;
    const systemDelta = (cpu.system_cpu_usage as number) - (pre.system_cpu_usage as number);
    const expected = (cpuDelta / systemDelta) * (cpu.online_cpus as number) * 100;
    const s = toStats("abc", statsComplete);
    expect(s.id).toBe("abc");
    expect(s.cpuPercent).toBeCloseTo(expected, 2);
    expect(s.memBytes).toBe(187695104 - 25165824);
    expect(s.memLimit).toBe(3977183232);
  });

  it("returns 0 cpu when precpu is empty", () => {
    const s = toStats("abc", { ...statsComplete, precpu_stats: {} } as never);
    expect(s.cpuPercent).toBe(0);
  });
});

describe("demuxLogFrames", () => {
  it("decodes two whole frames", () => {
    const { text, rest } = demuxLogFrames(Buffer.concat([frame(1, "hello\n"), frame(2, "oops\n")]));
    expect(text).toBe("hello\noops\n");
    expect(rest.length).toBe(0);
  });

  it("keeps a split frame in rest until the next chunk completes it", () => {
    const whole = Buffer.concat([frame(1, "one\n"), frame(1, "second line\n")]);
    const cut = whole.length - 5;
    const first = demuxLogFrames(whole.subarray(0, cut));
    expect(first.text).toBe("one\n");
    expect(first.rest.length).toBeGreaterThan(0);
    const second = demuxLogFrames(Buffer.concat([first.rest, whole.subarray(cut)]));
    expect(second.text).toBe("second line\n");
    expect(second.rest.length).toBe(0);
  });

  it("keeps a partial header in rest", () => {
    const { text, rest } = demuxLogFrames(frame(1, "x").subarray(0, 5));
    expect(text).toBe("");
    expect(rest.length).toBe(5);
  });

  it("returns raw text for a TTY stream without headers", () => {
    const { text, rest } = demuxLogFrames(Buffer.from("plain tty output\r\n"));
    expect(text).toBe("plain tty output\r\n");
    expect(rest.length).toBe(0);
  });
});
