import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveCoderConfig, resolveNeonAuthVerificationConfig, resolveNeonAuthVerificationConfigList, resolveNimApiKey, resolvePublicBaseUrl, resolveThinkerConfig, resolveTranscriptionConfig } from "./env";

describe("resolveNeonAuthVerificationConfig", () => {
  const baseUrl = "https://ep-wispy-salad-au8m5tie.neonauth.c-10.us-east-1.aws.neon.tech/neondb/auth";

  it("derives Neon JWT verification values from the configured API base URL", () => {
    expect(resolveNeonAuthVerificationConfig(baseUrl)).toEqual({
      baseUrl,
      issuer: "https://ep-wispy-salad-au8m5tie.neonauth.c-10.us-east-1.aws.neon.tech",
      audience: "https://ep-wispy-salad-au8m5tie.neonauth.c-10.us-east-1.aws.neon.tech",
      jwksUrl: `${baseUrl}/.well-known/jwks.json`,
    });
  });

  it("uses the API base URL instead of stale issuer, audience, or JWKS overrides", () => {
    expect(resolveNeonAuthVerificationConfig(`${baseUrl}/`, {
      issuer: `${baseUrl}/incorrect-issuer`,
      audience: "https://stale.example",
      jwksUrl: "https://stale.example/.well-known/jwks.json",
    })).toEqual({
      baseUrl,
      issuer: "https://ep-wispy-salad-au8m5tie.neonauth.c-10.us-east-1.aws.neon.tech",
      audience: "https://ep-wispy-salad-au8m5tie.neonauth.c-10.us-east-1.aws.neon.tech",
      jwksUrl: `${baseUrl}/.well-known/jwks.json`,
    });
  });

  it("retains explicit values only when no proxy base URL is configured", () => {
    expect(resolveNeonAuthVerificationConfig(undefined, {
      issuer: "https://issuer.example",
      audience: "https://audience.example",
      jwksUrl: "https://issuer.example/.well-known/jwks.json",
    })).toEqual({
      baseUrl: "",
      issuer: "https://issuer.example",
      audience: "https://audience.example",
      jwksUrl: "https://issuer.example/.well-known/jwks.json",
    });
  });

  it("treats a malformed base URL as unset instead of throwing at module init", () => {
    // Regression: a marketplace placeholder value ("provisioning") in a
    // backup auth URL crashed env.ts import and took down every API route.
    expect(resolveNeonAuthVerificationConfig("provisioning")).toEqual({
      baseUrl: "",
      issuer: "",
      audience: "",
      jwksUrl: "",
    });
    expect(resolveNeonAuthVerificationConfig("ftp://example.com/auth")).toEqual({
      baseUrl: "",
      issuer: "",
      audience: "",
      jwksUrl: "",
    });
  });
});

