// Static checks on workflow YAML, plus the patch that adds a missing dependency cache.
import { isMap, parseDocument } from "yaml";
import type { WorkflowFile } from "./github.js";

export type PackageManager = "npm" | "yarn" | "pnpm";

export interface StepInfo {
	index: number;
	uses?: string;
	run?: string;
	with: Record<string, unknown>;
	/** The name GitHub shows for this step in a job's log ("Run npm ci" when unnamed). */
	runtimeName: string;
}

export interface JobInfo {
	file: string;
	workflowName: string;
	key: string;
	displayName: string;
	steps: StepInfo[];
	hasTimeout: boolean;
	workingDirectory?: string;
	reusable: boolean;
}

export interface WorkflowInfo {
	file: string;
	name: string;
	triggers: string[];
	hasConcurrency: boolean;
	jobs: JobInfo[];
}

const NODE_INSTALL = /(^|\s|&&|;)(npm (ci|install|i)\b|yarn( install)?(\s|$)|pnpm (i|install)\b|bun install\b)/m;
const PY_INSTALL = /(^|\s|&&|;)(pip3? install\b|python3? -m pip install\b|poetry install\b|uv (sync|pip install)\b)/m;

function runtimeName(step: Record<string, unknown>): string {
	if (typeof step.name === "string") return step.name;
	if (typeof step.uses === "string") return `Run ${step.uses}`;
	if (typeof step.run === "string") return `Run ${step.run.trim().split("\n")[0]}`;
	return "";
}

function triggersOf(on: unknown): string[] {
	if (typeof on === "string") return [on];
	if (Array.isArray(on)) return on.map(String);
	if (on && typeof on === "object") return Object.keys(on);
	return [];
}

export function parseWorkflow(file: WorkflowFile): WorkflowInfo | undefined {
	const doc = parseDocument(file.text);
	const wf = doc.toJS() as Record<string, unknown> | null;
	if (!wf || typeof wf !== "object") return undefined;
	const name = typeof wf.name === "string" ? wf.name : file.path.split("/").pop()!;
	const jobsObj = (wf.jobs ?? {}) as Record<string, Record<string, unknown>>;
	const jobs: JobInfo[] = Object.entries(jobsObj).map(([key, job]) => {
		const rawSteps = Array.isArray(job.steps) ? (job.steps as Record<string, unknown>[]) : [];
		const defaults = job.defaults as { run?: { "working-directory"?: string } } | undefined;
		return {
			file: file.path,
			workflowName: name,
			key,
			displayName: typeof job.name === "string" ? job.name : key,
			reusable: typeof job.uses === "string",
			hasTimeout: job["timeout-minutes"] !== undefined,
			workingDirectory: defaults?.run?.["working-directory"],
			steps: rawSteps.map((s, index) => ({
				index,
				uses: typeof s.uses === "string" ? s.uses : undefined,
				run: typeof s.run === "string" ? s.run : undefined,
				with: (s.with ?? {}) as Record<string, unknown>,
				runtimeName: runtimeName(s),
			})),
		};
	});
	return {
		file: file.path,
		name,
		triggers: triggersOf(wf.on ?? (wf as Record<string, unknown>)["true"]),
		hasConcurrency:
			wf.concurrency !== undefined || Object.values(jobsObj).some((j) => j.concurrency !== undefined),
		jobs,
	};
}

/** A `cache:` input that is set. An expression (`${{ ... }}`) counts as on: we can't evaluate it, so we don't flag it. */
const cacheOn = (v: unknown): boolean =>
	v !== undefined && v !== null && v !== "" && v !== false && String(v).toLowerCase() !== "false";

/** A literal `false` input (YAML boolean or the string "false"); expressions are not counted. */
const isFalse = (v: unknown): boolean => v === false || (typeof v === "string" && v.trim().toLowerCase() === "false");

const usesAction = (s: StepInfo, action: string) => s.uses?.split("@")[0]?.toLowerCase() === action;

export interface CacheGap {
	job: JobInfo;
	ecosystem: "node" | "python";
	installSteps: StepInfo[];
	setupStep?: StepInfo;
}

