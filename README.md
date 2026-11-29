# ci-doctor

Finds where a repo's GitHub Actions time goes, from the run history GitHub already keeps.

```
npx tsx src/cli.ts owner/repo            # last 300 completed runs
npx tsx src/cli.ts owner/repo --runs 500 --branch main --out ./out
```

Set `GITHUB_TOKEN` (any token that can read public repos; `gh auth token` works). It only reads:
no pushes, no comments, no pull requests. It writes `report.md`, plus patched workflow files when
a fix is safe to make mechanically.

## What it checks

| Check | How |
|---|---|
| **Shared step that's slow in some jobs** | The same `uses:` step with the same inputs, on the same runner type, several times slower in some jobs than in others. That usually means a cache, disk or permission one job gets and another doesn't. Steps that share a name but run different commands are never compared. |
| **Dependencies installed with no cache** | `npm ci` / `pnpm install` / `pip install` etc. with no `cache:` on setup-node / setup-python / pnpm/action-setup / setup-uv and no `actions/cache`. Local composite actions (`uses: ./.github/actions/x`) are read and expanded. A local action it can't read is skipped rather than guessed about. The cost is the install step's real median time from the logs. |
| **Runs that kept going after a newer push** | Same workflow and branch, a newer commit started while the old run was still running, and the workflow has no `concurrency:` group. Only the job time after the newer push is counted as waste. |
| **Flaky workflows** | The same commit failed and then passed (a re-run, or another run). |
| **Jobs without `timeout-minutes`** | A hung job runs for GitHub's 6-hour default. Suggests 3× the longest run seen. |

The patcher only adds `cache:` when it is safe: the lockfile is at the repo root, the job doesn't
change working directory, and for pnpm, `pnpm/action-setup` runs before `setup-node`. Otherwise it
says why it didn't patch.

## Real results (29 Nov 2026)

**mastra-ai/mastra** (300 runs, about a day of CI, 1,604 job-minutes)

> **Setup pnpm and Node.js** (same action, same inputs) takes 9s in Prebuild / … / Worker takeover
> but 46s in Workspace Cloud Tests / test-cloud (132 runs), 47s in Version Packages / version.
> About 83 extra min in this window.

Why: Mastra's shared setup action uses a pre-built pnpm store disk when the runner mounts one, and
its own comment says the disk is only mounted for jobs granted `id-token: write`. Every fast
workflow has that permission. `Workspace Cloud Tests` and `Version Packages` don't, so they fall
back to the slower path. Granting it is a security decision (it lets the job request an OIDC
token), so ci-doctor reports it and doesn't patch it.

The first version of ci-doctor flagged Mastra for "no dependency cache". That was wrong: the cache
is set on `pnpm/action-setup` inside a local composite action. That's why composites are expanded
now, and why an unreadable local action is never guessed about.

**honojs/hono** (200 runs, 7 days, 413 job-minutes)

1. `ci` has no `concurrency:` group: 4 runs kept going after a newer push, 21 job-minutes after they
   were out of date.
2. `ci` failed and then passed on the same commit 4 times.

(An earlier version also compared a Windows job with Linux jobs and called the gap a missing
cache. Steps are now only compared on the same runner type.)

**drizzle-team/drizzle-orm** (200 runs, 13 days, 2,344 job-minutes)

1. `Release Router` has no `concurrency:` group: 7 superseded runs, 7 job-minutes.
2. `Release Router` failed and then passed on the same commit 3 times.

## Tests

```
npm test
```

9 tests on fixtures: cache detection (including the composite + pnpm case above), the patcher and
when it refuses to patch, superseded-run minutes, flakiness, and uneven-step detection.

## Layout

- `src/github.ts`: the few read-only GitHub REST calls (runs, jobs with step timings, workflow files, local actions)
- `src/workflows.ts`: workflow YAML parsing, cache-gap detection, the patcher
- `src/analyze.ts`: timing statistics over runs and jobs
- `src/report.ts`: the Markdown report
- `src/cli.ts`: wiring
