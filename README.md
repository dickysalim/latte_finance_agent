# Latte Finance agent

Solms, the personal finance assistant inside Latte Finance: a Cloudflare Worker with one Durable Object per person.

```
app  ->  API worker POST /solms-chat (checks the login)  ->  service binding  ->  this worker  ->  DeepSeek
```

This worker has no public address. It shares the D1 database `latte-finance-db`; the API worker
(`latte_finance_worker`) owns the schema.

- `src/session.ts`: the Durable Object, one turn at a time.
- `src/agent.ts`: the tool loop.
- `src/memory.ts`: short-term (sessions, summaries) and long-term (facts) memory.
- `src/tools.ts`: tools. Memory only for now.
- `src/llm.ts`: DeepSeek.

## Develop

```bash
npm install
cp .dev.vars.example .dev.vars   # add your DeepSeek key
npm test                         # needs ../latte_finance_worker for the migrations
npm run typecheck
```

Run it together with the API worker, so both share one local database (from `latte_finance_worker`):

```bash
npx wrangler dev -c wrangler.toml -c ../latte_finance_agent/wrangler.toml
```

## Deploy

Deploy this worker before the API worker: the API worker binds to it by name.
Set the secret once with `wrangler secret put SOLMS_V2_DEEPSEEK_KEY`.
