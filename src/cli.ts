#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
	costCacheGaps,
	flakyWorkflows,
	jobStats,
	type RunWithJobs,
	secs,
	supersededRuns,
	unevenSteps,
	workflowStats,
} from "./analyze.js";
import { GitHub, mapLimit } from "./github.js";
import { renderReport } from "./report.js";
import {
	type Composites,
	compositeRefs,
	findCacheGaps,
	parseCompositeSteps,
	parseWorkflow,
	patchCacheGaps,
	stepKeyIndex,
	type WorkflowInfo,
} from "./workflows.js";

const HELP = `ci-doctor <owner/repo> [options]

Reads a repo's recent GitHub Actions runs and workflow files and reports where the time goes.
Read-only: it never pushes, comments or opens pull requests.

  --runs <n>      completed runs to analyse (default 300)
  --branch <b>    only runs on this branch
  --out <dir>     write report.md (+ patched workflow files) here (default ./ci-doctor-out/<repo>)
  --json          also write the raw numbers as data.json

Set GITHUB_TOKEN (any token with public read) to avoid the 60 requests/hour anonymous limit.`;

async function main() {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			runs: { type: "string", default: "300" },
			branch: { type: "string" },
			out: { type: "string" },
			json: { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	const repo = positionals[0];
	if (values.help || !repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) {
		console.log(HELP);
		process.exit(repo ? 1 : 0);
	}
	const gh = new GitHub();
	const limit = Number(values.runs);

	console.error(`fetching up to ${limit} runs of ${repo}...`);
	const [runs, files, rootFiles] = await Promise.all([
		gh.runs(repo, limit, values.branch),
		gh.workflowFiles(repo),
		gh.rootFiles(repo),
	]);
	if (!runs.length) throw new Error(`no completed workflow runs found for ${repo}`);
	console.error(`${runs.length} runs, ${files.length} workflow files; fetching jobs...`);
	const data: RunWithJobs[] = await mapLimit(runs, 8, async (run) => ({ run, jobs: await gh.jobs(repo, run.id) }));

	const workflows = files.map(parseWorkflow).filter((w): w is WorkflowInfo => w !== undefined);
	const composites: Composites = new Map();
	for (const ref of compositeRefs(workflows)) {
		const text = await gh.actionFile(repo, ref);
		if (text) composites.set(ref, parseCompositeSteps(text));
	}
	const jobs = jobStats(data);
	const gaps = workflows.flatMap((w) => findCacheGaps(w, composites));
	const caches = costCacheGaps(gaps, jobs);
	// Only gaps that cost real time (or that we have no timings for) are worth a patch or a note.
	const worthIt = caches.filter((c) => c.installP50 >= 15 || c.runs === 0).map((c) => c.gap);
	const noTimeout = workflows
		.flatMap((w) => w.jobs)
		.filter((j) => !j.hasTimeout && !j.reusable)
		.map((job) => {
			const seen = data.flatMap((d) =>
				d.run.name === job.workflowName
					? d.jobs.filter((x) => x.name === job.displayName || x.name.startsWith(`${job.displayName} (`))
					: [],
			);
			return { job, maxSeconds: Math.max(0, ...seen.map((x) => secs(x.started_at, x.completed_at) ?? 0)) };
		})
		.filter((t) => t.maxSeconds >= 120)
		.sort((a, b) => b.maxSeconds - a.maxSeconds);
	const patches = files
		.map((f) => patchCacheGaps(f, worthIt, rootFiles))
		.filter((p): p is NonNullable<typeof p> => p !== undefined);

	const dates = runs.map((r) => r.created_at).sort();
	const report = renderReport({
		repo,
		runs: runs.length,
		since: dates[0] as string,
		until: dates[dates.length - 1] as string,
		workflows: workflowStats(data),
		jobs,
		caches,
		superseded: supersededRuns(data, workflows),
		flaky: flakyWorkflows(data),
		uneven: unevenSteps(jobs, stepKeyIndex(workflows)),
		noTimeout,
		patches,
	});

	const out = values.out ?? join("ci-doctor-out", repo.replace("/", "__"));
	mkdirSync(out, { recursive: true });
	writeFileSync(join(out, "report.md"), report);
	for (const p of patches.filter((p) => p.after !== p.before)) {
		const target = join(out, "patched", p.file);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, p.after);
	}
	if (values.json) writeFileSync(join(out, "data.json"), JSON.stringify({ runs: data.length, jobs, gaps: gaps.length }, null, 2));
	console.log(report);
	console.error(`\nwrote ${join(out, "report.md")}`);
}

main().catch((e: Error) => {
	console.error(`ci-doctor: ${e.message}`);
	process.exit(1);
});
