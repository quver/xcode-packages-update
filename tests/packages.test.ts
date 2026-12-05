import { vi, beforeEach, describe, test, expect } from 'vitest';
import { version as packageVersion } from '../package.json';
import { comparePackages, getPackagesWithInfo, type PackageInfo } from '../src/packages.js';
import { selectLatestStableVersion } from '../src/report-git.js';
import { generateHtmlReport } from '../src/report-html.js';
import { generateSbom } from '../src/report-sbom.js';

const mockReadRegularText = vi.hoisted(() => vi.fn());
vi.mock('../src/safe-files.js', () => ({ readRegularText: mockReadRegularText }));

beforeEach(() => {
    mockReadRegularText.mockReset();
});

const makeInfo = (version: string, url = 'https://github.com/org/repo') => ({ version, url });

describe('parsing resolved versions', () => {
    test('parses version from pins', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                pins: [
                    { identity: 'firebase', location: 'https://github.com/firebase/sdk', state: { version: '11.0.0' } },
                    { identity: 'jwt', location: 'https://github.com/auth0/jwt', state: { version: '3.3.0' } }
                ]
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('firebase')?.version).toBe('11.0.0');
        expect(result.get('jwt')?.version).toBe('3.3.0');
    });

    test('falls back to branch when version is missing', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                pins: [{ identity: 'some-package', location: 'https://github.com/org/repo', state: { branch: 'main' } }]
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('some-package')?.version).toBe('main');
    });

    test('falls back to revision when version and branch are missing', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                pins: [
                    { identity: 'some-package', location: 'https://github.com/org/repo', state: { revision: 'abc123' } }
                ]
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('some-package')?.version).toBe('abc123');
    });

    test('returns empty map for empty pins', () => {
        mockReadRegularText.mockReturnValue(JSON.stringify({ pins: [] }));

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.size).toBe(0);
    });

    test('rejects a lockfile without a pin list', () => {
        mockReadRegularText.mockReturnValue(JSON.stringify({}));

        expect(() => getPackagesWithInfo('Package.resolved')).toThrow('invalid format');
    });

    test('detects a revision change on an unchanged branch pin', () => {
        const versionFor = (revision: string) =>
            JSON.stringify({
                pins: [
                    {
                        identity: 'some-package',
                        location: 'https://github.com/org/repo',
                        state: { branch: 'main', revision }
                    }
                ]
            });

        mockReadRegularText.mockReturnValue(versionFor('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'));
        const before = getPackagesWithInfo('Package.resolved');

        mockReadRegularText.mockReturnValue(versionFor('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'));
        const after = getPackagesWithInfo('Package.resolved');

        expect(before.get('some-package')?.version).not.toBe(after.get('some-package')?.version);
        expect(comparePackages(before, after).updated).toEqual(['some-package']);
    });

    test('parses the legacy v1 Package.resolved format ({ object: { pins } })', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                object: {
                    pins: [
                        {
                            package: 'Alamofire',
                            repositoryURL: 'https://github.com/Alamofire/Alamofire.git',
                            state: { version: '5.6.4', revision: 'abc123' }
                        }
                    ]
                },
                version: 1
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('alamofire')?.version).toBe('5.6.4');
    });

    test('rejects a non-array modern pin list', () => {
        mockReadRegularText.mockReturnValue(JSON.stringify({ pins: { not: 'an array' } }));

        expect(() => getPackagesWithInfo('Package.resolved')).toThrow('invalid format');
    });

    test('rejects a non-array legacy pin list', () => {
        mockReadRegularText.mockReturnValue(JSON.stringify({ object: { pins: { not: 'an array' } }, version: 1 }));

        expect(() => getPackagesWithInfo('Package.resolved')).toThrow('invalid format');
    });

    test('parses a legacy v1 pin with no state at all', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                object: {
                    pins: [{ package: 'Alamofire', repositoryURL: 'https://github.com/Alamofire/Alamofire.git' }]
                },
                version: 1
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('alamofire')?.version).toBe('');
    });
});

