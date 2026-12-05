import { spawn } from 'node:child_process';

const CONCURRENCY = 8;
const QUERY_TIMEOUT_MS = 15_000;
const LOOKUP_DEADLINE_MS = 30_000;
const MAX_QUERIES = 128;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_REFS = 10_000;
const MAX_LINE_BYTES = 1024;

function stableVersion(tag: string): number[] | undefined {
    const match = /^v?(\d{1,15})\.(\d{1,15})\.(\d{1,15})$/.exec(tag.trim());
    return match?.slice(1).map(Number);
}

function newerVersion(candidate: number[] | undefined, current: number[] = []): number[] {
    if (!candidate) return current;
    for (let index = 0; index < candidate.length; index++) {
        if (candidate[index] !== current[index]) {
            return current[index] === undefined || candidate[index] > current[index] ? candidate : current;
        }
    }
    return current;
}

/** Returns the highest stable tag without its optional leading v. */
export function selectLatestStableVersion(tags: string[]): string {
    let best: number[] = [];
    for (const tag of tags) best = newerVersion(stableVersion(tag), best);
    return best.join('.');
}

function lookupVersion(repository: string, timeoutMs: number): Promise<string> {
    return new Promise((resolve) => {
        const child = spawn('git', ['ls-remote', '--tags', '--refs', '--', repository], {
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                GIT_TERMINAL_PROMPT: '0',
                GIT_ALLOW_PROTOCOL: 'http:https:ssh:git'
            }
        });
        let failed = false;
        let closed = false;
        let receivedBytes = 0;
        let refCount = 0;
        let pending = '';
        let best: number[] = [];

        function stop(): void {
            if (failed) return;
            failed = true;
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
            if (receivedBytes > MAX_OUTPUT_BYTES) stop();
            return !failed;
        }

        function processLine(line: string): void {
            if (++refCount > MAX_REFS || line.length > MAX_LINE_BYTES) {
                stop();
                return;
            }
            const ref = /^[a-f0-9]+\trefs\/tags\/(.+)$/i.exec(line);
            if (ref) best = newerVersion(stableVersion(ref[1]), best);
        }

        const timer = setTimeout(stop, timeoutMs);
        child.stdout.on('data', (chunk: Buffer) => {
            if (!allowChunk(chunk)) return;
            const text = pending + chunk.toString('latin1');
            let start = 0;
            let newline = text.indexOf('\n');
            while (newline !== -1 && !failed) {
                processLine(text.slice(start, newline));
                start = newline + 1;
                newline = text.indexOf('\n', start);
            }
            pending = text.slice(start);
            if (pending.length > MAX_LINE_BYTES) stop();
        });
        child.stderr.on('data', allowChunk);
        child.once('error', stop);
        child.once('close', (code) => {
            closed = true;
            clearTimeout(timer);
            if (!failed && code === 0 && pending) processLine(pending);
            resolve(!failed && code === 0 ? best.join('.') : '');
        });
    });
}

/** Queries tags within a shared time budget, waiting for each process's pipes to close before reusing its slot. */
export async function getLatestVersions(packages: ReadonlyMap<string, { url: string }>): Promise<Map<string, string>> {
    // Supplementary lookups are limited to network Git transports. Git enforces the same rule after URL rewrites.
    const candidates: [string, { url: string }][] = [];
    for (const candidate of packages) {
        if (!/^(?:https?:\/\/|(?:ssh|git):\/\/|[\w.-]+@[\w.-]+:)/i.test(candidate[1].url)) continue;
        candidates.push(candidate);
        if (candidates.length === MAX_QUERIES) break;
    }
    const results = new Map<string, string>();
    const deadline = performance.now() + LOOKUP_DEADLINE_MS;
    let next = 0;

    async function worker(): Promise<void> {
        while (next < candidates.length) {
            const remaining = deadline - performance.now();
            if (remaining <= 0) return;
            const [identity, { url }] = candidates[next++];
            try {
                const version = await lookupVersion(url, Math.min(QUERY_TIMEOUT_MS, remaining));
                if (version) results.set(identity, version);
            } catch {
                // Latest tags are supplementary report data.
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
    return results;
}
