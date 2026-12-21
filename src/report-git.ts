import { spawn } from 'node:child_process';
import type { PackageInfo } from './packages.js';
import { parseRepositoryUrl } from './repository-url.js';
import { policySkipReason, type UpdatePolicy } from './update-policy.js';

const CONCURRENCY = 8;
const QUERY_TIMEOUT_MS = 15_000;
const LOOKUP_DEADLINE_MS = 30_000;
const MAX_QUERIES = 128;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_REFS = 10_000;
const MAX_LINE_BYTES = 1024;

const LOOKUP_FAILED = 'Git lookup failed';
const OUTPUT_LIMIT = 'Git output limit exceeded';

export function stableVersion(tag: string): number[] | undefined {
    const match = /^v?(\d{1,15})\.(\d{1,15})\.(\d{1,15})$/.exec(tag.trim());
    return match?.slice(1).map(Number);
}

export function isNewer(candidate: number[], current: number[]): boolean {
    for (let index = 0; index < candidate.length; index++) {
        if (candidate[index] !== current[index]) {
            return current[index] === undefined || candidate[index] > current[index];
        }
    }
    return false;
}

function newestTag(current: number[], candidate: number[]): number[] {
    return isNewer(candidate, current) ? candidate : current;
}

/** Returns the highest stable tag without its optional leading v. */
export function selectLatestStableVersion(tags: string[]): string {
    let best: number[] = [];
    for (const tag of tags) {
        const version = stableVersion(tag);
        if (version) best = newestTag(best, version);
    }
    return best.join('.');
}

type Source = Pick<PackageInfo, 'url' | 'kind'>;
export interface TagFilter {
    accept: (tag: number[]) => boolean;
}
type TagLookup = { version: number[]; candidate?: string } | { reason: string };

function lookupVersion(repository: string, timeoutMs: number, filter?: TagFilter): Promise<TagLookup> {
    return new Promise((resolve) => {
        const child = spawn('git', ['ls-remote', '--tags', '--refs', '--', repository], {
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                // Do not hand action inputs, the publication token or runner command files to Git.
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
                SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
                GIT_TERMINAL_PROMPT: '0',
                GIT_ALLOW_PROTOCOL: 'http:https:ssh:git'
            }
        });
        let failure: string | undefined;
        let closed = false;
        let receivedBytes = 0;
        let refCount = 0;
        let pending = '';
        let best: number[] = [];
        let eligible: number[] = [];

        function stop(reason: string): void {
            if (failure) return;
            failure = reason;
            if (closed) return;
            if (child.pid !== undefined) {
                try {
                    // The detached Git process leads a process group that includes its transport helpers.
                    process.kill(-child.pid, 'SIGKILL');
                } catch {
                    child.kill('SIGKILL');
                }
            }
            // The direct child still has to exit; other processes must not be able to keep its pipes open.
            child.stdout.destroy();
            child.stderr.destroy();
        }

        function allowChunk(chunk: Buffer): boolean {
            receivedBytes += chunk.length;
            if (receivedBytes > MAX_OUTPUT_BYTES) stop(OUTPUT_LIMIT);
            return !failure;
        }

        function processLine(line: string): void {
            if (++refCount > MAX_REFS || line.length > MAX_LINE_BYTES) {
                stop(OUTPUT_LIMIT);
                return;
            }
            const ref = /^[a-f0-9]+\trefs\/tags\/(.+)$/i.exec(line);
            const version = ref && stableVersion(ref[1]);
            if (!version) return;
            // Keep the release check independent of the requirement preview in the same Git pass.
            best = newestTag(best, version);
            if (filter?.accept(version)) eligible = newestTag(eligible, version);
        }

        const timer = setTimeout(() => stop('Git lookup timed out'), timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
            if (!allowChunk(chunk)) return;
            const text = pending + chunk.toString('latin1');
            let start = 0;
            let newline = text.indexOf('\n');
            while (newline !== -1 && !failure) {
                processLine(text.slice(start, newline));
                start = newline + 1;
                newline = text.indexOf('\n', start);
            }
            pending = text.slice(start);
            if (pending.length > MAX_LINE_BYTES) stop(OUTPUT_LIMIT);
        });
        child.stderr.on('data', allowChunk);
        child.once('error', () => stop(LOOKUP_FAILED));
        child.once('close', (code) => {
            closed = true;
            clearTimeout(timer);
            if (!failure && code === 0 && pending) processLine(pending);
            if (failure || code !== 0) resolve({ reason: failure ?? LOOKUP_FAILED });
            else if (!best.length) resolve({ reason: 'No stable version tags' });
            else resolve({ version: best, candidate: eligible.join('.') || undefined });
        });
    });
}