describe("resolvePublicBaseUrl", () => {
  const oldBaseUrl = process.env.PUBLIC_BASE_URL;

  // NOVA_PUBLIC_BASE_URL outranks PUBLIC_BASE_URL, so an inherited value (dev
  // sandboxes set it) would shadow the URL each test configures.
  beforeEach(() => {
    delete process.env.NOVA_PUBLIC_BASE_URL;
  });

  afterEach(() => {
    if (oldBaseUrl === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = oldBaseUrl;
    delete process.env.NOVA_PUBLIC_BASE_URL;
    delete process.env.PUBLIC_APP_URL;
    delete process.env.OAUTH_SERVER_URL;
  });

  it("preserves a configured path prefix while dropping query and hash", () => {
    process.env.PUBLIC_BASE_URL = "https://example.com/nova?utm=1#top";
    expect(resolvePublicBaseUrl()).toBe("https://example.com/nova");
  });

  it("strips trailing slashes without changing the origin", () => {
    process.env.PUBLIC_BASE_URL = "https://example.com/";
    expect(resolvePublicBaseUrl()).toBe("https://example.com");
  });

  it("falls back to the OAUTH_SERVER_URL origin when no public base URL is set", () => {
    process.env.OAUTH_SERVER_URL = "https://example.com/api/oauth";
    expect(resolvePublicBaseUrl()).toBe("https://example.com");
  });
});
describe("resolveTranscriptionConfig", () => {
  const names = ["TRANSCRIPTION_API_KEY", "TRANSCRIPTION_API_BASE_URL", "TRANSCRIPTION_MODEL", "POLLINATIONS_API_KEY"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]])) as Record<string, string | undefined>;

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("opts into the Pollinations unified API when only POLLINATIONS_API_KEY is set", () => {
    delete process.env.TRANSCRIPTION_API_KEY;
    delete process.env.TRANSCRIPTION_API_BASE_URL;
    delete process.env.TRANSCRIPTION_MODEL;
    process.env.POLLINATIONS_API_KEY = "sk-poll";
    expect(resolveTranscriptionConfig()).toEqual({
      transcriptionApiBaseUrl: "https://gen.pollinations.ai/v1",
      transcriptionApiKey: "sk-poll",
      transcriptionModel: "openai/whisper-large-v3",
    });
  });

  it("keeps legacy OpenAI defaults for a bare TRANSCRIPTION_API_KEY so it is never sent to Pollinations", () => {
    delete process.env.POLLINATIONS_API_KEY;
    delete process.env.TRANSCRIPTION_API_BASE_URL;
    delete process.env.TRANSCRIPTION_MODEL;
    process.env.TRANSCRIPTION_API_KEY = "sk-openai-legacy";
    expect(resolveTranscriptionConfig()).toEqual({
      transcriptionApiBaseUrl: "https://api.openai.com/v1",
      transcriptionApiKey: "sk-openai-legacy",
      transcriptionModel: "whisper-1",
    });
  });

  it("prefers the legacy key when both keys are set without an explicit base URL", () => {
    process.env.POLLINATIONS_API_KEY = "sk-poll";
    process.env.TRANSCRIPTION_API_KEY = "sk-openai-legacy";
    delete process.env.TRANSCRIPTION_API_BASE_URL;
    expect(resolveTranscriptionConfig().transcriptionApiKey).toBe("sk-openai-legacy");
    expect(resolveTranscriptionConfig().transcriptionApiBaseUrl).toBe("https://api.openai.com/v1");
  });

  it("honors an explicit OpenAI-compatible base URL over the Pollinations default, with POLLINATIONS_API_KEY as key fallback", () => {
    delete process.env.TRANSCRIPTION_API_KEY;
    process.env.POLLINATIONS_API_KEY = "sk-poll";
    process.env.TRANSCRIPTION_API_BASE_URL = "https://api.groq.com/openai/v1/";
    delete process.env.TRANSCRIPTION_MODEL;
    expect(resolveTranscriptionConfig()).toEqual({
      transcriptionApiBaseUrl: "https://api.groq.com/openai/v1",
      transcriptionApiKey: "sk-poll",
      transcriptionModel: "whisper-1",
    });
  });

  it("lets TRANSCRIPTION_MODEL and TRANSCRIPTION_API_KEY override everything", () => {
    process.env.POLLINATIONS_API_KEY = "sk-poll";
    process.env.TRANSCRIPTION_API_KEY = "sk-explicit";
    delete process.env.TRANSCRIPTION_API_BASE_URL;
    process.env.TRANSCRIPTION_MODEL = "custom-model";
    expect(resolveTranscriptionConfig().transcriptionApiKey).toBe("sk-explicit");
    expect(resolveTranscriptionConfig().transcriptionModel).toBe("custom-model");
  });
});

describe("resolveCoderConfig", () => {
  const names = ["NVIDIA_NIM_CODER_API_URL", "NVIDIA_NIM_CODER_API_KEY", "NVIDIA_NIM_CODER_MODEL", "POLLINATIONS_API_KEY", "NVIDIA_NIM_API_KEY"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]])) as Record<string, string | undefined>;

  beforeEach(() => {
    for (const name of names) delete process.env[name];
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("defaults the editor to Pollinations serving the gateway's own model", () => {
    process.env.POLLINATIONS_API_KEY = "sk-poll";
    expect(resolveCoderConfig()).toEqual({
      nimCoderApiUrl: "https://gen.pollinations.ai/v1",
      nimCoderApiKey: "sk-poll",
      nimCoderModel: "openai/gpt-6-luna",
    });
  });

  it("never sends an NVIDIA NIM key to the Pollinations endpoint", () => {
    process.env.NVIDIA_NIM_API_KEY = "nim-key";
    expect(resolveCoderConfig().nimCoderApiKey).toBe("");
  });

  it("honors the dedicated coder endpoint, model and key overrides", () => {
    process.env.NVIDIA_NIM_CODER_API_URL = "https://coder.example.com/v1/";
    process.env.NVIDIA_NIM_CODER_MODEL = "custom-coder";
    process.env.NVIDIA_NIM_CODER_API_KEY = "sk-coder";
    expect(resolveCoderConfig()).toEqual({
      nimCoderApiUrl: "https://coder.example.com/v1",
      nimCoderApiKey: "sk-coder",
      nimCoderModel: "custom-coder",
    });
  });

  it("falls back to the NVIDIA NIM credentials and model when pointed back at hosted NIM", () => {
    process.env.NVIDIA_NIM_CODER_API_URL = "https://integrate.api.nvidia.com/v1";
    process.env.NVIDIA_NIM_API_KEY = "nim-key";
    expect(resolveCoderConfig()).toEqual({
      nimCoderApiUrl: "https://integrate.api.nvidia.com/v1",
      nimCoderApiKey: "nim-key",
      nimCoderModel: "moonshotai/kimi-k3",
    });
  });

  it("leaves the model unset for a custom endpoint whose model must be named explicitly", () => {
    process.env.NVIDIA_NIM_CODER_API_URL = "https://coder.example.com/v1";
    expect(resolveCoderConfig().nimCoderModel).toBe("");
  });
});

