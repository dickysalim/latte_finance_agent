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
- `src/tools.ts`: tools. Memory, listing accounts and categories, and recording an expense, income, transfer or multi-item receipt.
- `src/photo.ts`: reads a photo from the `latte-finance-receipts` R2 bucket.
- `src/api.ts`: calls the API worker's `agent/` routes (`AgentApi` entrypoint, service binding only), as the person talking.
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

The two workers bind to each other. For a new setup, deploy this worker once without its `API` binding, then the API worker, then this one.
After that, when the `agent/` routes change, deploy the API worker first.
Set the secret once with `wrangler secret put SOLMS_V2_DEEPSEEK_KEY`.
