import * as core from '@actions/core';
import fs from 'node:fs';
import { type DependabotOptions, triggerDependabotUpdate, validateDependabotOptions } from './dependabot.js';
import { submitDependencies } from './dependency-submission.js';
import { verifyNativeProposal } from './native-proposal.js';
import { publishNative } from './native-pull-request.js';
import { validateCredentials } from './github.js';
import type { UpdateCheck } from './report-git.js';

type CheckFlags = Pick<UpdateCheck, 'updatesAvailable' | 'checkComplete'>;

export function context() {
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

function trustedContext() {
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
    try {
        event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH!, 'utf8'));
    } catch {
        throw new Error('Expected the GitHub event from this run.');
    }
    const branch = event?.repository?.default_branch;
    if (typeof branch !== 'string' || ref !== `refs/heads/${branch}` || event.repository.full_name !== repository) {
        throw new Error('Publishing requires the default branch of this repository.');
    }
    return { repository, sha, ref, runId, attempt };
}

function trustedCheck(current: ReturnType<typeof trustedContext>): CheckFlags {
    let result;
    try {
        result = JSON.parse(core.getInput('check_result'));
    } catch {
        throw new Error('Expected check_result from this run.');
    }
    if (!Object.entries(current).every(([key, value]) => result?.[key] === value)) {
        throw new Error('check_result does not match this repository, commit, ref and workflow run attempt.');
    }
    const { updatesAvailable, checkComplete } = result;
    const noMatch = checkComplete ? 'false' : 'unknown';
    if (typeof checkComplete !== 'boolean' || (updatesAvailable !== 'true' && updatesAvailable !== noMatch)) {
        throw new Error('Invalid release check flags in check_result.');
    }
    return { updatesAvailable, checkComplete };
}

function publishSummary(text: string): void {
    core.info(text);
    core.setOutput('summary', text);
    core.setOutput('dependenciesChanged', 'false');
}

export function dependencySubmissionRequested(): boolean {
    const input = core.getInput('dependency_submission').toLowerCase();
    if (input && input !== 'true' && input !== 'false') {
        throw new Error('dependency_submission must be true or false.');
    }
    return input === 'true';
}

function dependabotOptions(repository: string, token: string): DependabotOptions {
    const wait = core.getInput('dependabot_wait_seconds') || '0';
    if (!/^\d{1,3}$/.test(wait) || Number(wait) > 600) {
        throw new Error('dependabot_wait_seconds must be an integer from 0 to 600.');
    }
    return {
        repository,
        token,
        directory: core.getInput('dependabot_directory') || '/',
        targetBranch: core.getInput('dependabot_target_branch') || undefined,
        waitSeconds: Number(wait)
    };
}

export async function publish(): Promise<void> {
    const provider = core.getInput('update_provider');
    const submit = dependencySubmissionRequested();
    const native = provider === 'native';
    if (provider && !native && provider !== 'dependabot')
        throw new Error('Publishing supports update_provider set to dependabot or native.');
    const path = core.getInput('native_proposal_path');
    const digest = core.getInput('native_proposal_sha256');
    if (native && (!path || !digest))
        throw new Error('Native publishing requires native_proposal_path and native_proposal_sha256.');
    if (!native && (path || digest)) throw new Error('Only native publishing accepts a native proposal.');
    if (!native && (core.getInput('update_strategy') || 'lockfile') !== 'lockfile') {
        throw new Error('Only native publishing accepts an update_strategy for requirements.');
    }

    if (!provider && !submit) throw new Error('Publishing requires update_provider or dependency_submission.');
    const current = trustedContext();
    const { repository } = current;
    const check = !native || submit ? trustedCheck(current) : undefined;
    if (check) {
        setCheckOutputs(check);
        if (!check.checkComplete) core.warning('The release check was incomplete. Some packages could not be checked.');
    }
    const token = core.getInput('github_token');
    const update =
        provider === 'dependabot' && check?.updatesAvailable === 'true'
            ? dependabotOptions(repository, token)
            : undefined;
    if (submit || update || native) {
        if (!token) throw new Error('Publishing requires github_token with Contents write permission.');
        core.setSecret(token);
    }
    const options = { ...current, token };
    if (native) validateCredentials(options);
    const proposal = native ? await verifyNativeProposal(options) : undefined;

    const summary: string[] = [];
    if (submit) {
        // Check both configurations before the first write.
        if (update) validateDependabotOptions(update);
        const id = await submitDependencies({
            ...options,
            project: core.getInput('project_file'),
            workspace: core.getInput('workspace_file')
        });
        core.setOutput('dependency_snapshot_id', String(id));
        summary.push(`Submitted dependency snapshot ${id}.`);
    }
    if (proposal) {
        const number = await publishNative(options, proposal);
        if (number) {
            const url = `https://github.com/${repository}/pull/${number}`;
            core.setOutput('native_pull_request', String(number));
            core.setOutput('native_pull_request_url', url);
            summary.push(`Swift package update [#${number}](${url}).`);
        } else {
            summary.push('No changes to publish.');
        }
    }
    if (!update) {
        if (provider === 'dependabot') {
            const reason = check?.checkComplete ? 'No newer stable tags found.' : 'Release availability is unknown.';
            summary.push(`${reason} Skipped Dependabot.`);
        }
        publishSummary(summary.join(' '));
        return;
    }
    const job = await triggerDependabotUpdate(update);
    core.setOutput('dependabot_outcome', job.outcome);
    core.setOutput('dependabot_job_id', String(job.jobId));
    core.setOutput('dependabot_job_url', job.url);
    core.setOutput('dependabot_status', job.status);
    core.setOutput('dependabot_pull_requests', JSON.stringify(job.pullRequests));
    core.setOutput('dependabot_errors', JSON.stringify(job.errors));
    const links = job.pullRequests.map((number) => `[#${number}](https://github.com/${repository}/pull/${number})`);
    summary.push(`[Dependabot job ${job.jobId}](${job.url}) is ${job.status}.`, ...links, ...job.errors);
    if (job.pollingError) summary.push(job.pollingError);
    publishSummary(summary.join(' '));
    if (job.pollingError) throw new Error(job.pollingError);
    if (job.errors.length || ['failed', 'cancelled', 'completed_with_errors'].includes(job.status)) {
        throw new Error('Dependabot reported a problem. See the job for details.');
    }
}
