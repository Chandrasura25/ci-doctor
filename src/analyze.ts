// Timing analysis over runs + jobs pulled from the GitHub API.
import type { Job, Run } from "./github.js";
import type { CacheGap, WorkflowInfo } from "./workflows.js";

export const secs = (a?: string | null, b?: string | null): number | undefined => {
	if (!a || !b) return undefined;
	const d = (Date.parse(b) - Date.parse(a)) / 1000;
	return Number.isFinite(d) && d >= 0 ? d : undefined;
};

export function quantile(values: number[], q: number): number {
	if (!values.length) return 0;
	const s = [...values].sort((a, b) => a - b);
	const pos = (s.length - 1) * q;
	const lo = Math.floor(pos);
	const hi = Math.ceil(pos);
	return (s[lo] as number) + ((s[hi] as number) - (s[lo] as number)) * (pos - lo);
}

export interface RunWithJobs {
	run: Run;
	jobs: Job[];
}

export interface WorkflowStats {
	name: string;
	runs: number;
	wallP50: number;
	wallP90: number;
	jobMinutes: number;
	failureRate: number;
	reruns: number;
}

export interface StepStat {
	name: string;
	p50: number;
}

export interface JobStats {
	workflow: string;
	name: string;
	runs: number;
	p50: number;
	p90: number;
	queueP50: number;
	/** Runner labels (e.g. "ubuntu-latest"), so timings are only compared on the same kind of machine. */
	runner: string;
	steps: StepStat[];
}

export function workflowStats(data: RunWithJobs[]): WorkflowStats[] {
	const by = new Map<string, RunWithJobs[]>();
	for (const d of data) by.set(d.run.name, [...(by.get(d.run.name) ?? []), d]);
	return [...by.entries()]
		.map(([name, list]) => {
			const walls = list.map((d) => secs(d.run.run_started_at, d.run.updated_at)).filter((x): x is number => x !== undefined);
			const jobSecs = list.flatMap((d) => d.jobs.map((j) => secs(j.started_at, j.completed_at) ?? 0));
			const finished = list.filter((d) => d.run.conclusion === "success" || d.run.conclusion === "failure");
			return {
				name,
				runs: list.length,
				wallP50: quantile(walls, 0.5),
				wallP90: quantile(walls, 0.9),
				jobMinutes: jobSecs.reduce((a, b) => a + b, 0) / 60,
				failureRate: finished.length ? finished.filter((d) => d.run.conclusion === "failure").length / finished.length : 0,
				reruns: list.filter((d) => d.run.run_attempt > 1).length,
			};
		})
		.sort((a, b) => b.jobMinutes - a.jobMinutes);
}

export function jobStats(data: RunWithJobs[]): JobStats[] {
	const by = new Map<string, { workflow: string; name: string; jobs: Job[] }>();
	for (const d of data)
		for (const j of d.jobs) {
			if (j.conclusion === "skipped" || !j.completed_at) continue;
			const key = `${d.run.name}\u0000${j.name}`;
			const entry = by.get(key) ?? { workflow: d.run.name, name: j.name, jobs: [] };
			entry.jobs.push(j);
			by.set(key, entry);
		}
	return [...by.values()]
		.map(({ workflow, name, jobs }) => {
			const durations = jobs.map((j) => secs(j.started_at, j.completed_at) ?? 0);
			const queues = jobs.map((j) => secs(j.created_at, j.started_at)).filter((x): x is number => x !== undefined);
			const stepTimes = new Map<string, number[]>();
			for (const j of jobs)
				for (const s of j.steps ?? []) {
					const t = secs(s.started_at, s.completed_at);
					if (t === undefined || s.conclusion === "skipped") continue;
					stepTimes.set(s.name, [...(stepTimes.get(s.name) ?? []), t]);
				}
			const steps = [...stepTimes.entries()]
				.map(([n, ts]) => ({ name: n, p50: quantile(ts, 0.5) }))
				.sort((a, b) => b.p50 - a.p50);
			return {
				workflow,
				name,
				runs: jobs.length,
				p50: quantile(durations, 0.5),
				p90: quantile(durations, 0.9),
				queueP50: quantile(queues, 0.5),
				runner: [...new Set(jobs.flatMap((j) => j.labels ?? []))].sort().join(","),
				steps,
			};
		})
		.sort((a, b) => b.p50 * b.runs - a.p50 * a.runs);
}

export interface Superseded {
	workflow: string;
	runs: number;
	wastedMinutes: number;
}

/**
 * Runs on the same workflow + branch that a newer push overtook while they were still running.
 * Without `concurrency: cancel-in-progress` they finish anyway; their job minutes are the waste.
 */
export function supersededRuns(data: RunWithJobs[], workflows: WorkflowInfo[]): Superseded[] {
	const guarded = new Set(workflows.filter((w) => w.hasConcurrency).map((w) => w.name));
	const by = new Map<string, RunWithJobs[]>();
	for (const d of data) {
		if (d.run.event !== "pull_request" && d.run.event !== "push") continue;
		if (guarded.has(d.run.name) || !d.run.head_branch) continue;
		const key = `${d.run.name}\u0000${d.run.head_branch}`;
		by.set(key, [...(by.get(key) ?? []), d]);
	}
	const out = new Map<string, Superseded>();
	for (const list of by.values()) {
		list.sort((a, b) => Date.parse(a.run.created_at) - Date.parse(b.run.created_at));
		for (let i = 0; i < list.length - 1; i++) {
			const cur = list[i] as RunWithJobs;
			const next = list[i + 1] as RunWithJobs;
			if (cur.run.head_sha === next.run.head_sha) continue;
			if (Date.parse(next.run.created_at) >= Date.parse(cur.run.updated_at)) continue;
			// Only the part of each job that ran after the newer push made it pointless.
			const cutoff = next.run.created_at;
			const wasted = cur.jobs.reduce((sum, j) => {
				const start = Date.parse(j.started_at) > Date.parse(cutoff) ? j.started_at : cutoff;
				return sum + (secs(start, j.completed_at) ?? 0);
			}, 0);
			const s = out.get(cur.run.name) ?? { workflow: cur.run.name, runs: 0, wastedMinutes: 0 };
			s.runs += 1;
			s.wastedMinutes += wasted / 60;
			out.set(cur.run.name, s);
		}
	}
	return [...out.values()].sort((a, b) => b.wastedMinutes - a.wastedMinutes);
}

