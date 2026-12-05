declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    PHOTOS: R2Bucket;
    /** The API worker's AgentApi entrypoint: the agent/ routes. */
    API: Fetcher;
    CHAT_SESSION: DurableObjectNamespace<import("./src/session").ChatSession>;
    DEEPSEEK_MODEL: string;
    /** Optional, for local testing: seconds of quiet before Solms sleeps on a chat. */
    SLEEP_AFTER_SECONDS?: string;
    /** Wrangler secret. Never in wrangler.toml or git. */
    SOLMS_V2_DEEPSEEK_KEY: string;
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
}
