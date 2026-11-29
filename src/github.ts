// Minimal GitHub REST client: only the read endpoints ci-doctor needs.

export interface Run {
	id: number;
	name: string;
	path: string;
	head_sha: string;
	head_branch: string | null;
	event: string;
	status: string;
	conclusion: string | null;
	run_attempt: number;
	created_at: string;
	run_started_at: string;
	updated_at: string;
}

export interface Step {
	name: string;
	number: number;
	conclusion: string | null;
	started_at: string | null;
	completed_at: string | null;
}

export interface Job {
	id: number;
	run_id: number;
	name: string;
	conclusion: string | null;
	created_at: string;
	started_at: string;
	completed_at: string | null;
	steps?: Step[];
	labels: string[];
}

export interface WorkflowFile {
	path: string;
	text: string;
}

export class GitHub {
	constructor(
		private token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
		private base = "https://api.github.com",
	) {}

	async get<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
		const url = new URL(this.base + path);
		for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
		const headers: Record<string, string> = {
			Accept: "application/vnd.github+json",
			"User-Agent": "ci-doctor",
			"X-GitHub-Api-Version": "2022-11-28",
		};
		if (this.token) headers.Authorization = `Bearer ${this.token}`;
		const res = await fetch(url, { headers });
		if (res.status === 403 || res.status === 429) {
			const reset = res.headers.get("x-ratelimit-reset");
			const when = reset ? new Date(Number(reset) * 1000).toISOString() : "later";
			throw new Error(
				`GitHub rate limit hit on ${path} (resets ${when}). Set GITHUB_TOKEN for 5,000 requests/hour.`,
			);
		}
		if (!res.ok) throw new Error(`GitHub ${res.status} on ${path}: ${await res.text()}`);
		return (await res.json()) as T;
	}

	/** Latest completed runs, newest first. */
	async runs(repo: string, limit: number, branch?: string): Promise<Run[]> {
		const out: Run[] = [];
		for (let page = 1; out.length < limit; page++) {
			const params: Record<string, string | number> = {
				status: "completed",
				per_page: Math.min(100, limit),
				page,
			};
			if (branch) params.branch = branch;
			const body = await this.get<{ workflow_runs: Run[] }>(
				`/repos/${repo}/actions/runs`,
				params,
			);
			out.push(...body.workflow_runs);
			if (body.workflow_runs.length < Number(params.per_page)) break;
		}
		return out.slice(0, limit);
	}

	async jobs(repo: string, runId: number): Promise<Job[]> {
		const body = await this.get<{ jobs: Job[] }>(
			`/repos/${repo}/actions/runs/${runId}/jobs`,
			{ per_page: 100 },
		);
		return body.jobs;
	}

	async workflowFiles(repo: string): Promise<WorkflowFile[]> {
		let entries: { name: string; path: string; type: string }[] = [];
		try {
			entries = await this.get(`/repos/${repo}/contents/.github/workflows`);
		} catch {
			return [];
		}
		const files = entries.filter((e) => e.type === "file" && /\.ya?ml$/.test(e.name));
		return Promise.all(
			files.map(async (f) => {
				const body = await this.get<{ content: string }>(`/repos/${repo}/contents/${f.path}`);
				return { path: f.path, text: Buffer.from(body.content, "base64").toString("utf8") };
			}),
		);
	}

	/** action.yml text of a local action, or undefined if it isn't there. */
	async actionFile(repo: string, dir: string): Promise<string | undefined> {
		for (const name of ["action.yml", "action.yaml"]) {
			try {
				const body = await this.get<{ content: string }>(`/repos/${repo}/contents/${dir}/${name}`);
				return Buffer.from(body.content, "base64").toString("utf8");
			} catch {}
		}
		return undefined;
	}

	async rootFiles(repo: string): Promise<string[]> {
		const entries = await this.get<{ name: string }[]>(`/repos/${repo}/contents/`);
		return entries.map((e) => e.name);
	}
}

/** Run `fn` over `items` with at most `n` in flight. */
export async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	await Promise.all(
		Array.from({ length: Math.min(n, items.length) }, async () => {
			while (next < items.length) {
				const i = next++;
				out[i] = await fn(items[i] as T);
			}
		}),
	);
	return out;
}