export interface Flaky {
	workflow: string;
	commits: number;
	examples: string[];
}

/** Same commit, same workflow: failed once and passed on another attempt or run. */
export function flakyWorkflows(data: RunWithJobs[]): Flaky[] {
	const by = new Map<string, RunWithJobs[]>();
	for (const d of data) {
		const key = `${d.run.name}\u0000${d.run.head_sha}`;
		by.set(key, [...(by.get(key) ?? []), d]);
	}
	const out = new Map<string, Flaky>();
	for (const list of by.values()) {
		const first = list[0] as RunWithJobs;
		const rerunPassed = list.some((d) => d.run.run_attempt > 1 && d.run.conclusion === "success");
		const mixed = list.some((d) => d.run.conclusion === "failure") && list.some((d) => d.run.conclusion === "success");
		if (!rerunPassed && !mixed) continue;
		const f = out.get(first.run.name) ?? { workflow: first.run.name, commits: 0, examples: [] };
		f.commits += 1;
		if (f.examples.length < 3) f.examples.push(first.run.head_sha.slice(0, 7));
		out.set(first.run.name, f);
	}
	return [...out.values()].sort((a, b) => b.commits - a.commits);
}

export interface CacheCost {
	gap: CacheGap;
	installP50: number;
	runs: number;
}

/** Ties each cache gap to how long its install steps actually take, from the job logs' step timings. */
export function costCacheGaps(gaps: CacheGap[], jobs: JobStats[]): CacheCost[] {
	return gaps
		.map((gap) => {
			const names = new Set(gap.installSteps.map((s) => s.runtimeName));
			const matching = jobs.filter(
				(j) =>
					j.workflow === gap.job.workflowName &&
					(j.name === gap.job.displayName || j.name.startsWith(`${gap.job.displayName} (`)),
			);
			const perJob = matching.map((j) => j.steps.filter((s) => names.has(s.name)).reduce((a, s) => a + s.p50, 0));
			return {
				gap,
				installP50: perJob.length ? quantile(perJob, 0.5) : 0,
				runs: matching.reduce((a, j) => a + j.runs, 0),
			};
		})
		.sort((a, b) => b.installP50 * b.runs - a.installP50 * a.runs);
}

export interface UnevenStep {
	step: string;
	fast: { job: string; p50: number; runs: number };
	slow: { job: string; p50: number; runs: number }[];
	/** Minutes the slow jobs spent beyond the fast job's time, in this window. */
	extraMinutes: number;
}

/**
 * The same shared step (same action, same inputs) that is several times slower in some jobs than in
 * others. That gap usually means a cache, disk, image or permission that some jobs get and others don't.
 * `stepKey` maps a step name from the logs to "action + inputs"; steps it can't map are ignored, so a
 * "Build" step that runs different commands in different jobs is never compared.
 */
export function unevenSteps(
	jobs: JobStats[],
	stepKey: (workflow: string, jobName: string, stepName: string) => string | undefined,
	minRatio = 3,
	minGapSec = 20,
): UnevenStep[] {
	// Matrix legs and shards ("test (pg)", "Unit (1/3)") are one job for this purpose.
	const groups = new Map<string, Map<string, { times: number[]; runs: number }>>();
	for (const j of jobs) {
		const job = `${j.workflow} / ${j.name.replace(/ \([^)]*\)$/, "")}`;
		for (const st of j.steps) {
			const key = stepKey(j.workflow, j.name, st.name);
			if (!key) continue;
			const group = `${st.name} ${key} ${j.runner}`;
			const byJob = groups.get(group) ?? new Map();
			const e = byJob.get(job) ?? { times: [], runs: 0 };
			e.times.push(st.p50);
			e.runs += j.runs;
			byJob.set(job, e);
			groups.set(group, byJob);
		}
	}
	const out: UnevenStep[] = [];
	for (const [group, byJob] of groups) {
		const step = group.split(" ")[0] as string;
		const list = [...byJob.entries()]
			.map(([job, e]) => ({ job, p50: quantile(e.times, 0.5), runs: e.runs }))
			.filter((x) => x.runs >= 2)
			.sort((a, b) => a.p50 - b.p50);
		if (list.length < 2) continue;
		const fast = list[0]!;
		const slow = list
			.filter((x) => x.p50 - fast.p50 >= minGapSec && x.p50 >= fast.p50 * minRatio)
			.sort((a, b) => (b.p50 - fast.p50) * b.runs - (a.p50 - fast.p50) * a.runs);
		if (!slow.length) continue;
		const extraMinutes = slow.reduce((m, x) => m + ((x.p50 - fast.p50) * x.runs) / 60, 0);
		out.push({ step, fast, slow, extraMinutes });
	}
	return out.sort((a, b) => b.extraMinutes - a.extraMinutes);
}
