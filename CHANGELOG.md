# Changelog

## 0.3.34 — 2026-12-03

- Explain in English and Russian that the BB plugin does not set up Muse’s built-in connectors, how Gmail sign-in codes are used, and how Muse Spark can use MCP tools already configured for a BB chat. Thanks to @Geczy for [issue #1](https://github.com/VKirill/muse-ai-connector/issues/1).

## 0.3.33 — 2026-12-03

- Retry temporary Muse gateway dial failures within a shared 20-second deadline. Keep upgrade errors separate from account sign-in status and omit raw response text from retry logs. Thanks to @Geczy for [PR #2](https://github.com/VKirill/muse-ai-connector/pull/2).
- Reduce filesystem work when several processes update the account or session registry. Do not remove a lock when its owner released it before the stale check.
