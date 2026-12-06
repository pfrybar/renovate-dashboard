# AGENTS.md

Guidance for coding agents working on renovate-dashboard. README.md covers what the app does and how to configure it; this file covers how to change it.

## Project overview

A web app that lists pending Renovate updates from GitHub and Gitea, ticks Dependency Dashboard checkboxes, and starts the workflow that runs Renovate. It is stateless: the forges are the source of truth, and the server keeps one cached snapshot in memory.

- `server/src/` is a Node 24 Express API, bundled into one file by esbuild.
- `web/src/` is a React app built by Vite.
- `shared/types.ts` holds the types both sides use. Keep it free of Node and DOM code.
- `e2e/` drives the real React app in jsdom against the real service.

```
server/src/
  index.ts            entry: config, forges, static files
  app.ts              HTTP routes (thin wrappers around the service)
  config.ts           environment variables
  service.ts          snapshot building, checkbox edits, runner control
  forge/types.ts      the Forge interface every forge implements
  forge/github.ts     GitHub: GraphQL for reads, REST for writes
  forge/gitea.ts      Gitea: REST
  forge/demo.ts       in-memory forge for DEMO=1 and tests
  forge/runs.ts       workflow run status mapping
  renovate/dashboard.ts   parse and edit the dashboard issue body
  renovate/summary.ts     name, versions and update type from titles
  renovate/prbody.ts      the updates table in a PR body
```

## Setup commands

- Install: `npm install`
- API with sample data: `npm run dev:demo` (port 8080)
- UI dev server: `npm run dev:web` (port 5173, proxies `/api` to 8080)
- API against real forges: `npm run dev:server` with the variables from `.env.example`

## Build and test commands

Run all of these before finishing a change. CI runs the same four.

- `npm run typecheck`
- `npm run format:check` (fix with `npm run format`)
- `npm test`
- `npm run build`

Run one test file with `npx tsx --test server/src/renovate/dashboard.test.ts`.

To check the image: `docker build -t renovate-dashboard:dev .` then `docker run --rm -e DEMO=1 -p 8080:8080 renovate-dashboard:dev`.

## Code style

- TypeScript, strict, with `noUncheckedIndexedAccess`. ES modules.
- Server imports use the `.js` extension (`./service.js`); web imports use none.
- Prettier decides formatting: single quotes, semicolons, trailing commas, 120 columns.
- No runtime dependencies beyond Express on the server, and React on the web. Ask before adding one.
- Plain CSS in `web/src/styles.css`, using the custom properties at the top. Every colour needs a light and a dark value.
- Comments explain why, or describe a format that comes from Renovate or a forge. Do not narrate the code.

## Testing instructions

- Tests use `node:test` and run through `tsx`. Test files sit next to the code as `*.test.ts`.
- Forge clients are tested with `server/src/testing/fetch.ts`, which stands in for `fetch`. Assert on the requests as well as the results: the paths, query parameters and bodies are the contract with the forge.
- `service.test.ts` and `e2e/app.test.tsx` use the demo forges, which render dashboards in Renovate's format. A change to the demo forge is a change to those tests' fixtures.
- Add or update a test for every behaviour change. Parser changes need a case with the exact markdown that prompted them.
- Write dashboard and PR-body fixtures by hand. Renovate is AGPL-licensed, so do not copy its fixture files into this repository.

## Renovate formats

The parsers follow Renovate's source, not its documentation. When changing them, read the current code:

- Dashboard body: `lib/workers/repository/dependency-dashboard.ts` in `renovatebot/renovate`.
- Detected Dependencies section: `lib/workers/repository/package-files.ts`.
- PR body table: `lib/workers/repository/update/pr/body/updates-table.ts`.

Facts the code depends on:

- Renovate acts on a line only if it contains ` - [x] <!-- <marker>-branch=<branch> -->` with a lowercase `x`. `setChecks` must change that one character and nothing else.
- Renovate rewrites the whole issue on every run. Always re-read the issue immediately before editing it, as `checkRepo` in `service.ts` does.
- PR links in the body are `../pull/N` on GitHub and `pulls/N` on Gitea.
- Titles vary: semantic-commit prefixes, a trailing `(base-branch)`, `[SECURITY]`, and custom templates. `summary.test.ts` has real examples; extend it when you meet a new shape.

## Forge APIs

- Check an endpoint against the forge's API reference before using it. For Gitea that is the swagger file in `go-gitea/gitea` (`templates/swagger/v1-swagger.generated.json`); note which release added the endpoint in the comment at the top of `gitea.ts` and in the README's version table.
- Gitea's version jumped from 1.27 to 28.0. Compare versions with `versionAtLeast`.
- Gitea caps page size at 50 by default. Paginate with `paginate`, never assume one page.
- A new forge capability goes into the `Forge` interface first, then into `github.ts`, `gitea.ts` and `demo.ts`.
- Per-repository failures must not fail the whole snapshot. Return the `Error` for that repository, as `getRepoDetails` does.

## Security considerations

- The app has no authentication, by design: it is deployed behind an authenticating proxy. Do not add endpoints that return tokens, environment variables or raw forge responses.
- Tokens come from environment variables only. Never log them, write them to disk, or include them in error messages. `HttpError` strips query strings from URLs for this reason.
- The server sends tokens only to the configured forge URLs. Do not make requests to URLs taken from issue bodies, PR bodies or other forge content.
- Text from forges (titles, package names, notes) is untrusted. Render it as React text; do not use `dangerouslySetInnerHTML`.
- The only writes are: editing a dashboard issue body, and dispatching a configured workflow. Keep new writes behind an explicit user action and say so in the README.

## Releasing

- A release is a pushed tag `vMAJOR.MINOR.PATCH` on a commit that is on `main`. The `release` job in `.github/workflows/ci.yml` creates the GitHub Release after the image is published; do not create releases by hand.
- Do not create or push tags unless asked to.
- The release step is a shell script inside the workflow. After changing it, extract it and run it with a stand-in `gh` on the `PATH` to check the arguments it would pass.

## Commit and PR guidelines

- One logical change per commit, with an imperative subject line.
- Update README.md when configuration, token scopes, supported forge versions or the API change.
- Do not commit `dist/`, `node_modules/` or `.env` files.