/** Local composite actions (`uses: ./.github/actions/x`) referenced by any job, as repo paths. */
export function compositeRefs(wfs: WorkflowInfo[]): string[] {
	const refs = new Set<string>();
	for (const w of wfs)
		for (const j of w.jobs)
			for (const s of j.steps)
				if (s.uses?.startsWith("./")) refs.add(s.uses.slice(2).replace(/\/+$/, ""));
	return [...refs];
}

/** Steps of a composite action.yml, in the same shape as workflow steps. */
export function parseCompositeSteps(text: string): StepInfo[] {
	const action = parseDocument(text).toJS() as { runs?: { using?: string; steps?: Record<string, unknown>[] } } | null;
	if (action?.runs?.using !== "composite" || !Array.isArray(action.runs.steps)) return [];
	return action.runs.steps.map((s, index) => ({
		index,
		uses: typeof s.uses === "string" ? s.uses : undefined,
		run: typeof s.run === "string" ? s.run : undefined,
		with: (s.with ?? {}) as Record<string, unknown>,
		runtimeName: runtimeName(s),
	}));
}

export type Composites = Map<string, StepInfo[]>;

/** A job's steps with local composite actions expanded (one level deep), each tagged with its top-level step. */
function expand(job: JobInfo, composites: Composites): { step: StepInfo; top: StepInfo }[] {
	return job.steps.flatMap((top) => {
		const inner = top.uses?.startsWith("./") ? composites.get(top.uses.slice(2).replace(/\/+$/, "")) : undefined;
		return inner ? [{ step: top, top }, ...inner.map((step) => ({ step, top }))] : [{ step: top, top }];
	});
}

/** Jobs that install dependencies on every run with nothing caching them. */
export function findCacheGaps(wf: WorkflowInfo, composites: Composites = new Map()): CacheGap[] {
	const gaps: CacheGap[] = [];
	for (const job of wf.jobs) {
		if (job.reusable) continue;
		const all = expand(job, composites);
		const steps = all.map((a) => a.step);
		// A local action we could not read might cache; don't guess.
		if (job.steps.some((s) => s.uses?.startsWith("./") && !composites.has(s.uses.slice(2).replace(/\/+$/, "")))) continue;
		if (steps.some((s) => usesAction(s, "actions/cache") || usesAction(s, "actions/cache/restore"))) continue;
		const topOf = (pred: (s: StepInfo) => boolean) => [...new Set(all.filter((a) => pred(a.step)).map((a) => a.top))];

		const nodeInstalls = topOf((s) => !!s.run && NODE_INSTALL.test(s.run));
		if (nodeInstalls.length) {
			const setup = steps.find((s) => usesAction(s, "actions/setup-node"));
			const pnpmSetup = steps.find((s) => usesAction(s, "pnpm/action-setup"));
			const cached = cacheOn(setup?.with.cache) || cacheOn(pnpmSetup?.with.cache);
			// `package-manager-cache: false` is a deliberate opt-out (common in publish jobs): leave it alone.
			const optedOut = setup !== undefined && isFalse(setup.with["package-manager-cache"]);
			const bun = steps.some((s) => usesAction(s, "oven-sh/setup-bun"));
			if (!cached && !bun && !optedOut)
				gaps.push({ job, ecosystem: "node", installSteps: nodeInstalls, setupStep: job.steps.find((s) => s === setup) });
		}

		const pyInstalls = topOf((s) => !!s.run && PY_INSTALL.test(s.run));
		if (pyInstalls.length) {
			const setup = steps.find((s) => usesAction(s, "actions/setup-python"));
			const uv = steps.find((s) => usesAction(s, "astral-sh/setup-uv"));
			const cached = cacheOn(setup?.with.cache) || (uv !== undefined && uv.with["enable-cache"] !== false);
			if (!cached)
				gaps.push({ job, ecosystem: "python", installSteps: pyInstalls, setupStep: job.steps.find((s) => s === setup) });
		}
	}
	return gaps;
}

export function packageManagerFrom(rootFiles: string[]): PackageManager | undefined {
	if (rootFiles.includes("pnpm-lock.yaml")) return "pnpm";
	if (rootFiles.includes("yarn.lock")) return "yarn";
	if (rootFiles.includes("package-lock.json")) return "npm";
	return undefined;
}