describe("resolveNimApiKey", () => {
  it("prefers the dedicated NVIDIA_NIM_API_KEY name", () => {
    expect(
      resolveNimApiKey({
        NVIDIA_NIM_API_KEY: "nim-key",
        NVIDIA_NIM_GATEWAY_TOKEN: "nim-gateway-token",
        NVIDIA_API_KEY: "legacy-key",
        NOVA_NVIDIA_GATEWAY_TOKEN: "token",
      } as NodeJS.ProcessEnv)
    ).toBe("nim-key");
  });

  it("falls back to NVIDIA_NIM_GATEWAY_TOKEN and legacy gateway key names on the same NIM endpoint", () => {
    expect(resolveNimApiKey({ NVIDIA_NIM_GATEWAY_TOKEN: "nim-gateway-token" } as NodeJS.ProcessEnv)).toBe("nim-gateway-token");
    expect(resolveNimApiKey({ NVIDIA_API_KEY: "legacy-key" } as NodeJS.ProcessEnv)).toBe("legacy-key");
    expect(resolveNimApiKey({ NOVA_NVIDIA_GATEWAY_TOKEN: "gateway-token" } as NodeJS.ProcessEnv)).toBe("gateway-token");
  });

  it("skips empty or whitespace-only values to find the first valid credential", () => {
    expect(
      resolveNimApiKey({
        NVIDIA_NIM_API_KEY: "  ",
        NVIDIA_NIM_GATEWAY_TOKEN: "valid-gateway-token",
      } as NodeJS.ProcessEnv)
    ).toBe("valid-gateway-token");
  });

  it("resolves to an empty string when no key is configured", () => {
    expect(resolveNimApiKey({} as NodeJS.ProcessEnv)).toBe("");
  });

  it("prefers the NIM gateway token over both legacy credentials", () => {
    expect(resolveNimApiKey({
      NVIDIA_NIM_GATEWAY_TOKEN: "nim-gateway-token",
      NVIDIA_API_KEY: "legacy-key",
      NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
    })).toBe("nim-gateway-token");
  });

  it("prefers the legacy API key over the legacy gateway token", () => {
    expect(resolveNimApiKey({
      NVIDIA_API_KEY: "legacy-key",
      NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
    })).toBe("legacy-key");
  });

  describe.each([
    { label: "empty", blank: "" },
    { label: "spaces", blank: "   " },
    { label: "tabs and line endings", blank: "\t\r\n" },
    { label: "non-breaking spaces", blank: "\u00a0" },
  ])("with $label credentials", ({ blank }) => {
    it("skips a blank primary key for the NIM gateway token", () => {
      expect(resolveNimApiKey({
        NVIDIA_NIM_API_KEY: blank,
        NVIDIA_NIM_GATEWAY_TOKEN: "nim-gateway-token",
        NVIDIA_API_KEY: "legacy-key",
        NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
      })).toBe("nim-gateway-token");
    });

    it("skips blank dedicated credentials for the legacy API key", () => {
      expect(resolveNimApiKey({
        NVIDIA_NIM_API_KEY: blank,
        NVIDIA_NIM_GATEWAY_TOKEN: blank,
        NVIDIA_API_KEY: "legacy-key",
        NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
      })).toBe("legacy-key");
    });

    it("uses the legacy gateway token when all earlier credentials are blank", () => {
      expect(resolveNimApiKey({
        NVIDIA_NIM_API_KEY: blank,
        NVIDIA_NIM_GATEWAY_TOKEN: blank,
        NVIDIA_API_KEY: blank,
        NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
      })).toBe("legacy-gateway-token");
    });

    it("returns an empty string when every credential is blank", () => {
      expect(resolveNimApiKey({
        NVIDIA_NIM_API_KEY: blank,
        NVIDIA_NIM_GATEWAY_TOKEN: blank,
        NVIDIA_API_KEY: blank,
        NOVA_NVIDIA_GATEWAY_TOKEN: blank,
      })).toBe("");
    });
  });

  it.each([
    "NVIDIA_NIM_API_KEY",
    "NVIDIA_NIM_GATEWAY_TOKEN",
    "NVIDIA_API_KEY",
    "NOVA_NVIDIA_GATEWAY_TOKEN",
  ])("trims surrounding whitespace from %s", name => {
    expect(resolveNimApiKey({
      [name]: " \t\u00a0nvapi-Test_+/=.token\r\n ",
    })).toBe("nvapi-Test_+/=.token");
  });

  it("retains primary-key precedence when the primary key needs trimming", () => {
    expect(resolveNimApiKey({
      NVIDIA_NIM_API_KEY: " \tnim-key\r\n",
      NVIDIA_NIM_GATEWAY_TOKEN: "nim-gateway-token",
      NVIDIA_API_KEY: "legacy-key",
      NOVA_NVIDIA_GATEWAY_TOKEN: "legacy-gateway-token",
    })).toBe("nim-key");
  });

  it("skips a mixture of unset, empty, and whitespace-only credentials", () => {
    expect(resolveNimApiKey({
      NVIDIA_NIM_API_KEY: undefined,
      NVIDIA_NIM_GATEWAY_TOKEN: "",
      NVIDIA_API_KEY: "\t ",
      NOVA_NVIDIA_GATEWAY_TOKEN: " \nlegacy-gateway-token\t",
    })).toBe("legacy-gateway-token");
  });

  describe("process environment", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("resolves the gateway token from process.env when no source is passed", () => {
      vi.stubEnv("NVIDIA_NIM_API_KEY", " \t");
      vi.stubEnv("NVIDIA_NIM_GATEWAY_TOKEN", " \nnim-gateway-token\r\n");
      vi.stubEnv("NVIDIA_API_KEY", "legacy-key");
      vi.stubEnv("NOVA_NVIDIA_GATEWAY_TOKEN", "legacy-gateway-token");

      expect(resolveNimApiKey()).toBe("nim-gateway-token");
    });

    it("uses only an explicit source even when process.env has valid credentials", () => {
      vi.stubEnv("NVIDIA_NIM_API_KEY", "environment-nim-key");
      vi.stubEnv("NVIDIA_NIM_GATEWAY_TOKEN", "environment-gateway-token");
      vi.stubEnv("NVIDIA_API_KEY", "environment-legacy-key");
      vi.stubEnv("NOVA_NVIDIA_GATEWAY_TOKEN", "environment-legacy-gateway-token");

      expect(resolveNimApiKey({})).toBe("");
      expect(resolveNimApiKey({
        NOVA_NVIDIA_GATEWAY_TOKEN: "explicit-gateway-token",
      })).toBe("explicit-gateway-token");
    });
  });
});

