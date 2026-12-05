import { randomUUID } from 'crypto';
import { version as packageVersion } from '../package.json';
import type { PackageInfo } from './packages.js';
import { parseRepositoryUrl, redactRepositoryUrl } from './repository-url.js';

function encodePurlPart(part: string): string {
    return encodeURIComponent(part)
        .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%3A/g, ':');
}

function swiftCoordinates(source: URL | undefined, version: string | undefined) {
    // The Swift PURL namespace requires both a host and an owner. Keep endpoints
    // outside that format in the VCS reference rather than inventing a coordinate.
    if (!source || source.port || source.search || source.hash) return undefined;
    try {
        const repositoryPath = source.pathname.replace(/\/+$/, '').slice(1);
        const segments = repositoryPath.split('/').map(decodeURIComponent);
        if (segments.length < 2 || segments.some((segment) => !segment || segment.includes('/'))) return undefined;
        const name = segments.pop()!.replace(/\.git$/, '');
        if (!name) return undefined;

        const namespace = [source.hostname.toLowerCase(), ...segments];
        const coordinate = [...namespace, name].map(encodePurlPart).join('/');
        return {
            group: namespace.join('/'),
            name,
            purl: `pkg:swift/${coordinate}${version ? `@${encodePurlPart(version)}` : ''}`
        };
    } catch {
        return undefined;
    }
}

export function generateSbom(afterInfo: Map<string, PackageInfo>, devPackages: Set<string> = new Set()): string {
    const components = [...afterInfo.entries()].map(([identity, info]) => {
        const version = info.state ? info.state.version : info.version;
        const { branch, revision } = info.state ?? {};
        const source = parseRepositoryUrl(info.url);
        const coordinates = info.kind === 'registry' ? undefined : swiftCoordinates(source, version);
        const url = redactRepositoryUrl(source);
        return {
            type: 'library',
            name: coordinates?.name ?? identity,
            group: coordinates?.group,
            version: version || undefined,
            scope: devPackages.has(identity) ? 'excluded' : 'required',
            purl: coordinates?.purl,
            ...(url ? { externalReferences: [{ type: 'vcs', url }] } : {}),
            ...(revision ? { pedigree: { commits: [{ uid: revision }] } } : {}),
            ...(branch ? { properties: [{ name: 'xcode-packages-update:swiftpm:branch', value: branch }] } : {})
        };
    });

    const sbom = {
        bomFormat: 'CycloneDX',
        specVersion: '1.6',
        serialNumber: `urn:uuid:${randomUUID()}`,
        version: 1,
        metadata: {
            timestamp: new Date().toISOString(),
            tools: [{ name: 'xcode-packages-update', version: packageVersion }]
        },
        components
    };

    return JSON.stringify(sbom, null, 2);
}
