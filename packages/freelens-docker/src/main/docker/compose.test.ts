import { describe, expect, it } from "vitest";
import { hostModeInspect, inspectFixture as inspect } from "../../../test/docker-fixtures";
import { composeDuration, toComposeService } from "./compose";

import type Docker from "dockerode";

import type { ImageDefaults } from "./compose";

/** What `docker image inspect gitea/gitea:1.22` reports in Config, values redacted like the fixture. */
const giteaImage: ImageDefaults = {
  Env: ["PATH=redacted", "USER=redacted", "GITEA_CUSTOM=redacted"],
  Cmd: ["/bin/s6-svscan", "/etc/s6"],
  Entrypoint: ["/usr/bin/entrypoint"],
  Labels: { maintainer: "maintainers@gitea.io" },
  ExposedPorts: { "22/tcp": {}, "3000/tcp": {} },
  Volumes: { "/data": {} },
  WorkingDir: "/",
  User: "",
};

function variant(patch: {
  HostConfig?: Record<string, unknown>;
  Config?: Record<string, unknown>;
  Mounts?: unknown[];
  NetworkSettings?: Record<string, unknown>;
}): Docker.ContainerInspectInfo {
  return {
    ...inspect,
    HostConfig: { ...inspect.HostConfig, ...patch.HostConfig },
    Config: { ...inspect.Config, ...patch.Config },
    Mounts: (patch.Mounts ?? inspect.Mounts) as Docker.ContainerInspectInfo["Mounts"],
    NetworkSettings: { ...inspect.NetworkSettings, ...patch.NetworkSettings },
  } as Docker.ContainerInspectInfo;
}