describe("resolveNeonAuthVerificationConfigList", () => {
  const PRIMARY = "https://primary.example";
  const BACKUP = "https://backup.example";
  const SECOND = "https://second.example";

  it("returns only the primary when no backup is configured", () => {
    expect(resolveNeonAuthVerificationConfigList(PRIMARY).map(c => c.baseUrl)).toEqual([
      PRIMARY,
    ]);
  });

  it("keeps every backup as a distinct candidate, in failover order", () => {
    const THIRD = "https://third.example";
    const FOURTH = "https://fourth.example";
    const list = resolveNeonAuthVerificationConfigList(PRIMARY, [BACKUP, SECOND, THIRD, FOURTH]);
    expect(list.map(c => c.baseUrl)).toEqual([PRIMARY, BACKUP, SECOND, THIRD, FOURTH]);
    expect(list.map(c => c.issuer)).toEqual([PRIMARY, BACKUP, SECOND, THIRD, FOURTH]);
  });

  it("drops empty and duplicate backup origins, never the primary", () => {
    expect(
      resolveNeonAuthVerificationConfigList(PRIMARY, [PRIMARY, SECOND]).map(c => c.baseUrl)
    ).toEqual([PRIMARY, SECOND]);
    expect(
      resolveNeonAuthVerificationConfigList(PRIMARY, ["", undefined]).map(c => c.baseUrl)
    ).toEqual([PRIMARY]);
    expect(
      resolveNeonAuthVerificationConfigList(PRIMARY, [BACKUP, BACKUP]).map(c => c.baseUrl)
    ).toEqual([PRIMARY, BACKUP]);
    expect(
      resolveNeonAuthVerificationConfigList(PRIMARY, [BACKUP, SECOND + "/"]).map(
        c => c.baseUrl
      )
    ).toEqual([PRIMARY, BACKUP, SECOND]);
  });
});

