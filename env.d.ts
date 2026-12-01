declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    CHAT_SESSION: DurableObjectNamespace<import("./src/session").ChatSession>;
    DEEPSEEK_MODEL: string;
    /** Wrangler secret. Never in wrangler.toml or git. */
    SOLMS_V2_DEEPSEEK_KEY: string;
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
}
