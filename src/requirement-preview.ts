import { policySkipReason, type UpdatePolicy } from './update-policy.js';
import type { PackageInfo } from './packages.js';
import type { PackageRequirement } from './project-declarations.js';
import {
    checkPackageUpdates,
    isNewer,
    stableVersion,
    type TagFilter,
    type UpdateCheck,
    type PackageCheck
} from './report-git.js';

export type Strategy = 'minimum' | 'patch' | 'minor' | 'major';

export function previewStrategy(mode: string, value: string): Strategy | undefined {
    if (!value || value === 'lockfile') return;
    if (mode !== 'check' && mode !== 'update')
        throw new Error('Only check and update support update_strategy changes.');
    if (value === 'minimum' || value === 'patch' || value === 'minor' || value === 'major') return value;
    throw new Error('update_strategy must be lockfile, minimum, patch, minor or major.');
}

export interface ReleaseReport extends UpdateCheck {
    preview?: { strategy: Strategy; entries?: ReadonlyMap<string, string> };
}

interface VersionPlan extends TagFilter {
    describe: (version: string) => string;
}

// Project files may omit the patch component. Keep the original spelling in the preview.
export function declaredVersion(value: string) {
    return stableVersion(/^\d+\.\d+$/.test(value) ? value + '.0' : value);
}

export function planVersion(
    pin: PackageInfo,
    rules: readonly PackageRequirement[],
    strategy: Strategy,
    strict = false
): VersionPlan | { minimum: string } | string {
    if (pin.kind && pin.kind !== 'remoteSourceControl') return 'Skipped: Unsupported source';
    const current = stableVersion(pin.state?.version ?? '');
    if (!current || pin.state?.branch) return 'Skipped: No stable pinned version';

    // All projects sharing the same pin must accept it. Only explicit ranges keep a fixed upper bound.
    let ceiling: number[] | undefined;
    const changes: ((version: string) => string)[] = [];
    for (const rule of rules) {
        if ('value' in rule) return 'Skipped: Branch or revision requirement';
        const exact = rule.kind === 'exactVersion';
        const from = (exact ? rule.version : rule.minimum).value;
        const minimum = declaredVersion(from);
        if (!minimum) return 'Skipped: Unstable or unsupported requirement';
        let outside = isNewer(minimum, current);
        if (exact) outside ||= isNewer(current, minimum);
        if (rule.kind === 'upToNextMajorVersion') outside ||= current[0] !== minimum[0];
        if (rule.kind === 'upToNextMinorVersion') outside ||= current[0] !== minimum[0] || current[1] !== minimum[1];
        let suffix = '';
        if (rule.kind === 'versionRange') {
            const maximum = declaredVersion(rule.maximum.value);
            if (!maximum) return 'Skipped: Unstable or unsupported requirement';
            outside ||= !isNewer(maximum, current);
            if (!ceiling || isNewer(ceiling, maximum)) ceiling = maximum;
            suffix = '..<' + rule.maximum.value;
        }
        if (outside) {
            if (strict) throw new Error('Pin is outside the declared requirement.');
            return 'Skipped: Pin is outside the declared requirement';
        }
        if (strategy === 'minimum' && !isNewer(current, minimum)) continue;
        changes.push((version) => `${rule.kind} ${from}${suffix} → ${version}${suffix}`);
    }

    const describe = (version: string) => [...new Set(changes.map((change) => change(version)))].join(', ');
    if (strategy === 'minimum') {
        const version = current.join('.');
        return {
            minimum: changes.length
                ? `Provisional minimum ${version} (${describe(version)})`
                : 'Unchanged: Already pinned at the declared version'
        };
    }

    return {
        accept: (tag) =>
            isNewer(tag, current) &&
            (strategy === 'major' || tag[0] === current[0]) &&
            (strategy !== 'patch' || tag[1] === current[1]) &&
            (!ceiling || isNewer(ceiling, tag)),
        describe
    };
}

function describeProposal(plan: VersionPlan, result: PackageCheck): string {
    if (result.status === 'skipped') return 'Skipped: ' + result.reason;
    if (!result.candidate) return 'Skipped: No newer stable tag within the strategy and bounds';
    return `Proposed ${result.candidate} (${plan.describe(result.candidate)})`;
}

export async function checkReleases(
    pins: ReadonlyMap<string, PackageInfo>,
    strategy: Strategy | undefined,
    requirements?: ReadonlyMap<string, PackageRequirement[]>,
    policy?: UpdatePolicy
): Promise<ReleaseReport> {
    if (!strategy) return checkPackageUpdates(pins, undefined, policy);
    if (!requirements) return { ...(await checkPackageUpdates(pins, undefined, policy)), preview: { strategy } };

    const plans = new Map<string, VersionPlan>();
    const entries = new Map<string, string>();
    for (const [identity, rules] of requirements) {
        const pin = pins.get(identity)!;
        const reason = policySkipReason(policy, identity, pin);
        const plan = reason ? 'Skipped: ' + reason : planVersion(pin, rules, strategy);
        if (typeof plan === 'string') entries.set(identity, plan);
        else if ('minimum' in plan) entries.set(identity, plan.minimum);
        else plans.set(identity, plan);
    }

    const check = await checkPackageUpdates(pins, plans, policy);
    for (const [identity, plan] of plans) {
        entries.set(identity, describeProposal(plan, check.packages.get(identity)!));
    }
    return { ...check, preview: { strategy, entries } };
}
