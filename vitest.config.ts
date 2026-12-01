import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

export default defineConfig(async () => {
  // The API worker owns the schema: it must be checked out next to this repository.
  const migrations = await readD1Migrations(new URL("../latte_finance_worker/migrations", import.meta.url).pathname);
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, SOLMS_V2_DEEPSEEK_KEY: "test-key-not-real" },
          // The API worker is another repository: stand in for it.
          serviceBindings: { API: () => Response.json({}) as any },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"], testTimeout: 20000 },
  };
});
