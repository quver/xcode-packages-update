import type { PackageInfo } from './packages.js';
import type { SourceValue } from './project-syntax.js';
import { classifyHtmlPackages, scanProjectContents } from './report-graph.js';
import { checkPackageUpdates, isNewer, stableVersion, type TagFilter } from './report-git.js';
import type { UpdatePolicy } from './update-policy.js';
import { declaredVersion, planVersion, type Strategy } from './requirement-preview.js';

type Pins = ReadonlyMap<string, PackageInfo>;
type Projects = ReadonlyMap<string, string>;

function stablePin(pin: PackageInfo) {
    return stableVersion(pin.state?.version ?? '');
}

function assertNoDowngrade(before: Pins, after: Pins): void {
    for (const [identity, proposed] of after) {
        const previous = before.get(identity);
        if (!previous) continue;
        const current = stablePin(previous);
        const next = stablePin(proposed);
        if (current && (!next || proposed.state?.branch || isNewer(current, next)))
            throw new Error('A stable package would be downgraded or replaced by an unstable pin.');
    }
}

interface Replacement {
    span: SourceValue;
    version: string;
}

function applyEdits(original: string, edits: Replacement[]): string {
    let cursor = 0;
    const pieces: string[] = [];
    for (const { span, version } of edits.sort((a, b) => a.span.start - b.span.start)) {
        pieces.push(original.slice(cursor, span.start), version);
        cursor = span.end;
    }
    return pieces.join('') + original.slice(cursor);
}

export type DescribeEdit = (identity: string, from: string, to: string) => void;

export function requirementPlan(strategy: Strategy, projects: Projects, before: Pins, ignored?: ReadonlySet<string>) {
    const scan = scanProjectContents(projects);
    const { requirements, sources } = classifyHtmlPackages(before, scan);
    if (!requirements) throw new Error('Incomplete or ambiguous project requirements.');

    const eligible = new Map<string, PackageInfo>();
    const filters = new Map<string, TagFilter>();
    for (const [identity, rules] of requirements) {
        if (ignored?.has(identity)) continue;
        const pin = before.get(identity)!;
        const plan = planVersion(pin, rules, strategy, true);
        if (typeof plan === 'string') continue;
        eligible.set(identity, pin);
        if ('accept' in plan) filters.set(identity, plan);
    }

    function edits(after: Pins, describe?: DescribeEdit) {
        assertNoDowngrade(before, after);
        const resolved = classifyHtmlPackages(after, scan);
        for (const source of scan.direct) {
            if (resolved.sources.get(source) !== sources.get(source))
                throw new Error('A direct dependency is missing, ambiguous or changed identity.');
        }
        const targets = new Map<string, number[]>();
        for (const [identity, pin] of eligible) {
            const next = after.get(identity)!;
            if (next.kind !== pin.kind) throw new Error('A direct dependency changed source kind.');
            const candidate = stablePin(next)!;
            const filter = filters.get(identity);
            if (filter) {
                if (!isNewer(candidate, stablePin(pin)!)) continue;
                if (!filter.accept(candidate))
                    throw new Error('Xcode resolved a version outside update_strategy or the explicit range.');
            } else {
                // minimum uses the actual version resolved under every existing constraint.
                planVersion(next, requirements!.get(identity)!, strategy, true);
            }
            targets.set(identity, candidate);
        }

        const changes = new Map<string, Replacement[]>();
        for (const { file, source, requirement } of scan.declarations) {
            const identity = sources.get(source)!;
            const target = targets.get(identity);
            const rule = requirement!;
            if (!target || 'value' in rule) continue;
            const span = rule.kind === 'exactVersion' ? rule.version : rule.minimum;
            if (!isNewer(target, declaredVersion(span.value)!)) continue;
            const replacements = changes.get(file) ?? [];
            const version = target.join('.');
            replacements.push({ span, version });
            describe?.(identity, span.value, version);
            changes.set(file, replacements);
        }
        return new Map([...changes].map(([file, changes]) => [file, applyEdits(projects.get(file)!, changes)]));
    }

    async function propose(policy?: UpdatePolicy) {
        const { packages } = await checkPackageUpdates(eligible, filters, policy);
        const proposed = new Map(before);
        for (const [identity, result] of packages) {
            if (result.status === 'skipped')
                throw new Error('Cannot select a stable requirement update: ' + result.reason);
            const version = result.candidate;
            if (version) proposed.set(identity, { ...before.get(identity)!, version, state: { version } });
        }
        return edits(proposed);
    }

    return { edits, propose };
}

/** Rebuild the only permitted project edits from the original declarations and the resolved pins. */
export function planRequirementEdits(
    strategy: Strategy,
    projects: Projects,
    before: Pins,
    after: Pins,
    ignored?: ReadonlySet<string>,
    describe?: DescribeEdit
): Map<string, string> {
    return requirementPlan(strategy, projects, before, ignored).edits(after, describe);
}
