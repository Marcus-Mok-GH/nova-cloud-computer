import { describe, expect, it } from "vitest";
import {
  configuredChainUrls,
  configuredStandbyUrls,
  MAX_STANDBY_NUMBER,
  standbyUrlEnvName,
} from "./chain";

describe("configuredStandbyUrls", () => {
  it("reads BACKUP_DATABASE_URL and every numbered standby, in order", () => {
    const env = {
      BACKUP_DATABASE_URL: "postgres://b1",
      BACKUP2_DATABASE_URL: "postgres://b2",
      BACKUP3_DATABASE_URL: "postgres://b3",
      BACKUP4_DATABASE_URL: "postgres://b4",
      BACKUP5_DATABASE_URL: "postgres://b5",
    } as NodeJS.ProcessEnv;
    expect(configuredStandbyUrls(env)).toEqual([
      { backend: "backup", url: "postgres://b1", directUrl: "postgres://b1" },
      { backend: "backup2", url: "postgres://b2", directUrl: "postgres://b2" },
      { backend: "backup3", url: "postgres://b3", directUrl: "postgres://b3" },
      { backend: "backup4", url: "postgres://b4", directUrl: "postgres://b4" },
      { backend: "backup5", url: "postgres://b5", directUrl: "postgres://b5" },
    ]);
  });

  it("prefers the pooled URL for traffic and the unpooled one for DDL", () => {
    const env = {
      BACKUP3_DATABASE_URL: "postgres://pooled",
      BACKUP3_DATABASE_URL_UNPOOLED: "postgres://direct",
    } as NodeJS.ProcessEnv;
    expect(configuredStandbyUrls(env)).toEqual([
      { backend: "backup3", url: "postgres://pooled", directUrl: "postgres://direct" },
    ]);
  });

  it("allows gaps in the numbering and ignores blank values", () => {
    const env = {
      BACKUP_DATABASE_URL: "  ",
      BACKUP2_DATABASE_URL: "postgres://b2",
      BACKUP5_DATABASE_URL_UNPOOLED: "postgres://b5",
    } as NodeJS.ProcessEnv;
    expect(configuredStandbyUrls(env).map(hop => hop.backend)).toEqual(["backup2", "backup5"]);
  });

  it("reads no more than the maximum numbered standby", () => {
    const env: NodeJS.ProcessEnv = {};
    for (let n = 1; n <= MAX_STANDBY_NUMBER + 3; n += 1) {
      env[standbyUrlEnvName(n)] = `postgres://b${n}`;
    }
    expect(configuredStandbyUrls(env)).toHaveLength(MAX_STANDBY_NUMBER);
  });

  it("names the first standby BACKUP_DATABASE_URL and the rest BACKUPn_DATABASE_URL", () => {
    expect(standbyUrlEnvName(1)).toBe("BACKUP_DATABASE_URL");
    expect(standbyUrlEnvName(2)).toBe("BACKUP2_DATABASE_URL");
    expect(standbyUrlEnvName(9)).toBe("BACKUP9_DATABASE_URL");
    expect(standbyUrlEnvName(10)).toBe("BACKUP10_DATABASE_URL");
    expect(MAX_STANDBY_NUMBER).toBe(10);
  });
});

describe("configuredChainUrls", () => {
  it("puts the primary first, preferring the pooled URL", () => {
    const env = {
      DATABASE_URL: "postgres://primary-pooled",
      DATABASE_URL_UNPOOLED: "postgres://primary-direct",
      BACKUP_DATABASE_URL: "postgres://b1",
    } as NodeJS.ProcessEnv;
    expect(configuredChainUrls(env)).toEqual([
      { backend: "primary", url: "postgres://primary-pooled", directUrl: "postgres://primary-direct" },
      { backend: "backup", url: "postgres://b1", directUrl: "postgres://b1" },
    ]);
  });

  it("falls back to the direct primary URL and reports no primary when neither is set", () => {
    expect(
      configuredChainUrls({ DATABASE_URL_UNPOOLED: "postgres://direct" } as NodeJS.ProcessEnv)
    ).toEqual([
      { backend: "primary", url: "postgres://direct", directUrl: "postgres://direct" },
    ]);
    expect(configuredChainUrls({} as NodeJS.ProcessEnv)).toEqual([]);
  });
});
