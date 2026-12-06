# renovate-dashboard

One page that shows every dependency update [Renovate](https://docs.renovatebot.com/) has found across your GitHub and Gitea repositories. Tick the ones you want, start a Renovate run, and watch them turn into pull requests.

It reads each repository's Dependency Dashboard issue and open Renovate pull requests, so it has no database and no state of its own.

## What it does

- Finds every repository your tokens can see that has a Renovate config file.
- Shows the available updates in one list, grouped by repository. Each row has the dependency, the current and new version, and whether the change is major, minor or patch.
- Marks updates that already have a pull request, with its CI status and a link that opens it. Reviewing and merging happen on the forge.
- Lets you select updates that are still waiting and request their pull requests. This ticks the same checkboxes you would tick on the dashboard issue.
- Starts the workflow that runs Renovate, follows the run, and refreshes when it finishes.
- Works on a phone and on a desktop, in light and dark mode.

## Try it

Demo mode serves sample data from two made-up forges and needs no tokens. Requesting pull requests and running Renovate both work.

```sh
npm install
npm run build
DEMO=1 npm start
```

Open http://localhost:8080.

## Run it

```sh
docker run --rm -p 8080:8080 \
  -e GITHUB_TOKEN=ghp_... \
  -e GITEA_URL=https://git.example.com \
  -e GITEA_TOKEN=... \
  -e RENOVATE_RUNNERS=gitea:infra/renovate:renovate.yml \
  ghcr.io/OWNER/renovate-dashboard:latest
```

Set at least one forge. [deploy/compose.yaml](deploy/compose.yaml) is a Compose example.

> **The app has no login.** It holds tokens that can edit issues and start workflows, and anyone who can open the page can use them. Run it behind a reverse proxy that authenticates users, or on a private network.

It can be served under a sub-path: the page uses relative URLs, so a proxy that strips the prefix is enough.

## Configuration

Everything is set through environment variables.

| Variable | Default | Purpose |
|---|---|---|
| `GITHUB_TOKEN` | | GitHub personal access token. Leave unset to skip GitHub. |
| `GITHUB_API_URL` | `https://api.github.com` | REST base URL. For GitHub Enterprise Server use `https://HOST/api/v3`. |
| `GITHUB_AFFILIATION` | `owner,organization_member` | Which repositories to list. Add `collaborator` to include repositories other people shared with you. |
| `GITEA_URL` | | Base URL of the Gitea instance, for example `https://git.example.com`. |
| `GITEA_TOKEN` | | Gitea access token. Required with `GITEA_URL`. |
| `RENOVATE_RUNNERS` | | Workflows that run Renovate. See [Running Renovate](#running-renovate). |
| `REPO_INCLUDE` | | Comma-separated patterns. When set, only matching repositories are read. |
| `REPO_EXCLUDE` | | Comma-separated patterns for repositories to skip. |
| `DASHBOARD_TITLE` | `Dependency Dashboard` | Title of the dashboard issue, if you changed it in Renovate. |
| `BRANCH_PREFIX` | `renovate/` | Branch prefix that marks a pull request as Renovate's. |
| `CACHE_TTL` | `300` | Seconds to keep results before reading the forges again. The Refresh button always reads again. |
| `PORT` | `8080` | Port to listen on. |
| `DEMO` | | Set to `1` to serve sample data instead of reading any forge. |

Patterns match `owner/name`, `*` matches anything, and a `github:` or `gitea:` prefix limits a pattern to one forge. For example: `REPO_EXCLUDE=github:someorg/*,infra/archive-*`.

### Tokens

**GitHub.** A classic personal access token with the `repo` scope. A fine-grained token also works but covers a single owner, so it cannot see your personal repositories and an organisation's at the same time. It needs Metadata, Contents and Pull requests read access, and Issues read and write. If the Renovate workflow is on GitHub, add Actions read and write.

**Gitea.** A token with these scopes:

| Scope | Used for |
|---|---|
| `read:user` | Identifying the token's user |
| `read:organization` | Listing organisation repositories |
| `write:issue` | Reading dashboards and ticking their checkboxes |
| `write:repository` | Reading files, pull requests and commit statuses, and starting the workflow |

The token's user needs write access to a repository to tick boxes on its dashboard, because the issue belongs to the Renovate bot.

## What Renovate needs

- The Dependency Dashboard must be on. `config:recommended` turns it on.
- The repository must have issues enabled, since the dashboard is an issue. Repositories with a Renovate config but no dashboard are listed under Repositories with the reason.
- For updates to wait for your approval, set [`dependencyDashboardApproval`](https://docs.renovatebot.com/configuration-options/#dependencydashboardapproval), for everything or in a `packageRules` entry.

## Running Renovate

Ticking a box does nothing by itself. Renovate reads the dashboard on its next run and acts then, so the app shows a ticked update as "PR requested, waiting for the next Renovate run" and offers to start a run.

`RENOVATE_RUNNERS` names the workflow to start:

```
forge:owner/repo:workflow-file[@ref]
```

For example `gitea:infra/renovate:renovate.yml`, or `gitea:infra/renovate:renovate.yml@main` to pin the branch. Without `@ref` the repository's default branch is used. Separate several runners with commas; each gets its own control. One runner that covers both forges is the usual setup.

The workflow needs a `workflow_dispatch` trigger. [deploy/renovate-workflow.example.yml](deploy/renovate-workflow.example.yml) is a Gitea Actions workflow that runs Renovate against Gitea and GitHub.

While a run is queued or in progress, the button is disabled and a second run is not started.

### Gitea versions

| Feature | Needs Gitea |
|---|---|
| Starting the workflow | 1.24 |
| Showing run status | 1.25 |
| Following the exact run that was started | 1.26 |
| Refusing to overwrite a dashboard that changed in the meantime | 1.26 |

Older versions still list updates. On versions before 1.26, edits are made from a fresh read of the issue, which leaves a short window in which a concurrent Renovate run could overwrite the tick.

## How it works

1. **Find repositories.** The app lists the repositories each token can see, skips archived ones, and keeps those with a Renovate config file under any of the names Renovate accepts (`renovate.json`, `renovate.json5`, `.github/renovate.json`, `.renovaterc`, and so on).
2. **Read the dashboard.** Each update on the dashboard is a checkbox line that carries a branch name and a title. The app parses the sections and the lines.
3. **Work out the versions.** The dashboard line does not say which versions are involved. The new version comes from the title ("Update dependency grafana to v13"), the current one from the dashboard's Detected Dependencies section, and for open pull requests both come from the table in the pull request body. Comparing the two gives major, minor or patch.
4. **Request.** The app reads the issue again, changes `[ ]` to `[x]` on exactly the selected lines, and saves it. Nothing else in the issue is touched.
5. **Run.** The app dispatches the workflow, polls the run, and reads the forges again when it finishes.

Updates in these dashboard sections can be ticked: Pending Approval, Awaiting Schedule, Rate-Limited, Errored, Pending Status Checks, PR Creation Approval Required and Group Size Not Met. Other sections are shown without a checkbox, because ticking them discards commits or changes automerge behaviour; use the dashboard for those.

## Limits

- Versions are a best effort. Grouped updates show the group name and a package count instead of versions. When Renovate's titles are customised beyond recognition, the row shows the title's text.
- Pull requests cannot be approved or merged from the app.
- Only the "create this update" checkboxes are offered. Rebase and recreate are left to the dashboard.
- The Gitea client is tested against Gitea's API specification with mocked responses, and the GitHub client's read paths against github.com.

## Develop

Requires Node 24.

```sh
npm install
npm run dev:demo     # API on :8080 with sample data
npm run dev:web      # UI on :5173, proxying /api to :8080
```

Use `npm run dev:server` instead of `dev:demo` to read real forges; it takes the same environment variables as the image.

```sh
npm run typecheck
npm test
npm run format
npm run build        # dist/web and dist/server/index.mjs
```

[AGENTS.md](AGENTS.md) describes the layout and conventions.

### API

| Route | Purpose |
|---|---|
| `GET /api/snapshot` | Everything the page shows. `?refresh=1` skips the cache. |
| `POST /api/check` | Body `{ "ids": [...], "checked": true }`. Ticks or unticks dashboard checkboxes. |
| `GET /api/runners/:id` | The runner's current or most recent run. |
| `POST /api/runners/:id/run` | Starts the workflow. |
| `GET /healthz` | Liveness check. |

## Dependency updates

Renovate keeps the npm packages, the Node and Alpine base images and the CI actions up to date. Each update is a pull request that CI typechecks, tests and builds, image included.

- Minor and patch updates to build and test tooling, and minor, patch and digest updates to CI actions, merge by themselves once CI passes.
- Everything else waits for review: the runtime dependency (Express), the Alpine base image, and any major update.
- A new Node major waits for approval on the Dependency Dashboard, because the esbuild target in `package.json` has to move with it.

Updates are scheduled between midnight and 6am Central time.

## Image

`.github/workflows/ci.yml` runs the checks, then builds the image for `linux/amd64` and `linux/arm64` and pushes it to `ghcr.io/<owner>/<repo>`:

| Trigger | Tags |
|---|---|
| Push to `main` | `latest`, `sha-<commit>` |
| Tag `v1.2.3` | `1.2.3`, `1.2`, `sha-<commit>`, and a [GitHub Release](#release) |
| Pull request | Built, not pushed |

The image runs as a non-root user (UID 10001), needs no writable filesystem, and contains only the Node binary and the bundled app.

### Verify an image

Every published image carries a signed [build provenance attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations): a statement, signed through Sigstore with the workflow's identity, that this exact image digest was built by this repository's CI workflow from a given commit. To check an image before running it:

```sh
gh attestation verify oci://ghcr.io/OWNER/renovate-dashboard:latest --repo OWNER/renovate-dashboard
```

The command fails if the image was not built by this repository's workflow or was changed afterwards.

## Release

Push a version tag for a commit that is on `main`:

```sh
git tag v1.2.3
git push origin v1.2.3
```

CI runs the checks, publishes the image as `1.2.3` and `1.2`, and then creates the GitHub Release. The release notes give the image to pull and list the changes since the previous release. A tag with a suffix, such as `v1.3.0-rc.1`, is published as a pre-release.

`latest` always follows `main` and is not moved by a release. Pin a version tag to change only when you release.
