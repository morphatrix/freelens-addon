import { readFileSync } from "node:fs";

import type Docker from "dockerode";

/** Reads a JSON payload captured from a real Docker daemon. */
export function dockerFixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../src/main/docker/fixtures/${name}`, import.meta.url), "utf8")) as T;
}

/** gitea2, on the `proxy` network, as `docker inspect` returns it. */
export const inspectFixture = dockerFixture<Docker.ContainerInspectInfo>("container-inspect.json");

/** The same container run like technitium3, with `--network host`: no port bindings, exposed ports only. */
export const hostModeInspect: Docker.ContainerInspectInfo = {
  ...inspectFixture,
  Name: "/technitium3",
  HostConfig: { ...inspectFixture.HostConfig, NetworkMode: "host" },
  Config: { ...inspectFixture.Config, ExposedPorts: { "53/tcp": {}, "53/udp": {}, "5380/tcp": {} } },
  NetworkSettings: {
    ...inspectFixture.NetworkSettings,
    Ports: {},
    Networks: { host: { ...inspectFixture.NetworkSettings.Networks.proxy!, Aliases: null } as never },
  },
};