describe("neonAuthBackupBaseUrls", () => {
  it("reads NEON_AUTH_BACKUP_BASE_URL and every numbered backup, trimmed", async () => {
    const { neonAuthBackupBaseUrls } = await import("./neonAuthUrls");
    const env = {
      NEON_AUTH_BACKUP_BASE_URL: "https://backup.example/",
      NEON_AUTH_BACKUP2_BASE_URL: "https://backup2.example",
      NEON_AUTH_BACKUP3_BASE_URL: "  https://backup3.example/  ",
      NEON_AUTH_BACKUP4_BASE_URL: "https://backup4.example",
    } as NodeJS.ProcessEnv;
    expect(neonAuthBackupBaseUrls(env)).toEqual([
      "https://backup.example",
      "https://backup2.example",
      "https://backup3.example",
      "https://backup4.example",
    ]);
    expect(neonAuthBackupBaseUrls({} as NodeJS.ProcessEnv)).toEqual([]);
  });
});

describe("resolveThinkerConfig", () => {
  const names = ["THINKER_API_URL", "THINKER_API_KEY", "THINKER_MODEL", "COARENA_API_KEY", "POLLINATIONS_API_KEY"] as const;
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]])) as Record<string, string | undefined>;

  beforeEach(() => {
    for (const name of names) delete process.env[name];
  });

  afterEach(() => {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("defaults to Coarena with GPT-6.1 Terra", () => {
    process.env.COARENA_API_KEY = "ca-" + "c".repeat(40);
    expect(resolveThinkerConfig()).toEqual({
      thinkerApiUrl: "https://coarena.ai/api/v1",
      thinkerApiKey: "ca-" + "c".repeat(40),
      thinkerModel: "gpt-6-1-terra",
    });
  });

  it("keeps Pollinations-only deployments on the Pollinations thinker route", () => {
    process.env.POLLINATIONS_API_KEY = "sk-pollinations";
    expect(resolveThinkerConfig()).toEqual({
      thinkerApiUrl: "https://gen.pollinations.ai/v1",
      thinkerApiKey: "sk-pollinations",
      thinkerModel: "community/morriszdweck/glm-5.3-flash-free",
    });
  });

  it("honors the dedicated endpoint, key and model overrides", () => {
    process.env.THINKER_API_URL = "https://thinker.example.com/v1/";
    process.env.THINKER_API_KEY = "sk-thinker";
    process.env.THINKER_MODEL = "custom-reasoner";
    expect(resolveThinkerConfig()).toEqual({
      thinkerApiUrl: "https://thinker.example.com/v1",
      thinkerApiKey: "sk-thinker",
      thinkerModel: "custom-reasoner",
    });
  });

  it("preserves the Pollinations credential for an explicit Pollinations endpoint", () => {
    process.env.THINKER_API_URL = "https://gen.pollinations.ai/v1";
    process.env.POLLINATIONS_API_KEY = "sk-pollinations";
    process.env.THINKER_MODEL = "community/reasoning-model";
    expect(resolveThinkerConfig()).toEqual({
      thinkerApiUrl: "https://gen.pollinations.ai/v1",
      thinkerApiKey: "sk-pollinations",
      thinkerModel: "community/reasoning-model",
    });
  });

  it("keeps key-only legacy thinker deployments on Pollinations", () => {
    process.env.THINKER_API_KEY = "sk-legacy-thinker";
    process.env.COARENA_API_KEY = "ca-" + "c".repeat(40);
    expect(resolveThinkerConfig()).toEqual({
      thinkerApiUrl: "https://gen.pollinations.ai/v1",
      thinkerApiKey: "sk-legacy-thinker",
      thinkerModel: "community/morriszdweck/glm-5.3-flash-free",
    });
  });

  it("sends no Coarena credential to a non-Coarena endpoint unless one is named", () => {
    process.env.THINKER_API_URL = "https://thinker.example.com/v1";
    process.env.COARENA_API_KEY = "ca-" + "c".repeat(40);
    expect(resolveThinkerConfig().thinkerApiKey).toBe("");
  });

  it("does not select the Coarena credential from a hostname substring", () => {
    process.env.THINKER_API_URL = "https://proxy.example/coarena.ai/v1";
    process.env.COARENA_API_KEY = "ca-" + "c".repeat(40);
    expect(resolveThinkerConfig().thinkerApiKey).toBe("");
  });
});
