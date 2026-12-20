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

        expect(result.get('firebase')).toMatchObject({ version: '11.0.0', url: 'https://github.com/firebase/sdk' });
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
        expect(comparePackages(before, after).packages.get('some-package')).toMatchObject({
            status: 'updated',
            reasons: ['revision']
        });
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
    test('keeps stable pins without counting them as changes', () => {
        const before = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);
        const after = new Map([
            ['firebase', makeInfo('11.0.0')],
            ['jwt', makeInfo('3.3.0')]
        ]);

        const diff = comparePackages(before, after);
        expect(diff.counts).toEqual({ removed: 0, added: 0, updated: 0 });
        expect(diff.changeCount).toBe(0);
        expect(diff.packages.size).toBe(2);
        expect(diff.packages.get('jwt')).toMatchObject({ status: 'unchanged', reasons: [] });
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

        const diff = comparePackages(before, after);
        expect(diff.counts).toEqual({ removed: 1, added: 1, updated: 1 });
        expect(diff.changeCount).toBe(3);
        expect(diff.packages.get('jwt')).toEqual({ status: 'removed', before: before.get('jwt') });
        expect(diff.packages.get('snapshot-testing')).toEqual({
            status: 'added',
            after: after.get('snapshot-testing')
        });
        expect(diff.packages.get('firebase')).toEqual({
            status: 'updated',
            before: before.get('firebase'),
            after: after.get('firebase'),
            reasons: ['version']
        });
        expect(diff.packages.get('adjust')?.status).toBe('unchanged');
    });

    test('handles empty before', () => {
        const before = new Map<string, PackageInfo>();
        const after = new Map([['firebase', makeInfo('11.0.0')]]);

        const diff = comparePackages(before, after);
        expect(diff.counts).toEqual({ removed: 0, added: 1, updated: 0 });
        expect(diff.packages.get('firebase')?.status).toBe('added');
    });

    test('handles empty after', () => {
        const before = new Map([['firebase', makeInfo('11.0.0')]]);
        const after = new Map<string, PackageInfo>();

        const diff = comparePackages(before, after);
        expect(diff.counts).toEqual({ removed: 1, added: 0, updated: 0 });
        expect(diff.packages.get('firebase')?.status).toBe('removed');
    });
});

describe('generateHtmlReport', () => {
    test('renders changed and stable pins with their versions, links, classifications and counts', () => {
        const url = 'https://github.com/firebase/firebase-ios-sdk';
        const before = new Map([
            ['firebase', makeInfo('11.0.0', url)],
            ['legacy', makeInfo('3.0.0')],
            ['stable', makeInfo('4.0.0')]
        ]);
        const after = new Map([
            ['firebase', makeInfo('12.0.0', url)],
            ['snapshot-testing', makeInfo('1.18.9')],
            ['stable', makeInfo('4.0.0')]
        ]);
        const html = generateHtmlReport(
            comparePackages(before, after),
            new Set(['snapshot-testing']),
            new Map([['firebase', '12.5.0']])
        );
        const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/g) ?? [];
        const firebase = rows.find((row) => row.includes('>firebase</a>'));
        const legacy = rows.find((row) => row.includes('>legacy</td>'));
        const snapshot = rows.find((row) => row.includes('>snapshot-testing</a>'));
        const stable = rows.find((row) => row.includes('>stable</a>'));

        expect(html).toMatch(/^<!DOCTYPE html>/);
        expect(html).toContain('<th>Latest available</th>');
        expect(html).toContain('📦 Total: 4');
        expect(html).toContain('✨ Added: 1');
        expect(html).toContain('🗑 Removed: 1');
        expect(html).toContain('⬆ Updated: 1');
        expect(firebase).toContain(`href="${url}" target="_blank" rel="noopener noreferrer"`);
        expect(firebase).toContain('11.0.0<span class="version-arrow">→</span>12.0.0');
        expect(firebase).toContain('<td><code>12.5.0</code></td>');
        expect(firebase).toContain('<tr class="updated">');
        expect(firebase).toContain('⬆ updated');
        expect(firebase).toContain('📦 App');
        expect(legacy).toContain('<tr class="removed">');
        expect(legacy).toContain('<td><code>3.0.0</code></td>');
        expect(legacy).toContain('🗑 removed');
        expect(snapshot).toContain('<tr class="added">');
        expect(snapshot).toContain('✨ added');
        expect(snapshot).toContain('🛠 Development');
        expect(stable).toMatch(/^<tr>/);
        expect(stable).toContain('<td>—</td>');
        expect(stable).toContain('<td></td>');
    });

    test('marks a changed revision with the same visible version without an arrow', () => {
        const packageInfo = makeInfo('11.0.0');
        const before = new Map([['firebase', { ...packageInfo, state: { revision: 'previous' } }]]);
        const after = new Map([['firebase', { ...packageInfo, state: { revision: 'current' } }]]);

        const html = generateHtmlReport(comparePackages(before, after));

        expect(html).toContain('⬆ updated');
        expect(html).toContain('<td><code>11.0.0</code></td>');
        expect(html).not.toContain('class="version-arrow"');
        expect(html).not.toContain('🛠 Development');
    });

    test('does not render a javascript: URL as a clickable link', () => {
        const info = new Map([['evil-pkg', makeInfo('1.0.0', 'javascript:alert(document.cookie)')]]);

        const html = generateHtmlReport(comparePackages(info, info));

        expect(html).not.toContain('href="javascript:');
        expect(html).toContain('evil-pkg');
    });

    test('renders package name as plain text when url is empty', () => {
        const info = new Map([['no-url-pkg', makeInfo('1.0.0', '')]]);

        const html = generateHtmlReport(comparePackages(info, info));

        expect(html).toContain('no-url-pkg');
        expect(html).not.toContain('href=');
    });

    test('renders the dependency graph offline when relationships are provided', () => {
        const info = new Map([['firebase', makeInfo('11.0.0')]]);

        const html = generateHtmlReport(comparePackages(info, info), new Set(), new Map(), {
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

        const html = generateHtmlReport(comparePackages(info, info));

        expect(html).not.toContain('Dependency graph');
    });

    test('HTML-escapes graph labels', () => {
        const info = new Map([['a<b & c', makeInfo('')]]);
        const html = generateHtmlReport(comparePackages(info, info), new Set(), new Map(), {
            direct: new Set(),
            edges: new Map([['a<b & c', ['missing']]])
        });

        expect(html).toContain('<span class="node">a&lt;b &amp; c</span>');
        expect(html).not.toContain('aria-label="depends on"');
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
});

describe('generateSbom', () => {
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
            purl: 'pkg:swift/github.com/Example/Repository@12.0.0',
            externalReferences: [{ type: 'vcs', url: 'https://github.com/Example/Repository.git' }]
        });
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

    test('describes an empty CycloneDX 1.6 inventory and identifies the reporting tool', () => {
        const sbom = JSON.parse(generateSbom(new Map()));

        expect(sbom).toMatchObject({
            bomFormat: 'CycloneDX',
            specVersion: '1.6',
            version: 1,
            components: [],
            metadata: {
                timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
                tools: [{ name: 'xcode-packages-update', version: packageVersion }]
            }
        });
        expect(sbom.serialNumber).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    });
});
