import { expect, test, vi } from 'vitest';
import { planRequirementEdits } from '../src/requirement-update.js';
import type { PackageInfo } from '../src/packages.js';

const url = 'https://github.com/apple/swift-algorithms';
const file = 'Test.xcodeproj/project.xcproj';
const projects = (rule: Record<string, string>) =>
    new Map([[file, JSON.stringify({ packages: [{ kind: 'remote', repository: url, version: rule }] })]]);

function pins(version: string, extra?: string) {
    const pins = new Map<string, PackageInfo>([['algorithms', { url, version, state: { version } }]]);
    if (extra)
        pins.set('numerics', {
            url: 'https://github.com/apple/swift-numerics',
            version: extra,
            state: { version: extra }
        });
    return pins;
}

const before = pins('1.2.3');
const flexible = projects({ 'up-to-next-major-version': '1.0' });
const exact = projects({ version: '1.2.3' });

test.each([
    ['minimum', '1.2.3', '1.2.3'],
    ['minimum', '1.9.9', '1.9.9'],
    ['patch', '1.2.4', '1.2.4'],
    ['minor', '1.3.0', '1.3.0'],
    ['major', '2.0.0', '2.0.0']
] as const)(
    'reconstructs %s edits from the original declarations and resolved pins at %s',
    (strategy, version, expected) => {
        const describe = vi.fn();
        const result = planRequirementEdits(strategy, flexible, before, pins(version), undefined, describe);
        expect(result).toEqual(projects({ 'up-to-next-major-version': expected }));
        expect(describe).toHaveBeenCalledWith('algorithms', '1.0', expected);
    }
);

test('keeps exact versions with minimum and only raises them with an explicit strategy', () => {
    expect(planRequirementEdits('minimum', exact, before, before).size).toBe(0);
    expect(() => planRequirementEdits('minimum', exact, before, pins('1.2.4'))).toThrow('outside the declared');
    expect(planRequirementEdits('major', exact, before, pins('2.3.4'))).toEqual(projects({ version: '2.3.4' }));
    expect(planRequirementEdits('minor', flexible, before, before).size).toBe(0);
});

test('matches one version across multiple declarations and preserves both explicit ceilings', () => {
    const second = 'Other.xcodeproj/project.xcproj';
    const sources = projects({ 'version-range': '1.0.0..<1.3.0' });
    sources.set(second, projects({ 'version-range-min': '1.1.0', 'version-range-max': '1.4.0' }).get(file)!);
    const updates = planRequirementEdits('major', sources, before, pins('1.2.4'));
    expect(updates.get(file)).toEqual(sources.get(file)!.replace('1.0.0', '1.2.4'));
    expect(updates.get(second)).toEqual(sources.get(second)!.replace('1.1.0', '1.2.4'));
    expect(() => planRequirementEdits('major', sources, before, pins('1.3.0'))).toThrow('explicit range');
});

test('preserves BOM, comments, whitespace, order, separators, repeated text and untouched values', () => {
    const text =
        '\ufeff{ // 😀 1.0.0\r\n"packages": [\n' +
        '{"kind":"remote","repository":"https://github.com/apple/swift-numerics","version":{"version-range":"1.0.0..<2.0.0"}},' +
        '{"kind":"remote","repository":"' +
        url +
        '","version":{"version":"1.2.3"}},],}';
    const updates = planRequirementEdits(
        'minor',
        new Map([[file, text]]),
        pins('1.2.3', '1.0.2'),
        pins('1.12.3', '1.1.0')
    );
    expect(updates.get(file)).toBe(text.replace('1.0.0..<', '1.1.0..<').replace('1.2.3', '1.12.3'));
});

test('skips branch, revision, unstable and ignored pins', () => {
    for (const rule of [
        projects({ branch: 'main' }),
        projects({ revision: 'test' }),
        projects({ version: '1.0.0-beta' })
    ]) {
        expect(planRequirementEdits('major', rule, before, pins('2.0.0')).size).toBe(0);
    }
    expect(planRequirementEdits('minimum', flexible, before, before, new Set(['algorithms'])).size).toBe(0);
});

test('blocks a different release line and an upgrade beyond an implicit minimum bound', () => {
    const minor = projects({ 'up-to-next-minor-version': '1.2.0' });
    expect(() => planRequirementEdits('minimum', minor, before, pins('1.3.0'))).toThrow('outside the declared');
    expect(() => planRequirementEdits('minor', flexible, before, pins('2.0.0'))).toThrow('outside update_strategy');
    expect(() => planRequirementEdits('patch', flexible, before, pins('1.3.0'))).toThrow('outside update_strategy');
});

test('never downgrades direct or transitive pins or replaces stable pins with unstable values', () => {
    const unstable = new Map([['algorithms', { url, version: '1.2.4' }]]);
    expect(() => planRequirementEdits('major', flexible, before, unstable)).toThrow('unstable');
    expect(() => planRequirementEdits('major', flexible, before, pins('1.2.2'))).toThrow('downgraded');
    expect(() => planRequirementEdits('minor', flexible, before, pins('1.3.0-beta'))).toThrow('unstable');
    expect(() => planRequirementEdits('major', flexible, pins('1.2.3', '1.1.0'), pins('1.2.3', '1.0.0'))).toThrow(
        'downgraded'
    );
    expect(planRequirementEdits('minor', flexible, before, pins('1.3.0', '1.1.0')).size).toBe(1);
});

test('rejects ambiguous projects, unmatched definitions, or changed identities', () => {
    const invalid = new Map([[file, '{"packages":[],"packages":[]}']]);
    expect(() => planRequirementEdits('minimum', invalid, before, before)).toThrow('ambiguous');
    expect(() => planRequirementEdits('minimum', projects({}), before, before)).toThrow('ambiguous');
    expect(() => planRequirementEdits('minimum', flexible, before, new Map())).toThrow('missing');
    const changedKind = pins('1.2.4');
    changedKind.get('algorithms')!.kind = 'registry';
    expect(() => planRequirementEdits('minimum', flexible, before, changedKind)).toThrow('changed source kind');
    const changed = new Map([['new', before.get('algorithms')!]]);
    expect(() => planRequirementEdits('minimum', flexible, before, changed)).toThrow('changed identity');
});

test('limits project count, sizes and file names during reconstruction', () => {
    for (const inputs of [new Map(), new Map([['readme', '{}']]), new Map([[file, ' '.repeat(2 * 1024 * 1024 + 1)]])])
        expect(() => planRequirementEdits('minimum', inputs, before, before)).toThrow(/bounded|Invalid/);
    const lots = new Map<string, string>();
    for (let i = 0; i < 5; i++) lots.set(i + '/project.xcproj', '{}'.padEnd(2 * 1024 * 1024));
    expect(() => planRequirementEdits('minimum', lots, before, before)).toThrow('oversized');
});
