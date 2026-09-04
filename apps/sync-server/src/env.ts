import { z } from "zod";

const optionalString = z.string().min(1).optional();

const envSchema = z.object({
  /**
   * `production` is what Better Auth keys its own safeguards on (rate
   * limiting, refusing the development secret) and what makes
   * `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` mandatory below.
   */
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  HOSTNAME: z.string().min(1).default("0.0.0.0"),
  DATABASE_URL: z.string().min(1).default("file:./data/sync.db"),
  DATABASE_AUTH_TOKEN: optionalString,
  DATABASE_ENCRYPTION_KEY: optionalString,
  /** Directory of the built SPA to serve; unset in development (Vite proxies to us). */
  STATIC_ROOT: optionalString,
  /** How long tombstones and processed event ids are kept before pruning. */
  SYNC_RETENTION_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30 * 24 * 60 * 60 * 1000),
  SYNC_PRUNE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60 * 60 * 1000),
  /**
   * Signs session cookies and OAuth state. Better Auth falls back to a
   * development secret (with a warning) when unset and refuses to start
   * in production without one.
   */
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  /**
   * The origin the browser talks to — `http://localhost:3000` behind the
   * Vite proxy, the public URL in production. Better Auth builds OAuth
   * callback URLs from it and infers it from the request when unset.
   */
  BETTER_AUTH_URL: z.url().optional(),
  /** Extra origins allowed to hit the auth endpoints, comma-separated. */
  TRUSTED_ORIGINS: z
    .string()
    .optional()
    .transform((raw) =>
      raw === undefined
        ? []
        : raw
            .split(",")
            .map((origin) => origin.trim())
            .filter((origin) => origin.length > 0),
    ),
  GITHUB_CLIENT_ID: optionalString,
  GITHUB_CLIENT_SECRET: optionalString,
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
});

const PRODUCTION_REQUIRED = ["BETTER_AUTH_SECRET", "BETTER_AUTH_URL"] as const;

const checkedEnvSchema = envSchema.superRefine((env, ctx) => {
  if (env.NODE_ENV !== "production") return;
  for (const key of PRODUCTION_REQUIRED) {
    if (env[key] === undefined) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: `${key} is required when NODE_ENV=production`,
      });
    }
  }
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = checkedEnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${parsed.error.message}`);
  }
  return parsed.data;
}
