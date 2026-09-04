import { describe, expect, it } from "vitest";
import { loadEnv } from "../env";

const SECRET = "s".repeat(32);

describe("loadEnv", () => {
  it("runs on defaults outside production", () => {
    const env = loadEnv({});
    expect(env.NODE_ENV).toBe("development");
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.TRUSTED_ORIGINS).toEqual([]);
  });

  it("requires the auth secret and URL in production", () => {
    expect(() => loadEnv({ NODE_ENV: "production" })).toThrow(
      /BETTER_AUTH_SECRET is required when NODE_ENV=production/,
    );
    expect(() =>
      loadEnv({ NODE_ENV: "production", BETTER_AUTH_SECRET: SECRET }),
    ).toThrow(/BETTER_AUTH_URL is required when NODE_ENV=production/);
    expect(
      loadEnv({
        NODE_ENV: "production",
        BETTER_AUTH_SECRET: SECRET,
        BETTER_AUTH_URL: "https://app.example",
      }).NODE_ENV,
    ).toBe("production");
  });

  it("splits and trims TRUSTED_ORIGINS", () => {
    expect(
      loadEnv({ TRUSTED_ORIGINS: "https://a.example, https://b.example ,," })
        .TRUSTED_ORIGINS,
    ).toEqual(["https://a.example", "https://b.example"]);
  });
});
