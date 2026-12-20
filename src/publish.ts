import * as core from '@actions/core';
import fs from 'node:fs';
import { triggerDependabotUpdate } from './dependabot.js';
import type { UpdateCheck } from './report-git.js';

type CheckFlags = Pick<UpdateCheck, 'updatesAvailable' | 'checkComplete'>;

function context() {
    return {
        repository: process.env.GITHUB_REPOSITORY,
        sha: process.env.GITHUB_SHA,
        ref: process.env.GITHUB_REF,
        runId: process.env.GITHUB_RUN_ID,
        attempt: process.env.GITHUB_RUN_ATTEMPT
    };
}

export function checkResult({ updatesAvailable, checkComplete }: CheckFlags): string {
    return JSON.stringify({ ...context(), updatesAvailable, checkComplete });
}

export function setCheckOutputs({ updatesAvailable, checkComplete }: CheckFlags): void {
    core.setOutput('updatesAvailable', updatesAvailable);
    core.setOutput('checkComplete', String(checkComplete));
}

function trustedCheck(): CheckFlags & { repository: string } {
    const current = context();
    const { repository, ref, sha, runId, attempt } = current;
    if (
        process.env.GITHUB_SERVER_URL !== 'https://github.com' ||
        !['push', 'schedule', 'workflow_dispatch'].includes(process.env.GITHUB_EVENT_NAME ?? '') ||
        process.env.GITHUB_REF_PROTECTED !== 'true' ||
        !repository ||
        !sha ||
        !runId ||
        !attempt ||
        !ref?.startsWith('refs/heads/')
    ) {
        throw new Error(
            'Publishing requires a GitHub.com push, schedule or manual run on the protected default branch.'
        );
    }

    let event;
    let result;
    try {
        event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));
        result = JSON.parse(core.getInput('check_result'));
    } catch {
        throw new Error('Expected the GitHub event and check_result from this run.');
    }
    const branch = event?.repository?.default_branch;
    if (typeof branch !== 'string' || ref !== `refs/heads/${branch}` || event.repository.full_name !== repository) {
        throw new Error('Publishing requires the default branch of this repository.');
    }
    if (!Object.entries(current).every(([key, value]) => result?.[key] === value)) {
        throw new Error('check_result does not match this repository, commit, ref and workflow run attempt.');
    }
    const { updatesAvailable, checkComplete } = result;
    const noMatch = checkComplete ? 'false' : 'unknown';
    if (typeof checkComplete !== 'boolean' || (updatesAvailable !== 'true' && updatesAvailable !== noMatch)) {
        throw new Error('Invalid release check flags in check_result.');
    }
    return { repository, updatesAvailable, checkComplete };
}

function publishSummary(text: string): void {
    core.info(text);
    core.setOutput('summary', text);
    core.setOutput('dependenciesChanged', 'false');
}

export async function publish(): Promise<void> {
    if (core.getInput('update_provider') !== 'dependabot') {
        throw new Error('Publishing requires update_provider set to dependabot.');
    }
    const { repository, updatesAvailable, checkComplete } = trustedCheck();
    setCheckOutputs({ updatesAvailable, checkComplete });
    if (!checkComplete) core.warning('The release check was incomplete. Some packages could not be checked.');
    if (updatesAvailable !== 'true') {
        const reason = checkComplete ? 'No newer stable tags found.' : 'Release availability is unknown.';
        publishSummary(`${reason} Skipped Dependabot.`);
        return;
    }
    const token = core.getInput('github_token');
    if (!token) throw new Error('Publishing a Dependabot update requires github_token with Contents write permission.');
    core.setSecret(token);
    const wait = core.getInput('dependabot_wait_seconds') || '0';
    if (!/^\d{1,3}$/.test(wait) || Number(wait) > 600) {
        throw new Error('dependabot_wait_seconds must be an integer from 0 to 600.');
    }
    const job = await triggerDependabotUpdate({
        repository,
        token,
        directory: core.getInput('dependabot_directory') || '/',
        targetBranch: core.getInput('dependabot_target_branch') || undefined,
        waitSeconds: Number(wait)
    });
    core.setOutput('dependabot_outcome', job.outcome);
    core.setOutput('dependabot_job_id', String(job.jobId));
    core.setOutput('dependabot_job_url', job.url);
    core.setOutput('dependabot_status', job.status);
    core.setOutput('dependabot_pull_requests', JSON.stringify(job.pullRequests));
    core.setOutput('dependabot_errors', JSON.stringify(job.errors));
    const links = job.pullRequests.map((number) => `[#${number}](https://github.com/${repository}/pull/${number})`);
    const summary = [
        `[Dependabot job ${job.jobId}](${job.url}) is ${job.status}.`,
        ...links,
        ...job.errors,
        job.pollingError
    ].filter(Boolean);
    publishSummary(summary.join(' '));
    if (job.pollingError) throw new Error(job.pollingError);
    if (job.errors.length || ['failed', 'cancelled', 'completed_with_errors'].includes(job.status)) {
        throw new Error('Dependabot reported a problem. See the job for details.');
    }
}
