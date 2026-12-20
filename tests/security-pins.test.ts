import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { comparePackages, getPackagesWithInfo, type PackageInfo } from '../src/packages.js';
import { generateSbom } from '../src/report-sbom.js';

const revision = '0123456789abcdef0123456789abcdef01234567';
const otherRevision = '0123456abcdef0123456789abcdef0123456789a';
const location = 'https://example.org/team/project.git';

function compareProject(before: Map<string, PackageInfo>, after: Map<string, PackageInfo>) {
    return comparePackages(before, after).packages.get('project');
}

describe('lockfile reporting checks', () => {
    let tempDir: string;
    let file: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-pins-'));
        file = path.join(tempDir, 'Package.resolved');
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function parsePins(state: { version?: string; branch?: string; revision?: string }, url = location) {
        fs.writeFileSync(
            file,
            JSON.stringify({
                version: 3,
                originHash: 'origin',
                pins: [{ identity: 'project', kind: 'remoteSourceControl', location: url, state }]
            })
        );
        return getPackagesWithInfo(file);
    }

    test('reports unchanged pins and detects full revision and source changes independently', () => {
        const state = { version: '1.0.0', revision };
        const before = parsePins(state);

        expect(compareProject(before, parsePins(state))).toMatchObject({ status: 'unchanged', reasons: [] });
        expect(compareProject(before, parsePins({ ...state, revision: otherRevision }))).toMatchObject({
            status: 'updated',
            reasons: ['revision']
        });
        expect(compareProject(before, parsePins(state, 'https://example.net/team/project.git'))).toMatchObject({
            status: 'updated',
            reasons: ['repository']
        });
    });

    test('ignores a GitHub .git suffix but detects a changed endpoint or revision', () => {
        const state = { version: '1.0.0', revision };
        const github = 'https://github.com/team/project';
        const before = parsePins(state, `${github}.git`);

        expect(compareProject(before, parsePins(state, github))?.status).toBe('unchanged');
        expect(compareProject(parsePins(state, github), before)?.status).toBe('unchanged');
        expect(compareProject(before, parsePins({ ...state, revision: otherRevision }, github))).toMatchObject({
            status: 'updated',
            reasons: ['revision']
        });
        expect(compareProject(before, parsePins(state, 'https://github.com/elsewhere/project.git'))).toMatchObject({
            status: 'updated',
            reasons: ['repository']
        });
        expect(compareProject(parsePins(state, github + '?'), parsePins(state, github + '?.git'))).toMatchObject({
            status: 'updated',
            reasons: ['repository']
        });
        expect(
            compareProject(parsePins(state, location), parsePins(state, location.replace(/\.git$/, '')))
        ).toMatchObject({ status: 'updated', reasons: ['repository'] });
    });

    test('uses the full branch revision for comparison and separate provenance in the SBOM', () => {
        const before = parsePins({ branch: 'release/1.0', revision });
        const after = parsePins({ branch: 'release/1.0', revision: otherRevision });

        expect(before.get('project')?.version).toBe(after.get('project')?.version);
        expect(compareProject(before, after)).toMatchObject({ status: 'updated', reasons: ['revision'] });

        const { components } = JSON.parse(generateSbom(after));
        expect(components[0].version).toBeUndefined();
        expect(components[0].purl).toBe('pkg:swift/example.org/team/project');
        expect(components[0].pedigree.commits).toEqual([{ uid: otherRevision }]);
        expect(components[0].properties).toEqual([
            { name: 'xcode-packages-update:swiftpm:branch', value: 'release/1.0' }
        ]);
    });

    test('preserves release versions and resolved commits while removing private URL fields', () => {
        const state = { version: '1.0.0', revision };
        const input = 'https://user:example@example.org/team/project.git?example=value#section';
        const raw = generateSbom(parsePins(state, input));
        const { components } = JSON.parse(raw);

        expect(components[0].version).toBe('1.0.0');
        expect(components[0].pedigree.commits).toEqual([{ uid: revision }]);
        expect(components[0].externalReferences).toEqual([{ type: 'vcs', url: location }]);
        expect(raw).not.toContain('user:example');
        expect(raw).not.toContain('example=value');
    });

    test('derives legacy identities from repository paths without URL metadata', () => {
        fs.writeFileSync(
            file,
            JSON.stringify({
                version: 1,
                object: {
                    pins: [
                        {
                            package: 'DisplayName',
                            repositoryURL: `${location}?example=value#section`,
                            state: { version: '1.0.0', revision }
                        }
                    ]
                }
            })
        );
        const pins = getPackagesWithInfo(file);
        expect([...pins.keys()]).toEqual(['project']);
        expect(generateSbom(pins)).not.toContain('example=value');
    });

    test.each([
        { repositoryURL: '/local/LocalKit.git', identity: 'localkit', kind: 'localSourceControl' },
        { repositoryURL: 'https://example.org/', identity: 'displayname', kind: 'remoteSourceControl' },
        { repositoryURL: undefined, identity: 'displayname', kind: 'remoteSourceControl' }
    ])('resolves a legacy $kind pin to $identity from $repositoryURL', ({ repositoryURL, identity, kind }) => {
        fs.writeFileSync(file, JSON.stringify({ object: { pins: [{ package: 'DisplayName', repositoryURL }] } }));

        expect(getPackagesWithInfo(file)).toEqual(
            new Map([[identity, expect.objectContaining({ kind, url: repositoryURL ?? '', version: '' })]])
        );
    });

    test('recognizes SwiftPM schema version 2 and reports a change of package kind or branch', () => {
        const pin = { identity: 'PROJECT', location, state: { version: null, branch: 'main', revision } };
        const read = (pin: object) => {
            fs.writeFileSync(file, JSON.stringify({ version: 2, pins: [pin] }));
            return getPackagesWithInfo(file);
        };
        const before = read({ ...pin, kind: 'remoteSourceControl' });
        expect(before.get('project')?.version).toBe('main+0123456');
        expect(compareProject(before, read({ ...pin, kind: 'localSourceControl' }))).toMatchObject({
            status: 'updated',
            reasons: ['kind']
        });
        expect(
            compareProject(
                before,
                read({ ...pin, kind: 'remoteSourceControl', state: { ...pin.state, branch: 'next' } })
            )
        ).toMatchObject({ status: 'updated', reasons: ['branch'] });
    });

    test.each([{}, { branch: 'main', revision }])(
        'treats a missing release version like an empty version (%j)',
        (state) => {
            const before = parsePins(state);
            const after = parsePins({ ...state, version: '' });
            expect(compareProject(before, after)).toMatchObject({ status: 'unchanged', reasons: [] });
        }
    );

    test('recognizes an explicit release version even when it matches the displayed branch label', () => {
        const state = { branch: '1.0.0', revision };
        const before = parsePins(state);
        const after = parsePins({ ...state, version: '1.0.0+0123456' });
        expect(before.get('project')?.version).toBe(after.get('project')?.version);
        expect(compareProject(before, after)).toMatchObject({ status: 'updated', reasons: ['version'] });
    });

    test('rejects excessive pin counts and field lengths', () => {
        fs.writeFileSync(file, JSON.stringify({ version: 3, pins: Array.from({ length: 10_001 }, () => ({})) }));
        expect(() => getPackagesWithInfo(file)).toThrow('exceeds the supported number of pins');
        expect(() => parsePins({ revision, branch: 'a'.repeat(8_193) })).toThrow('unsupported or invalid format');
    });

    test('normalizes repository paths and keeps nondefault endpoints in VCS references', () => {
        const state = { version: '1.0.0', revision };
        const normal = JSON.parse(generateSbom(parsePins(state, location))).components[0];
        const withTrailingSlash = JSON.parse(generateSbom(parsePins(state, `${location}/`))).components[0];
        expect(normal.purl).toBe('pkg:swift/example.org/team/project@1.0.0');
        expect(withTrailingSlash.purl).toBe(normal.purl);

        for (const port of [8443, 9443]) {
            const endpoint = `https://example.org:${port}/team/project.git`;
            const { components } = JSON.parse(generateSbom(parsePins(state, endpoint)));
            expect(components[0].purl).toBeUndefined();
            expect(components[0].externalReferences).toEqual([{ type: 'vcs', url: endpoint }]);
        }
    });

    test.each([
        null,
        [],
        { pins: [null] },
        { pins: [{ identity: 'project', state: [] }] },
        { pins: [{ identity: 'project', location: 42 }] },
        { pins: [{ state: null }] },
        { version: 1, pins: [] },
        { version: 2, object: { pins: [] } },
        { version: 3, pins: [], object: { pins: [] } },
        { version: 4, pins: [] },
        { version: 3, pins: [{ identity: 'Project' }, { identity: 'project' }] }
    ])('rejects invalid lockfile structure %#', (fixture) => {
        fs.writeFileSync(file, JSON.stringify(fixture));
        expect(() => getPackagesWithInfo(file)).toThrow('Package.resolved has an unsupported or invalid format.');
    });

    test.each([
        'https://example.org/team/project%ZZ.git',
        'https://example.org/team%2Fowner/project.git',
        'https://example.org/team/.git'
    ])('keeps the VCS reference for an unrepresentable Swift coordinate (%s)', (url) => {
        const { components } = JSON.parse(generateSbom(parsePins({ revision }, url)));
        expect(components[0]).toMatchObject({ name: 'project', externalReferences: [{ type: 'vcs', url }] });
        expect(components[0]).not.toHaveProperty('purl');
    });

    test('encodes reserved characters in Swift package coordinates and versions', () => {
        const url = 'https://example.org/owner/repo%21%27%28%29%2A.git';
        const { components } = JSON.parse(generateSbom(parsePins({ version: '1.0.0+build:1', revision }, url)));
        expect(components[0]).toMatchObject({
            name: "repo!'()*",
            purl: 'pkg:swift/example.org/owner/repo%21%27%28%29%2A@1.0.0%2Bbuild:1'
        });
    });

    test('preserves the registry identity and version in the SBOM', () => {
        const lockfile = {
            version: 3,
            pins: [{ identity: 'team.project', kind: 'registry', location, state: { version: '1.0.0' } }]
        };
        fs.writeFileSync(file, JSON.stringify(lockfile));
        const { components } = JSON.parse(generateSbom(getPackagesWithInfo(file)));
        expect(components[0]).toMatchObject({ name: 'team.project', version: '1.0.0' });
        expect(components[0]).not.toHaveProperty('purl');
    });

    test('reports only a generic diagnostic for invalid JSON and oversized input', () => {
        fs.writeFileSync(file, 'invalid JSON');
        expect(() => getPackagesWithInfo(file)).toThrow(/^Package\.resolved has an unsupported or invalid format\.$/);

        fs.truncateSync(file, 64 * 1024 * 1024);
        expect(() => getPackagesWithInfo(file)).toThrow(
            /^Unable to read Package\.resolved as a bounded regular file\.$/
        );
    });
});
