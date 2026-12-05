import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { comparePackages, getPackagesWithInfo } from '../src/packages.js';
import { generateSbom } from '../src/report-sbom.js';

const revision = '0123456789abcdef0123456789abcdef01234567';
const otherRevision = '0123456abcdef0123456789abcdef0123456789a';
const location = 'https://example.org/team/project.git';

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

    function parsePins(state: { version?: string; branch?: string; revision: string }, url = location) {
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

        expect(comparePackages(before, parsePins(state))).toEqual({ added: [], removed: [], updated: [] });
        expect(comparePackages(before, parsePins({ ...state, revision: otherRevision })).updated).toEqual(['project']);
        expect(comparePackages(before, parsePins(state, 'https://example.net/team/project.git')).updated).toEqual([
            'project'
        ]);
    });

    test('ignores a GitHub .git suffix but detects a changed endpoint or revision', () => {
        const state = { version: '1.0.0', revision };
        const github = 'https://github.com/team/project';
        const before = parsePins(state, `${github}.git`);

        expect(comparePackages(before, parsePins(state, github)).updated).toEqual([]);
        expect(comparePackages(parsePins(state, github), before).updated).toEqual([]);
        expect(comparePackages(before, parsePins({ ...state, revision: otherRevision }, github)).updated).toEqual([
            'project'
        ]);
        expect(comparePackages(before, parsePins(state, 'https://github.com/elsewhere/project.git')).updated).toEqual([
            'project'
        ]);
        expect(comparePackages(parsePins(state, github + '?'), parsePins(state, github + '?.git')).updated).toEqual([
            'project'
        ]);
        expect(
            comparePackages(parsePins(state, location), parsePins(state, location.replace(/\.git$/, ''))).updated
        ).toEqual(['project']);
    });

    test('uses the full branch revision for comparison and separate provenance in the SBOM', () => {
        const before = parsePins({ branch: 'release/1.0', revision });
        const after = parsePins({ branch: 'release/1.0', revision: otherRevision });

        expect(before.get('project')?.version).toBe(after.get('project')?.version);
        expect(comparePackages(before, after).updated).toEqual(['project']);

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
                            package: 'Project',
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
        { version: 1, pins: [] },
        { version: 2, object: { pins: [] } },
        { version: 3, pins: [], object: { pins: [] } },
        { version: 4, pins: [] },
        { version: 3, pins: [{ identity: 'Project' }, { identity: 'project' }] }
    ])('rejects invalid lockfile structure %#', (fixture) => {
        fs.writeFileSync(file, JSON.stringify(fixture));
        expect(() => getPackagesWithInfo(file)).toThrow('Package.resolved has an unsupported or invalid format.');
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