describe('getPackagesWithInfo', () => {
    test('includes version and url', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                pins: [
                    {
                        identity: 'firebase',
                        location: 'https://github.com/firebase/firebase-ios-sdk',
                        state: { version: '12.0.0' }
                    }
                ]
            })
        );

        const result = getPackagesWithInfo('Package.resolved');
        const info = result.get('firebase');

        expect(info?.version).toBe('12.0.0');
        expect(info?.url).toBe('https://github.com/firebase/firebase-ios-sdk');
    });

    test('falls back to branch for version', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({
                pins: [{ identity: 'pkg', location: 'https://github.com/org/repo', state: { branch: 'main' } }]
            })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('pkg')?.version).toBe('main');
    });

    test('returns empty map for empty pins', () => {
        mockReadRegularText.mockReturnValue(JSON.stringify({ pins: [] }));

        expect(getPackagesWithInfo('Package.resolved').size).toBe(0);
    });

    test('uses empty string when location is missing', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({ pins: [{ identity: 'pkg', state: { version: '1.0.0' } }] })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('pkg')?.url).toBe('');
    });

    test('returns empty string version when state has no version branch or revision', () => {
        mockReadRegularText.mockReturnValue(
            JSON.stringify({ pins: [{ identity: 'pkg', location: 'https://github.com/org/pkg', state: {} }] })
        );

        const result = getPackagesWithInfo('Package.resolved');

        expect(result.get('pkg')?.version).toBe('');
    });
});

describe('comparePackages', () => {
    test('no changes returns empty results', () => {
        const before = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);
        const after = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);

        const { removed, added, updated } = comparePackages(before, after);

        expect(removed).toHaveLength(0);
        expect(added).toHaveLength(0);
        expect(updated).toHaveLength(0);
    });

    test('detects removed package', () => {
        const before = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);
        const after = new Map([['firebase', makeInfo('11.0.0')]]);

        const { removed } = comparePackages(before, after);

        expect(removed).toEqual(['jwt']);
    });

    test('detects added package', () => {
        const before = new Map([['firebase', makeInfo('11.0.0')]]);
        const after = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);

        const { added } = comparePackages(before, after);

        expect(added).toEqual(['jwt']);
    });

    test('detects updated package version', () => {
        const before = new Map([['firebase', makeInfo('11.0.0')]]);
        const after = new Map([['firebase', makeInfo('11.1.0')]]);

        const { updated } = comparePackages(before, after);

        expect(updated).toEqual(['firebase']);
    });

    test('detects multiple changes at once', () => {
        const before = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')],
            ['adjust', makeInfo('5.5.0')]
        ]);
        const after = new Map([
            ['firebase', makeInfo('11.1.0')],
            ['snapshot-testing', makeInfo('1.18.9')],
            ['adjust', makeInfo('5.5.0')]
        ]);

        const { removed, added, updated } = comparePackages(before, after);

        expect(removed).toEqual(['jwt']);
        expect(added).toEqual(['snapshot-testing']);
        expect(updated).toEqual(['firebase']);
    });

    test('handles empty before', () => {
        const before = new Map<string, PackageInfo>();
        const after = new Map([['firebase', makeInfo('11.0.0')]]);

        const { removed, added, updated } = comparePackages(before, after);

        expect(removed).toHaveLength(0);
        expect(added).toEqual(['firebase']);
        expect(updated).toHaveLength(0);
    });

    test('handles empty after', () => {
        const before = new Map([['firebase', makeInfo('11.0.0')]]);
        const after = new Map<string, PackageInfo>();

        const { removed, added, updated } = comparePackages(before, after);

        expect(removed).toEqual(['firebase']);
        expect(added).toHaveLength(0);
        expect(updated).toHaveLength(0);
    });
});

