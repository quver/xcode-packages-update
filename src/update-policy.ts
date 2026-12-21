import * as core from '@actions/core';
import type { CompareResult, PackageInfo } from './packages.js';
import { parseRepositoryUrl } from './repository-url.js';

export interface UpdatePolicy {
    ignored: ReadonlySet<string>;
    allowed?: ReadonlySet<string>;
}

export function packageIdentities(input: string): Set<string> {
    return new Set(
        input
            .split(/[\n,]/)
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean)
    );
}

export function readUpdatePolicy(): UpdatePolicy | undefined {
    const ignored = packageIdentities(core.getInput('ignored_packages'));
    const sources = core.getInput('allowed_sources');
    if (!sources) return ignored.size ? { ignored } : undefined;

    // Match the exact strings handed to Git. Graph keys intentionally collapse distinct endpoints.
    const allowed = new Set(
        sources
            .split('\n')
            .map((url) => url.trim())
            .filter(Boolean)
    );
    for (const url of allowed) {
        const source = parseRepositoryUrl(url);
        if (
            !source ||
            !source.pathname ||
            source.pathname === '/' ||
            source.password ||
            (source.username && source.protocol !== 'ssh:') ||
            /[?#,\\\s]/.test(url)
        ) {
            throw new Error(
                'allowed_sources requires one complete Git repository URL per line without credentials, queries or fragments.'
            );
        }
    }
    return { ignored, allowed };
}

function deniedSource(policy: UpdatePolicy, pin: Pick<PackageInfo, 'url' | 'kind'>): boolean {
    return !!policy.allowed && (!policy.allowed.has(pin.url) || (!!pin.kind && pin.kind !== 'remoteSourceControl'));
}

export function policySkipReason(
    policy: UpdatePolicy | undefined,
    identity: string,
    pin: Pick<PackageInfo, 'url' | 'kind'>
): string | undefined {
    if (!policy) return;
    if (policy.ignored.has(identity)) return 'Ignored by ignored_packages';
    if (deniedSource(policy, pin)) return 'Repository outside allowed_sources';
}

export function assertUpdatePolicy(policy: UpdatePolicy | undefined, diff: CompareResult): void {
    if (!policy) return;
    for (const [identity, pin] of diff.packages) {
        const name = /^[\w.-]+$/.test(identity) ? identity : 'a package';
        if (pin.status !== 'unchanged' && policy.ignored.has(identity)) {
            throw new Error(`Update blocked: ${name} changed despite ignored_packages.`);
        }
        if (pin.after && deniedSource(policy, pin.after)) {
            throw new Error(`Update blocked: ${name} has a repository outside allowed_sources.`);
        }
        if (pin.status === 'updated' && (pin.reasons.includes('repository') || pin.reasons.includes('kind'))) {
            throw new Error(`Update blocked: ${name} changed source.`);
        }
    }
}
