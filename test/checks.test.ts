import { describe, expect, test } from "vitest";
import { flakyWorkflows, type RunWithJobs, supersededRuns, unevenSteps, jobStats } from "../src/analyze.js";
import type { Job, Run } from "../src/github.js";
import {
	findCacheGaps,
	parseCompositeSteps,
	parseWorkflow,
	patchCacheGaps,
	stepKeyIndex,
	type WorkflowInfo,
} from "../src/workflows.js";

const wf = (path: string, text: string) => parseWorkflow({ path, text }) as WorkflowInfo;

const t = (min: number, sec = 0) => new Date(Date.UTC(2026, 10, 1, 12, min, sec)).toISOString();

function run(p: Partial<Run> & { id: number }): Run {
	return {
		name: "CI",
		path: ".github/workflows/ci.yml",
		head_sha: `sha${p.id}`,
		head_branch: "feature",
		event: "pull_request",
		status: "completed",
		conclusion: "success",
		run_attempt: 1,
		created_at: t(0),
		run_started_at: t(0),
		updated_at: t(10),
		...p,
	};
}

function job(runId: number, name: string, start: string, end: string, steps: [string, number][] = []): Job {
	let cursor = Date.parse(start);
	return {
		id: runId * 100 + name.length,
		run_id: runId,
		name,
		conclusion: "success",
		created_at: start,
		started_at: start,
		completed_at: end,
		labels: [],
		steps: steps.map(([n, secs], i) => {
			const s = new Date(cursor).toISOString();
			cursor += secs * 1000;
			return { name: n, number: i + 1, conclusion: "success", started_at: s, completed_at: new Date(cursor).toISOString() };
		}),
	};
}

describe("cache gaps", () => {
	test("flags npm ci with an uncached setup-node, and patches it", () => {
		const text = `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - run: npm test
`;
		const w = wf(".github/workflows/ci.yml", text);
		const gaps = findCacheGaps(w);
		expect(gaps).toHaveLength(1);
		expect(gaps[0]?.installSteps.map((s) => s.runtimeName)).toEqual(["Run npm ci"]);

		const patch = patchCacheGaps({ path: w.file, text }, gaps, ["package.json", "package-lock.json"]);
		expect(patch?.after).toContain("cache: npm");
		expect(findCacheGaps(wf(w.file, patch!.after))).toHaveLength(0);
	});

	test("a cache set by pnpm/action-setup inside a local composite action counts", () => {
		const text = `name: CI
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Setup
        uses: ./.github/actions/setup
`;
		const composite = parseCompositeSteps(`runs:
  using: composite
  steps:
    - uses: actions/setup-node@v4
      with: { node-version: 22 }
    - uses: pnpm/action-setup@v4
      with:
        cache: \${{ inputs.cache == 'true' }}
    - run: pnpm install --frozen-lockfile
      shell: bash
`);
		const gaps = findCacheGaps(wf("ci.yml", text), new Map([[".github/actions/setup", composite]]));
		expect(gaps).toHaveLength(0);
	});

	test("a local action we could not read is not guessed about", () => {
		const text = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/unknown
      - run: npm ci
`;
		expect(findCacheGaps(wf("ci.yml", text))).toHaveLength(0);
	});

	test("pnpm is only patched when pnpm/action-setup runs before setup-node", () => {
		const text = `on: push
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
      - uses: pnpm/action-setup@v4
      - run: pnpm install
`;
		const w = wf("ci.yml", text);
		const patch = patchCacheGaps({ path: "ci.yml", text }, findCacheGaps(w), ["pnpm-lock.yaml"]);
		expect(patch?.after).toBe(text);
		expect(patch?.notes[0]).toMatch(/pnpm\/action-setup runs before it/);
	});
});

describe("cache opt-out", () => {
	test("setup-node with package-manager-cache: false opted out on purpose and is not patched", () => {
		// Shape of a publish job (e.g. Mastra's npm-publish.yml) that turns caching off deliberately.
		const text = `name: Publish
on: workflow_dispatch
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 22
          package-manager-cache: false
      - run: pnpm install --frozen-lockfile
      - run: pnpm publish -r
`;
		const w = wf(".github/workflows/npm-publish.yml", text);
		const gaps = findCacheGaps(w);
		expect(gaps).toHaveLength(0);
		expect(patchCacheGaps({ path: w.file, text }, gaps, ["pnpm-lock.yaml"])).toBeUndefined();
	});
});

describe("run history", () => {
	test("a run overtaken by a newer push counts only the minutes after the push", () => {
		const r1 = run({ id: 1, created_at: t(0), updated_at: t(10) });
		const r2 = run({ id: 2, created_at: t(4), updated_at: t(14) });
		const data: RunWithJobs[] = [
			{ run: r1, jobs: [job(1, "test", t(0), t(10))] },
			{ run: r2, jobs: [job(2, "test", t(4), t(14))] },
		];
		const [s] = supersededRuns(data, []);
		expect(s?.runs).toBe(1);
		expect(s?.wastedMinutes).toBeCloseTo(6);
	});

	test("a workflow with concurrency set is not reported as wasting minutes", () => {
		const guarded = wf("ci.yml", "name: CI\non: pull_request\nconcurrency: x\njobs: {}\n");
		const data: RunWithJobs[] = [
			{ run: run({ id: 1, updated_at: t(10) }), jobs: [job(1, "test", t(0), t(10))] },
			{ run: run({ id: 2, created_at: t(4) }), jobs: [] },
		];
		expect(supersededRuns(data, [guarded])).toEqual([]);
	});

	test("failed then passed on the same commit is flaky; a real fix on a new commit is not", () => {
		const data: RunWithJobs[] = [
			{ run: run({ id: 1, head_sha: "aaa", conclusion: "failure" }), jobs: [] },
			{ run: run({ id: 2, head_sha: "aaa", conclusion: "success" }), jobs: [] },
			{ run: run({ id: 3, head_sha: "bbb", conclusion: "failure" }), jobs: [] },
			{ run: run({ id: 4, head_sha: "ccc", conclusion: "success" }), jobs: [] },
		];
		expect(flakyWorkflows(data)).toEqual([{ workflow: "CI", commits: 1, examples: ["aaa"] }]);
	});
});

describe("uneven shared steps", () => {
	const text = `name: CI
on: push
jobs:
  fast:
    runs-on: ubuntu-latest
    permissions: { id-token: write }
    steps:
      - name: Setup
        uses: ./.github/actions/setup
      - name: Build
        run: make fast
  slow:
    runs-on: ubuntu-latest
    steps:
      - name: Setup
        uses: ./.github/actions/setup
      - name: Build
        run: make everything
`;
	const w = wf("ci.yml", text);
	const data: RunWithJobs[] = [1, 2, 3].map((id) => ({
		run: run({ id }),
		jobs: [
			job(id, "fast", t(0), t(2), [["Setup", 8], ["Build", 5]]),
			job(id, "slow", t(0), t(5), [["Setup", 45], ["Build", 200]]),
		],
	}));

	test("flags the same action + inputs being much slower in one job", () => {
		const uneven = unevenSteps(jobStats(data), stepKeyIndex([w]));
		expect(uneven).toHaveLength(1);
		expect(uneven[0]?.step).toBe("Setup");
		expect(uneven[0]?.slow[0]?.job).toBe("CI / slow");
		expect(uneven[0]?.extraMinutes).toBeCloseTo((37 * 3) / 60);
	});

	test("never compares run: steps that share a name but run different commands", () => {
		const uneven = unevenSteps(jobStats(data), stepKeyIndex([w]));
		expect(uneven.map((u) => u.step)).not.toContain("Build");
	});
});