describe('generateHtmlReport', () => {
    test('contains all package names', () => {
        const beforeInfo = new Map([['firebase', makeInfo('11.0.0')]]);
        const afterInfo = new Map([['firebase', makeInfo('12.0.0')]]);

        const html = generateHtmlReport(beforeInfo, afterInfo, { removed: [], added: [], updated: ['firebase'] });

        expect(html).toContain('firebase');
        expect(html).toContain('11.0.0');
        expect(html).toContain('12.0.0');
    });

    test('renders the version arrow as real markup, not escaped text', () => {
        const beforeInfo = new Map([['firebase', makeInfo('10.29.0')]]);
        const afterInfo = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(beforeInfo, afterInfo, { removed: [], added: [], updated: ['firebase'] });

        expect(html).toContain('10.29.0<span class="version-arrow">→</span>11.0.0');
        expect(html).not.toContain('&lt;span');
    });

    test('marks updated packages with updated row class', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: ['firebase'] });

        expect(html).toContain('class="updated"');
        expect(html).toContain('⬆ updated');
    });

    test('marks added packages', () => {
        const afterInfo = new Map([['jwt', makeInfo('3.0.0')]]);

        const html = generateHtmlReport(new Map(), afterInfo, { removed: [], added: ['jwt'], updated: [] });

        expect(html).toContain('class="added"');
        expect(html).toContain('✨ added');
    });

    test('marks removed packages', () => {
        const beforeInfo = new Map([['old-pkg', makeInfo('1.0.0')]]);

        const html = generateHtmlReport(beforeInfo, new Map(), { removed: ['old-pkg'], added: [], updated: [] });

        expect(html).toContain('class="removed"');
        expect(html).toContain('🗑 removed');
    });

    test('labels development packages with Development badge', () => {
        const info = new Map([
            ['swiftlintplugins', makeInfo('0.63.0')],
            ['firebase', makeInfo('12.0.0')]
        ]);
        const devPackages = new Set(['swiftlintplugins']);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] }, devPackages);

        expect(html).toContain('🛠 Development');
        expect(html).toContain('📦 App');
    });

    test('labels all packages as App when no dev packages provided', () => {
        const info = new Map([['firebase', makeInfo('12.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).toContain('📦 App');
        expect(html).not.toContain('🛠 Development');
    });

    test('renders repository URL as link', () => {
        const info = new Map([['firebase', makeInfo('12.0.0', 'https://github.com/firebase/firebase-ios-sdk')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).toContain('href="https://github.com/firebase/firebase-ios-sdk"');
    });

    test('adds rel=noopener noreferrer to repository links', () => {
        const info = new Map([['firebase', makeInfo('12.0.0', 'https://github.com/firebase/firebase-ios-sdk')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).toContain('rel="noopener noreferrer"');
    });

    test('does not render a javascript: URL as a clickable link', () => {
        const info = new Map([['evil-pkg', makeInfo('1.0.0', 'javascript:alert(document.cookie)')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).not.toContain('href="javascript:');
        expect(html).toContain('evil-pkg');
    });

    test('renders package name as plain text when url is empty', () => {
        const info = new Map([['no-url-pkg', makeInfo('1.0.0', '')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).toContain('no-url-pkg');
        expect(html).not.toContain('href=');
    });

    test('includes summary counts in meta section', () => {
        const info = new Map([['firebase', makeInfo('12.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: ['firebase'] });

        expect(html).toContain('⬆ Updated: 1');
    });

    test('produces valid HTML structure', () => {
        const html = generateHtmlReport(new Map(), new Map(), { removed: [], added: [], updated: [] });

        expect(html).toContain('<!DOCTYPE html>');
        expect(html).toContain('<table>');
        expect(html).toContain('</table>');
    });

    test('includes a Latest available column header', () => {
        const html = generateHtmlReport(new Map(), new Map(), { removed: [], added: [], updated: [] });

        expect(html).toContain('<th>Latest available</th>');
    });

    test('renders the highest available version when provided', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);
        const latest = new Map([['firebase', '12.5.0']]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] }, new Set(), latest);

        expect(html).toContain('12.5.0');
    });

    test('renders a dash when the latest version is unknown', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).toContain('—');
    });

    test('renders the dependency graph offline when relationships are provided', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] }, new Set(), new Map(), {
            direct: new Set(['firebase']),
            edges: new Map()
        });

        expect(html).toContain('Dependency graph');
        expect(html).toContain('<span class="node direct">firebase 11.0.0</span>');
        expect(html).toContain('Inferred from selected project files');
        expect(html).not.toContain('<script');
    });

    test('omits the dependency graph section when no graph is provided', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] });

        expect(html).not.toContain('Dependency graph');
    });

    test('HTML-escapes graph labels', () => {
        const info = new Map([['a<b & c', makeInfo('1.0.0')]]);
        const html = generateHtmlReport(info, info, { removed: [], added: [], updated: [] }, new Set(), new Map(), {
            direct: new Set(),
            edges: new Map()
        });

        expect(html).toContain('<span class="node">a&lt;b &amp; c 1.0.0</span>');
        expect(html).not.toContain('a<b & c');
    });
});