export interface Patch {
	file: string;
	before: string;
	after: string;
	notes: string[];
}

/**
 * Adds `cache:` to actions/setup-node or actions/setup-python where it is safe to do so:
 * the lockfile sits at the repo root, the job does not change working directory, and for
 * pnpm the pnpm binary is installed before setup-node (setup-node needs it to find the store).
 */
export function patchCacheGaps(
	file: WorkflowFile,
	gaps: CacheGap[],
	rootFiles: string[],
): Patch | undefined {
	const mine = gaps.filter((g) => g.job.file === file.path);
	if (!mine.length) return undefined;
	const doc = parseDocument(file.text);
	const notes: string[] = [];
	let changed = false;
	const pm = packageManagerFrom(rootFiles);
	const hasPyDeps = rootFiles.some((f) => /^requirements.*\.txt$|^pyproject\.toml$|^setup\.py$/.test(f));

	for (const gap of mine) {
		const where = `${gap.job.workflowName} / ${gap.job.displayName}`;
		if (!gap.setupStep) {
			notes.push(`${where}: setup-${gap.ecosystem} is missing or inside a local action; add a cache there or use actions/cache.`);
			continue;
		}
		if (gap.job.workingDirectory) {
			notes.push(`${where}: runs in ${gap.job.workingDirectory}; set cache-dependency-path by hand.`);
			continue;
		}
		let value: string | undefined;
		if (gap.ecosystem === "node") {
			if (!pm) {
				notes.push(`${where}: no lockfile at the repo root; setup-node needs one to cache.`);
				continue;
			}
			if (pm === "pnpm") {
				const pnpmFirst = gap.job.steps.findIndex((s) => usesAction(s, "pnpm/action-setup"));
				if (pnpmFirst < 0 || pnpmFirst > gap.setupStep.index) {
					notes.push(`${where}: setup-node can only cache pnpm when pnpm/action-setup runs before it.`);
					continue;
				}
			}
			value = pm;
		} else {
			if (!hasPyDeps) {
				notes.push(`${where}: no requirements.txt/pyproject.toml at the root for setup-python to hash.`);
				continue;
			}
			value = "pip";
		}
		const stepPath = ["jobs", gap.job.key, "steps", gap.setupStep.index];
		const step = doc.getIn(stepPath, true);
		if (!isMap(step)) continue;
		if (!isMap(doc.getIn([...stepPath, "with"], true))) doc.setIn([...stepPath, "with"], doc.createNode({}));
		doc.setIn([...stepPath, "with", "cache"], value);
		changed = true;
	}
	if (!changed) return notes.length ? { file: file.path, before: file.text, after: file.text, notes } : undefined;
	const after = doc.toString({ lineWidth: 0 });
	return { file: file.path, before: file.text, after, notes };
}


/** Finds the workflow-file job behind a job name from the logs (matrix legs and reusable-workflow callees included). */
export function jobIndex(wfs: WorkflowInfo[]): (workflow: string, jobName: string) => JobInfo | undefined {
	const matches = (j: JobInfo, name: string) => name === j.displayName || name.startsWith(`${j.displayName} (`);
	const reusable = wfs.filter((w) => w.triggers.includes("workflow_call"));
	return (workflow, jobName) => {
		const direct = wfs.find((w) => w.name === workflow)?.jobs.find((j) => matches(j, jobName));
		if (direct) return direct;
		const last = jobName.split(" / ").pop() ?? jobName;
		const hits = reusable.flatMap((w) => w.jobs.filter((j) => matches(j, last)));
		return hits.length === 1 ? hits[0] : undefined;
	};
}

/** "action|inputs" for a `uses:` step in a given job, so the same shared step can be compared across jobs. */
export function stepKeyIndex(wfs: WorkflowInfo[]): (workflow: string, jobName: string, stepName: string) => string | undefined {
	const find = jobIndex(wfs);
	return (workflow, jobName, stepName) => {
		const st = find(workflow, jobName)?.steps.find((s) => s.runtimeName === stepName);
		return st?.uses ? `${st.uses}|${JSON.stringify(st.with)}` : undefined;
	};
}
