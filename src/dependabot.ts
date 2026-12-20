const REQUEST_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 5_000;
const POST_OUTCOMES: Partial<Record<number, DependabotResult['outcome']>> = {
    200: 'finished',
    201: 'started',
    202: 'existing'
};
const INVALID_RESPONSE = 'GitHub returned an invalid Dependabot job. Check the update log before retrying.';
const JOB_STATUSES = ['queued', 'in_progress', 'completed', 'completed_with_errors', 'failed', 'cancelled'] as const;

// Job messages can include private dependency names and URLs. Only expose recognized error codes.
const ERROR_CODES = new Set([
    'dependency_file_not_found',
    'dependency_file_not_parseable',
    'dependency_file_not_resolvable',
    'git_dependencies_not_reachable',
    'private_source_authentication_failure',
    'private_source_not_reachable',
    'update_not_possible'
]);

export interface DependabotOptions {
    repository: string;
    token: string;
    directory: string;
    targetBranch?: string;
    waitSeconds?: number;
}

export interface DependabotResult {
    outcome: 'started' | 'existing' | 'finished';
    jobId: number;
    url: string;
    status: (typeof JOB_STATUSES)[number];
    pullRequests: number[];
    errors: string[];
    pollingError?: string;
}

function isId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseJob(
    data: unknown,
    options: DependabotOptions,
    expectedId?: number
): Omit<DependabotResult, 'outcome'> | undefined {
    if (typeof data !== 'object' || data === null) return;
    const job = data as Record<string, unknown>;
    if (!isId(job.job_id) || (expectedId !== undefined && job.job_id !== expectedId)) return;
    const url = `https://github.com/${options.repository}/network/updates/${job.job_id}`;
    const status = JOB_STATUSES.find((value) => value === job.status);
    if (
        !status ||
        job.package_ecosystem !== 'swift' ||
        job.multi_ecosystem_group !== null ||
        (options.targetBranch !== undefined && job.target_branch !== options.targetBranch) ||
        typeof job.html_url !== 'string' ||
        job.html_url.toLowerCase() !== url.toLowerCase() ||
        !Array.isArray(job.pull_requests) ||
        !job.pull_requests.every(isId) ||
        !Array.isArray(job.errors)
    ) {
        return;
    }

    const errors = job.errors.map((error) => (ERROR_CODES.has(error?.type) ? error.type : 'unknown_error'));
    return { jobId: job.job_id, url, status, pullRequests: job.pull_requests, errors };
}

function httpError(status: number): string {
    const message = `Dependabot request failed (HTTP ${status}).`;
    switch (status) {
        case 403:
            return `${message} Check that the token has Contents write permission.`;
        case 422:
            return `${message} Check the Swift directory and target branch in dependabot.yml. For a multi-ecosystem group, use the separate /dependabot/updates/multi-ecosystem-groups/{group_name} endpoint.`;
        case 429:
            return `${message} Wait for the rate limit to reset.`;
        default:
            return message;
    }
}

async function requestJob(
    options: DependabotOptions,
    timeoutMs: number,
    previous?: DependabotResult
): Promise<DependabotResult | string> {
    const { repository, token, directory, targetBranch } = options;
    const endpoint = `https://api.github.com/repos/${repository}/dependabot/updates`;
    const signal = AbortSignal.timeout(timeoutMs);
    try {
        const response = await fetch(previous ? `${endpoint}/${previous.jobId}` : endpoint, {
            method: previous ? 'GET' : 'POST',
            redirect: 'error',
            signal,
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                'User-Agent': 'xcode-packages-update',
                'X-GitHub-Api-Version': '2026-03-10'
            },
            body: previous
                ? undefined
                : JSON.stringify({ package_ecosystem: 'swift', directory, target_branch: targetBranch })
        });
        const outcome = previous?.outcome ?? POST_OUTCOMES[response.status];
        if (!outcome || (previous && response.status !== 200)) {
            await response.body?.cancel();
            return httpError(response.status);
        }
        const job = parseJob(await response.json(), options, previous?.jobId);
        return job ? { ...job, outcome } : INVALID_RESPONSE;
    } catch {
        const reason = signal.aborted ? 'timed out' : 'failed to return a readable response';
        return `Dependabot request ${reason}. Check the update log before retrying.`;
    }
}

/** Submit once. A failed poll never loses a known job or resubmits an ambiguous request. */
export async function triggerDependabotUpdate(options: DependabotOptions): Promise<DependabotResult> {
    const { repository, token, directory, targetBranch, waitSeconds = 0 } = options;
    if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repository)) throw new Error('Invalid GitHub repository.');
    if (!token || /\s/.test(token)) throw new Error('A GitHub token is required.');
    if (!directory.startsWith('/') || /[\p{Cc}\\]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(directory)) {
        throw new Error('Specify a Dependabot directory relative to the repository root, starting with /.');
    }
    if (targetBranch !== undefined && (!targetBranch || /[\p{Cc}\s]/u.test(targetBranch))) {
        throw new Error('Invalid Dependabot target branch.');
    }
    if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 600) {
        throw new Error('Dependabot wait time must be an integer between 0 and 600 seconds.');
    }

    let job = await requestJob(options, REQUEST_TIMEOUT_MS);
    if (typeof job === 'string') throw new Error(job);
    if (!waitSeconds) return job;

    const budget = waitSeconds * 1000;
    const deadline = performance.now() + budget;
    const interval = Math.min(POLL_INTERVAL_MS, budget / 2);
    const pollingError = 'Timed out waiting for the Dependabot job.';
    while (job.status === 'queued' || job.status === 'in_progress') {
        if (deadline - performance.now() <= interval) return { ...job, pollingError };
        await new Promise((resolve) => setTimeout(resolve, interval));
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return { ...job, pollingError };
        const next = await requestJob(options, Math.min(REQUEST_TIMEOUT_MS, remaining), job);
        if (typeof next === 'string') return { ...job, pollingError: next };
        job = next;
    }
    return job;
}