describe('selectLatestStableVersion', () => {
    test('returns the highest stable version', () => {
        expect(selectLatestStableVersion(['1.0.0', '1.2.0', '1.1.5'])).toBe('1.2.0');
    });

    test('strips a leading v prefix', () => {
        expect(selectLatestStableVersion(['v2.0.0', 'v1.0.0'])).toBe('2.0.0');
    });

    test('ignores pre-release and non-semver tags', () => {
        expect(selectLatestStableVersion(['1.0.0', '2.0.0-beta', 'nightly', '1.5.0'])).toBe('1.5.0');
    });

    test('compares numerically rather than lexicographically', () => {
        expect(selectLatestStableVersion(['9.0.0', '10.0.0'])).toBe('10.0.0');
    });

    test('returns empty string when no stable version exists', () => {
        expect(selectLatestStableVersion(['main', '1.0.0-rc1'])).toBe('');
    });

    test('keeps the current best when an equal version is encountered', () => {
        expect(selectLatestStableVersion(['1.2.0', '1.2.0'])).toBe('1.2.0');
    });
});

describe('generateSbom', () => {
    test('produces valid CycloneDX JSON', () => {
        const info = new Map([
            ['firebase', { version: '12.0.0', url: 'https://github.com/firebase/firebase-ios-sdk' }]
        ]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.bomFormat).toBe('CycloneDX');
        expect(sbom.specVersion).toBe('1.6');
        expect(sbom.components).toHaveLength(1);
    });

    test('sets scope required for app packages', () => {
        const info = new Map([
            ['firebase', { version: '12.0.0', url: 'https://github.com/firebase/firebase-ios-sdk' }]
        ]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].scope).toBe('required');
    });

    test('sets scope excluded for development packages', () => {
        const info = new Map([
            ['firebase', { version: '12.0.0', url: 'https://github.com/firebase/sdk' }],
            ['swiftlintplugins', { version: '0.63.0', url: 'https://github.com/SimplyDanny/SwiftLintPlugins' }]
        ]);
        const devPackages = new Set(['swiftlintplugins']);

        const sbom = JSON.parse(generateSbom(info, devPackages));
        expect(sbom.components).toMatchObject([
            { name: 'sdk', scope: 'required' },
            { name: 'SwiftLintPlugins', scope: 'excluded' }
        ]);
    });

    test('uses the repository coordinate for Swift PURL and CycloneDX group/name', () => {
        const info = new Map([
            ['swiftpm-identity', { version: '12.0.0', url: 'https://github.com/Example/Repository.git' }]
        ]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0]).toMatchObject({
            group: 'github.com/Example',
            name: 'Repository',
            purl: 'pkg:swift/github.com/Example/Repository@12.0.0'
        });
    });

    test('includes vcs externalReference for packages with url', () => {
        const info = new Map([['firebase', { version: '12.0.0', url: 'https://github.com/firebase/sdk' }]]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].externalReferences).toEqual([
            { type: 'vcs', url: 'https://github.com/firebase/sdk' }
        ]);
    });

    test('includes serialNumber as urn:uuid', () => {
        const sbom = JSON.parse(generateSbom(new Map()));

        expect(sbom.serialNumber).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    });

    test('returns empty components for empty map', () => {
        const sbom = JSON.parse(generateSbom(new Map()));

        expect(sbom.components).toHaveLength(0);
    });

    test('omits externalReferences when url is empty', () => {
        const info = new Map([['no-url-pkg', { version: '1.0.0', url: '' }]]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].externalReferences).toBeUndefined();
    });

    test('keeps the VCS reference without inventing a Swift PURL for a root repository', () => {
        const info = new Map([['mypkg', { version: '2.0.0', url: 'https://example.com/mypkg' }]]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].purl).toBeUndefined();
        expect(sbom.components[0].externalReferences).toEqual([{ type: 'vcs', url: 'https://example.com/mypkg' }]);
    });

    test('builds a namespaced purl from an scp-style git URL', () => {
        const info = new Map([['mypkg', { version: '1.0.0', url: 'git@github.com:org/mypkg.git' }]]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].purl).toBe('pkg:swift/github.com/org/mypkg@1.0.0');
    });

    test('omits the trailing @ when the version is empty', () => {
        const info = new Map([['mypkg', { version: '', url: 'https://github.com/org/mypkg' }]]);

        const sbom = JSON.parse(generateSbom(info));

        expect(sbom.components[0].purl).toBe('pkg:swift/github.com/org/mypkg');
    });

    test('reports the package version as the tool version without reading a lockfile', () => {
        const sbom = JSON.parse(generateSbom(new Map()));

        expect(sbom.metadata.tools[0].version).toBe(packageVersion);
        expect(mockReadRegularText).not.toHaveBeenCalled();
    });
});
