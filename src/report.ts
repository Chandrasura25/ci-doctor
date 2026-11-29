import type { CacheCost, Flaky, JobStats, Superseded, UnevenStep, WorkflowStats } from "./analyze.js";
import type { JobInfo, Patch } from "./workflows.js";

export const fmt = (s: number): string => {
	if (s < 60) return `${Math.round(s)}s`;
	const m = Math.floor(s / 60);
	const r = Math.round(s % 60);
	return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${String(r).padStart(2, "0")}s`;
};

export interface ReportInput {
	repo: string;
	runs: number;
	since: string;
	until: string;
	workflows: WorkflowStats[];
	jobs: JobStats[];
	caches: CacheCost[];
	superseded: Superseded[];
	flaky: Flaky[];
	uneven: UnevenStep[];
	noTimeout: { job: JobInfo; maxSeconds: number }[];
	patches: Patch[];
}

export function renderReport(r: ReportInput): string {
	const out: string[] = [];
	const totalMin = r.workflows.reduce((a, w) => a + w.jobMinutes, 0);
	out.push(`# ci-doctor: ${r.repo}`, "");
	out.push(
		`${r.runs} completed runs, ${r.since.slice(0, 10)} to ${r.until.slice(0, 10)}. ` +
			`${Math.round(totalMin).toLocaleString("en-US")} job-minutes in total.`,
		"",
	);

	const actions: string[] = [];
	for (const c of r.caches.filter((c) => c.installP50 >= 15))
		actions.push(
			`Cache ${c.gap.ecosystem} dependencies in **${c.gap.job.workflowName} / ${c.gap.job.displayName}**: install takes ${fmt(c.installP50)} (median) on every one of ${c.runs} job runs, about ${Math.round((c.installP50 * c.runs) / 60)} min in this window.`,
		);
	for (const s of r.superseded.filter((s) => s.wastedMinutes >= 5))
		actions.push(
			`Add \`concurrency: { group: \${{ github.workflow }}-\${{ github.ref }}, cancel-in-progress: true }\` to **${s.workflow}**: ${s.runs} runs kept going after a newer push, ${Math.round(s.wastedMinutes)} job-minutes after they were already out of date.`,
		);
	for (const u of r.uneven.filter((u) => u.extraMinutes >= 3).slice(0, 3))
		actions.push(
			`**${u.step}** (same action, same inputs) takes ${fmt(u.fast.p50)} in ${u.fast.job} but ${u.slow
				.slice(0, 4)
				.map((x) => `${fmt(x.p50)} in ${x.job} (${x.runs} runs)`)
				.join(", ")}. The slow jobs are probably missing a cache, disk or permission the fast one has. About ${Math.round(u.extraMinutes)} extra min in this window.`,
		);
	for (const f of r.flaky.filter((f) => f.commits >= 2))
		actions.push(
			`**${f.workflow}** failed and then passed on the same commit ${f.commits} times (e.g. ${f.examples.join(", ")}). Something in it is flaky.`,
		);
	out.push("## Fix first", "");
	out.push(...(actions.length ? actions.map((a, i) => `${i + 1}. ${a}`) : ["Nothing stands out. This CI is in good shape."]), "");

	out.push("## Workflows", "", "| Workflow | Runs | Wall p50 | Wall p90 | Job-min | Failure rate | Re-runs |", "|---|---:|---:|---:|---:|---:|---:|");
	for (const w of r.workflows.slice(0, 12))
		out.push(
			`| ${w.name} | ${w.runs} | ${fmt(w.wallP50)} | ${fmt(w.wallP90)} | ${Math.round(w.jobMinutes)} | ${Math.round(w.failureRate * 100)}% | ${w.reruns} |`,
		);
	out.push("");

	out.push("## Where the time goes (jobs by total minutes)", "", "| Job | Runs | p50 | p90 | Queue p50 | Slowest steps (p50) |", "|---|---:|---:|---:|---:|---|");
	for (const j of r.jobs.slice(0, 12))
		out.push(
			`| ${j.workflow} / ${j.name} | ${j.runs} | ${fmt(j.p50)} | ${fmt(j.p90)} | ${fmt(j.queueP50)} | ${j.steps
				.slice(0, 3)
				.map((s) => `${s.name.replace(/\|/g, "\\|").slice(0, 40)} ${fmt(s.p50)}`)
				.join("; ")} |`,
		);
	out.push("");

	if (r.noTimeout.length) {
		out.push("## Jobs without `timeout-minutes`", "", "A hung job runs for GitHub's default of 6 hours. Suggested limit = 3× the longest run seen.", "");
		for (const t of r.noTimeout.slice(0, 10))
			out.push(`- ${t.job.workflowName} / ${t.job.displayName}: longest ${fmt(t.maxSeconds)} → \`timeout-minutes: ${Math.max(10, Math.ceil((t.maxSeconds * 3) / 60))}\``);
		out.push("");
	}

	if (r.patches.length) {
		out.push("## Suggested patches", "");
		for (const p of r.patches) {
			if (p.after !== p.before) out.push(`- \`${p.file}\`: adds \`cache:\` to the setup step (written to the --out folder)`);
			for (const n of p.notes) out.push(`- ${n}`);
		}
		out.push("");
	}
	return out.join("\n");
}
