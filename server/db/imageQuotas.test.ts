import { beforeEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { TEST_ACCOUNT_OPEN_ID } from "@shared/const";
import { imageGenerationQuotas, users } from "../../drizzle/schema";

let openId = TEST_ACCOUNT_OPEN_ID;
const fakeDb = {
  execute: vi.fn(),
  select: () => ({
    from: (table: unknown) => ({
      where: () => ({
        limit: async () => table === users ? [{ openId }] : table === imageGenerationQuotas ? [{ usedImages: 1_000_000 }] : [],
      }),
    }),
  }),
};

vi.mock("./core", () => ({ requireDb: async () => fakeDb }));
vi.mock("./users", () => ({ getUserRole: async () => "user" }));

const { claimImageGenerationForUser, getImageGenerationStatusForUser, releaseImageGenerationClaimForUser } = await import("./imageQuotas");
const dialect = new PgDialect();

beforeEach(() => {
  openId = TEST_ACCOUNT_OPEN_ID;
  fakeDb.execute.mockReset();
});

describe("built-in test account image quotas", () => {
  it("claims images beyond ordinary caps using the unlimited policy", async () => {
    fakeDb.execute.mockResolvedValue({ rows: [{ usedImages: 1_000_001 }] });
    await expect(claimImageGenerationForUser(1)).resolves.toEqual({ usedImages: 1_000_001, limit: null });
    expect(dialect.sqlToQuery(fakeDb.execute.mock.calls[0][0]).sql).not.toContain('WHERE "image_generation_quotas"."usedImages"');
  });

  it("reports unlimited remaining images even after heavy usage", async () => {
    await expect(getImageGenerationStatusForUser(1)).resolves.toMatchObject({ limit: null, unlimited: true, usedImages: 1_000_000, remainingImages: null });
  });

  it("retains usage refunds for failed generations", async () => {
    await expect(releaseImageGenerationClaimForUser(1)).resolves.toBeUndefined();
    expect(dialect.sqlToQuery(fakeDb.execute.mock.calls[0][0]).sql).toContain('GREATEST("image_generation_quotas"."usedImages" - 1, 0)');
  });
});

describe("standard user image quota regression", () => {
  beforeEach(() => {
    openId = "ordinary_user";
  });

  it("keeps free accounts capped at three images and denies exhausted claims", async () => {
    fakeDb.execute.mockResolvedValue({ rows: [] });
    await expect(claimImageGenerationForUser(2)).resolves.toBeUndefined();
    const query = dialect.sqlToQuery(fakeDb.execute.mock.calls[0][0]);
    expect(query.sql).toContain('WHERE "image_generation_quotas"."usedImages" <');
    expect(query.params.at(-1)).toBe(3);
    await expect(getImageGenerationStatusForUser(2)).resolves.toMatchObject({ limit: 3, unlimited: false, remainingImages: 0 });
  });
});