describe("toComposeService", () => {
  it("rebuilds gitea2 from its inspect and image, without the defaults", () => {
    const { name, config } = toComposeService(inspect, giteaImage);
    expect(name).toBe("gitea");
    expect(config).toEqual({
      image: "gitea/gitea:1.22",
      container_name: "gitea2",
      restart: "unless-stopped",
      environment: Object.fromEntries(
        [
          "GITEA__database__DB_TYPE",
          "GITEA__migrations__ALLOW_LOCALNETWORKS",
          "GITEA__server__DOMAIN",
          "GITEA__mirror__MIN_INTERVAL",
          "GITEA__service__DISABLE_REGISTRATION",
          "GITEA__server__DISABLE_SSH",
          "USER_UID",
          "GITEA__mirror__DEFAULT_INTERVAL",
          "USER_GID",
          "GITEA__server__ROOT_URL",
          "GITEA__server__HTTP_PORT",
          "GITEA__security__INSTALL_LOCK",
        ].map((k) => [k, "redacted"]),
      ),
      volumes: [
        "/mnt/backup/gitea2/data:/data",
        "/home/morphatrix/eventhorizon_gitea/ca-bundle.crt:/etc/ssl/certs/ca-certificates.crt:ro",
      ],
      networks: { proxy: { aliases: ["gitea"] } },
      extra_hosts: ["git.home.lan:10.0.0.112"],
    });
  });

  it("keeps everything the image may define when the image could not be read", () => {
    const { config } = toComposeService(inspect);
    expect(config.environment).toHaveProperty("PATH", "redacted");
    expect(config.command).toEqual(["/bin/s6-svscan", "/etc/s6"]);
    expect(config.entrypoint).toEqual(["/usr/bin/entrypoint"]);
    expect(config.expose).toEqual(["22", "3000"]);
    expect(config.labels).toEqual({ maintainer: "maintainers@gitea.io" });
    expect(config).not.toHaveProperty("working_dir");
  });

  it("never carries com.docker.compose labels", () => {
    const { config } = toComposeService(
      variant({ Config: { Labels: { ...inspect.Config.Labels, "traefik.enable": "true" } } }),
      giteaImage,
    );
    expect(config.labels).toEqual({ "traefik.enable": "true" });
  });

  it("keeps a command, an entrypoint or an env value that differs from the image", () => {
    const { config } = toComposeService(
      variant({
        Config: {
          Cmd: ["web", "--port", "3000"],
          Entrypoint: ["/bin/sh", "-c"],
          Env: ["PATH=/other", "USER=redacted"],
        },
      }),
      giteaImage,
    );
    expect(config.command).toEqual(["web", "--port", "3000"]);
    expect(config.entrypoint).toEqual(["/bin/sh", "-c"]);
    expect(config.environment).toEqual({ PATH: "/other" });
  });

  it("writes published ports, without 0.0.0.0, the IPv6 twin or /tcp", () => {
    const { config } = toComposeService(
      variant({
        HostConfig: {
          PortBindings: {
            "3000/tcp": [
              { HostIp: "", HostPort: "3001" },
              { HostIp: "::", HostPort: "3001" },
            ],
            "22/tcp": [{ HostIp: "127.0.0.1", HostPort: "2222" }],
            "8080/tcp": [{ HostIp: "::1", HostPort: "8080" }],
            "53/udp": [{ HostIp: "0.0.0.0", HostPort: "53" }],
            "9000/tcp": [{ HostIp: "", HostPort: "" }],
          },
        },
      }),
    );
    expect(config.ports).toEqual(["3001:3000", "127.0.0.1:2222:22", "[::1]:8080:8080", "53:53/udp", "9000"]);
    expect(config).not.toHaveProperty("expose");
  });

  it("a host-network container has network_mode host, no ports, no expose, no hostname", () => {
    const { name, config } = toComposeService(hostModeInspect);
    expect(name).toBe("gitea");
    expect(config.network_mode).toBe("host");
    expect(config).not.toHaveProperty("networks");
    expect(config).not.toHaveProperty("ports");
    expect(config).not.toHaveProperty("expose");
    expect(config).not.toHaveProperty("hostname");
  });

  it("formats the healthcheck with compose durations, and omits the image's own", () => {
    const healthcheck = {
      Test: ["CMD-SHELL", "curl -f http://localhost:3000/ || exit 1"],
      Interval: 30e9,
      Timeout: 5e9,
      Retries: 3,
      StartPeriod: 90e9,
    };
    const { config } = toComposeService(variant({ Config: { Healthcheck: healthcheck } }), giteaImage);
    expect(config.healthcheck).toEqual({
      test: ["CMD-SHELL", "curl -f http://localhost:3000/ || exit 1"],
      interval: "30s",
      timeout: "5s",
      retries: 3,
      start_period: "1m30s",
    });
    const same = toComposeService(variant({ Config: { Healthcheck: healthcheck } }), {
      ...giteaImage,
      Healthcheck: healthcheck,
    });
    expect(same.config).not.toHaveProperty("healthcheck");
    const disabled = toComposeService(variant({ Config: { Healthcheck: { Test: ["NONE"] } } }), giteaImage);
    expect(disabled.config.healthcheck).toEqual({ disable: true });
  });

  it("composeDuration", () => {
    expect(composeDuration(500e6)).toBe("500ms");
    expect(composeDuration(3600e9 + 61e9)).toBe("1h1m1s");
    expect(composeDuration(2e9 + 250e6)).toBe("2s250ms");
  });

  it("maps the runtime settings that differ from the defaults", () => {
    const { name, config } = toComposeService(
      variant({
        HostConfig: {
          RestartPolicy: { Name: "on-failure", MaximumRetryCount: 5 },
          NetworkMode: "eventhorizon_gitea_default",
          Privileged: true,
          CapAdd: ["NET_ADMIN"],
          CapDrop: ["ALL"],
          Devices: [
            { PathOnHost: "/dev/ttyUSB0", PathInContainer: "/dev/ttyUSB0", CgroupPermissions: "rwm" },
            { PathOnHost: "/dev/dri", PathInContainer: "/dev/dri", CgroupPermissions: "r" },
          ],
          Ulimits: [
            { Name: "nofile", Soft: 1024, Hard: 2048 },
            { Name: "nproc", Soft: 512, Hard: 512 },
          ],
          Dns: ["10.0.0.53"],
          Sysctls: { "net.ipv4.ip_forward": "1" },
          ShmSize: 128 * 1024 ** 2,
          Memory: 1024 ** 3,
          NanoCpus: 1.5e9,
          LogConfig: { Type: "local", Config: { "max-size": "10m" } },
          Init: true,
          SecurityOpt: ["no-new-privileges:true"],
          PidMode: "host",
          IpcMode: "host",
          Tmpfs: { "/run": "", "/tmp": "size=64m" },
        },
        Config: {
          Labels: { "com.docker.compose.project": "eventhorizon_gitea" },
          User: "1000:1000",
          WorkingDir: "/app",
          Hostname: "git",
          StopSignal: "SIGINT",
          Tty: true,
          OpenStdin: true,
        },
        Mounts: [
          {
            Type: "volume",
            Name: "gitea_data",
            Source: "/var/lib/docker/volumes/gitea_data/_data",
            Destination: "/data",
            RW: false,
          },
          {
            Type: "volume",
            Name: "0f".repeat(32),
            Source: "/var/lib/docker/volumes/x/_data",
            Destination: "/cache",
            RW: true,
          },
          { Type: "tmpfs", Source: "", Destination: "/scratch", RW: true },
        ],
        NetworkSettings: {
          Networks: {
            eventhorizon_gitea_default: {
              Aliases: ["gitea2", "gitea", "web"],
              IPAMConfig: { IPv4Address: "172.30.0.10" },
            },
          },
        },
      }),
      giteaImage,
    );
    expect(name).toBe("gitea2");
    expect(config).toMatchObject({
      restart: "on-failure:5",
      user: "1000:1000",
      working_dir: "/app",
      hostname: "git",
      volumes: ["gitea_data:/data:ro", "/cache"],
      tmpfs: ["/run", "/tmp:size=64m", "/scratch"],
      networks: { default: { aliases: ["gitea", "web"], ipv4_address: "172.30.0.10" } },
      privileged: true,
      cap_add: ["NET_ADMIN"],
      cap_drop: ["ALL"],
      devices: ["/dev/ttyUSB0:/dev/ttyUSB0", "/dev/dri:/dev/dri:r"],
      ulimits: { nofile: { soft: 1024, hard: 2048 }, nproc: 512 },
      dns: ["10.0.0.53"],
      sysctls: { "net.ipv4.ip_forward": "1" },
      shm_size: "128m",
      mem_limit: "1g",
      cpus: 1.5,
      logging: { driver: "local", options: { "max-size": "10m" } },
      stop_signal: "SIGINT",
      init: true,
      tty: true,
      stdin_open: true,
      security_opt: ["no-new-privileges:true"],
      pid: "host",
      ipc: "host",
    });
  });
});
