import { randomUUID } from 'crypto';
import { version as packageVersion } from '../package.json';
import type { PackageInfo } from './packages.js';
import { parseRepositoryUrl, redactRepositoryUrl } from './repository-url.js';
import { swiftCoordinates } from './swift-purl.js';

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