/** One shared budget. Wait for the process pipes to close before reusing a slot. */
async function queryTags(
    packages: ReadonlyMap<string, Source>,
    filters?: ReadonlyMap<string, TagFilter>,
    policy?: UpdatePolicy
): Promise<Map<string, TagLookup>> {
    const results = new Map<string, TagLookup>();
    const candidates: [string, string][] = [];
    for (const [identity, pin] of packages) {
        const { url, kind } = pin;
        const reason = policySkipReason(policy, identity, pin);
        if (reason) {
            results.set(identity, { reason });
        } else if ((kind && kind !== 'remoteSourceControl') || !parseRepositoryUrl(url)) {
            results.set(identity, { reason: 'Unsupported source' });
        } else if (candidates.length === MAX_QUERIES) {
            results.set(identity, { reason: 'Repository lookup limit exceeded' });
        } else {
            candidates.push([identity, url]);
        }
    }

    const deadline = performance.now() + LOOKUP_DEADLINE_MS;
    let next = 0;
    async function worker(): Promise<void> {
        while (next < candidates.length) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) return;
            const [identity, url] = candidates[next++];
            try {
                results.set(
                    identity,
                    await lookupVersion(url, Math.min(QUERY_TIMEOUT_MS, remaining), filters?.get(identity))
                );
            } catch {
                results.set(identity, { reason: LOOKUP_FAILED });
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
    return results;
}

/** Latest tags are supplementary report data. */
export async function getLatestVersions(
    packages: ReadonlyMap<string, Source>,
    policy?: UpdatePolicy
): Promise<Map<string, string>> {
    const latest = new Map<string, string>();
    for (const [identity, result] of await queryTags(packages, undefined, policy)) {
        if ('version' in result) latest.set(identity, result.version.join('.'));
    }
    return latest;
}

export type PackageCheck =
    | { status: 'newer' | 'current'; current: string; latest: string; candidate?: string }
    | { status: 'skipped'; reason: string };

export interface UpdateCheck {
    latest: Map<string, string>;
    newerCount: number;
    updatesAvailable: 'true' | 'false' | 'unknown';
    checkComplete: boolean;
    packages: ReadonlyMap<string, PackageCheck>;
}

/** A newer tag is a candidate, not a guarantee that the project can resolve it. */
export async function checkPackageUpdates(
    packages: ReadonlyMap<string, PackageInfo>,
    filters?: ReadonlyMap<string, TagFilter>,
    policy?: UpdatePolicy
): Promise<UpdateCheck> {
    const eligible = new Map<string, Source & { current: number[] }>();
    for (const [identity, pin] of packages) {
        // A displayed version can be a branch name or a revision, even if it looks numeric.
        const current = stableVersion(pin.state?.version ?? '');
        if (current) eligible.set(identity, { url: pin.url, kind: pin.kind, current });
    }

    const results = await queryTags(eligible, filters, policy);
    const latest = new Map<string, string>();
    const checks = new Map<string, PackageCheck>();
    let newerCount = 0;
    for (const identity of packages.keys()) {
        const current = eligible.get(identity)?.current;
        const result = results.get(identity);
        if (!current) {
            checks.set(identity, { status: 'skipped', reason: 'No stable pinned version' });
        } else if (!result || 'reason' in result) {
            checks.set(identity, { status: 'skipped', reason: result?.reason ?? 'Lookup deadline exceeded' });
        } else {
            const version = result.version.join('.');
            const newer = isNewer(result.version, current);
            if (newer) newerCount++;
            latest.set(identity, version);
            checks.set(identity, {
                status: newer ? 'newer' : 'current',
                current: current.join('.'),
                latest: version,
                candidate: result.candidate
            });
        }
    }

    const checkComplete = latest.size === packages.size;
    return {
        latest,
        newerCount,
        updatesAvailable: newerCount ? 'true' : checkComplete ? 'false' : 'unknown',
        checkComplete,
        packages: checks
    };
}
