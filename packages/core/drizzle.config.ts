import { defineConfig } from "drizzle-kit";

// drizzle-kit only generates SQL here; applying migrations is the job of
// whichever runtime owns the libSQL database (the sync server), so
// credential wiring never lives in this package.
export default defineConfig({
  out: "./src/adapters/libsql/migrations",
  schema: "./src/adapters/libsql/schema.ts",
  dialect: "sqlite",
});
