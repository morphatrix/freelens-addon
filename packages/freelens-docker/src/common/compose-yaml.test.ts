import { describe, expect, it } from "vitest";
import { COMPOSE_ENV_MASK, composeYaml, toYaml, yamlScalar } from "./compose-yaml";

describe("yamlScalar", () => {
  it("leaves plain strings bare", () => {
    expect(yamlScalar("gitea/gitea:1.22".replace(":", "-"))).toBe("gitea/gitea-1.22");
    expect(yamlScalar("/data")).toBe("/data");
    expect(yamlScalar("unless-stopped")).toBe("unless-stopped");
    expect(yamlScalar("••••••")).toBe("••••••");
  });

  it("quotes strings YAML would read otherwise", () => {
    expect(yamlScalar("")).toBe('""');
    expect(yamlScalar("8080:80")).toBe('"8080:80"');
    expect(yamlScalar("gitea/gitea:1.22")).toBe('"gitea/gitea:1.22"');
    expect(yamlScalar("a #comment")).toBe('"a #comment"');
    expect(yamlScalar("#x")).toBe('"#x"');
    expect(yamlScalar("-v")).toBe('"-v"');
    expect(yamlScalar("*alias")).toBe('"*alias"');
    expect(yamlScalar("&anchor")).toBe('"&anchor"');
    expect(yamlScalar("!tag")).toBe('"!tag"');
    expect(yamlScalar("{x}")).toBe('"{x}"');
    expect(yamlScalar("[x]")).toBe('"[x]"');
    expect(yamlScalar("@x")).toBe('"@x"');
    expect(yamlScalar("'x")).toBe(`"'x"`);
    expect(yamlScalar(" padded")).toBe('" padded"');
    expect(yamlScalar("trailing ")).toBe('"trailing "');
  });

  it("quotes strings that look like booleans, null or numbers", () => {
    for (const s of ["true", "False", "yes", "NO", "on", "off", "y", "n", "null", "~"]) {
      expect(yamlScalar(s)).toBe(`"${s}"`);
    }
    for (const s of ["3000", "0.5", "-1", "+2", "1e3", "0x1F", "0o17", ".inf", ".NaN", "1_000"]) {
      expect(yamlScalar(s)).toBe(`"${s}"`);
    }
  });

  it("escapes quotes, backslashes and newlines", () => {
    expect(yamlScalar('say "hi"')).toBe('say "hi"');
    expect(yamlScalar('"hi"')).toBe('"\\"hi\\""');
    expect(yamlScalar("a\nb")).toBe('"a\\nb"');
    expect(yamlScalar("C:\\x")).toBe('"C:\\\\x"');
  });

  it("writes numbers and booleans bare", () => {
    expect(yamlScalar(3)).toBe("3");
    expect(yamlScalar(0.5)).toBe("0.5");
    expect(yamlScalar(true)).toBe("true");
  });
});

describe("toYaml", () => {
  it("writes nested maps, lists, lists of maps and empty collections", () => {
    const yaml = toYaml({
      services: {
        web: {
          image: "nginx",
          ports: ["8080:80", "53:53/udp"],
          networks: { proxy: { aliases: ["web"], ipv4_address: "172.18.0.9" }, other: {} },
          ulimits: { nofile: { soft: 1024, hard: 2048 } },
          devices: [],
          list_of_maps: [{ a: 1, b: "x" }, { c: true }],
          "com.example:key": "v",
        },
      },
    });
    expect(yaml).toBe(
      [
        "services:",
        "  web:",
        "    image: nginx",
        "    ports:",
        '      - "8080:80"',
        '      - "53:53/udp"',
        "    networks:",
        "      proxy:",
        "        aliases:",
        "          - web",
        "        ipv4_address: 172.18.0.9",
        "      other: {}",
        "    ulimits:",
        "      nofile:",
        "        soft: 1024",
        "        hard: 2048",
        "    devices: []",
        "    list_of_maps:",
        "      - a: 1",
        "        b: x",
        "      - c: true",
        '    "com.example:key": v',
        "",
      ].join("\n"),
    );
  });
});

describe("composeYaml", () => {
  const service = {
    name: "gitea",
    config: { image: "gitea/gitea:1.22", environment: { USER_UID: "1000", SECRET: "s3cret:x" } },
  };

  it("masks environment values unless revealed", () => {
    const masked = composeYaml(service, false);
    expect(masked).toContain(`USER_UID: ${COMPOSE_ENV_MASK}`);
    expect(masked).not.toContain("s3cret");
    expect(masked).not.toContain("1000");
    expect(masked.startsWith("services:\n  gitea:\n")).toBe(true);
    const shown = composeYaml(service, true);
    expect(shown).toContain('USER_UID: "1000"');
    expect(shown).toContain('SECRET: "s3cret:x"');
  });
});
