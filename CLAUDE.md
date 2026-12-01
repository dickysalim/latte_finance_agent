# Latte Finance agent: rules for Claude and contributors

This repo is **public**. Treat every file, commit and log line as world-readable.

- Never commit secrets (`.dev.vars`, `.env*`, `.wrangler-home/`, `.wrangler/`, API keys). Production secrets go through `wrangler secret put` only.
- Never commit personal data. Use fake data such as `alice@example.com`.
- Never log message text, replies or memories.
- Every wrangler command runs with a project-local config, set on the command only:
  `HOME="$PWD/.wrangler-home" XDG_CONFIG_HOME="$PWD/.wrangler-home/cfg" npx wrangler <command>`
- No public route: only the API worker calls this one. The API worker does the authentication.
- Every query is limited to the household id of the turn.
- Schema changes are new migrations in `latte_finance_worker/migrations`, never here.
- Finance tools use the API worker's `agent/` routes, kept apart from the app's routes. The person comes from the turn, never from the model.
- Solms saves money records only after the person confirms.
- Before every commit: `npm test`, `npm run typecheck`, and read `git diff --cached`.
