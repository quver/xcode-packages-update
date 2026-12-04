import { randomUUID } from 'crypto';
import path from 'path';
import { readRegularText } from './safe-files.js';
import type { DependencyGraph } from './report-graph.js';

export interface PackageInfo {
    /** Human-readable version, branch, or abbreviated commit used in reports. */
    version: string;
    url: string;
    state?: ResolvedState;
    kind?: string;
}

interface ResolvedState {
    version?: string;
    branch?: string;
    revision?: string;
}

const MAX_LOCKFILE_BYTES = 16 * 1024 * 1024;
const MAX_PINS = 10_000;
const MAX_PIN_FIELD_LENGTH = 8_192;
const INVALID_LOCKFILE = 'Package.resolved has an unsupported or invalid format.';

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pinString(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.length > MAX_PIN_FIELD_LENGTH) throw new Error(INVALID_LOCKFILE);
    return value;
}

function parseResolved(filePath: string): { pins: unknown[]; legacy: boolean } {
    let content: string;
    try {
        content = readRegularText(filePath, MAX_LOCKFILE_BYTES);
    } catch {
        throw new Error('Unable to read Package.resolved as a bounded regular file.');
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        throw new Error(INVALID_LOCKFILE);
    }
    if (!isRecord(parsed)) throw new Error(INVALID_LOCKFILE);

    // Older input may omit the schema version. Accept it only with an unambiguous layout.
    const schema = parsed.version;
    if ((schema === 1 || schema === undefined) && !('pins' in parsed) && isRecord(parsed.object)) {
        if (Array.isArray(parsed.object.pins)) return { pins: parsed.object.pins, legacy: true };
    }
    if ((schema === 2 || schema === 3 || schema === undefined) && !('object' in parsed)) {
        if (Array.isArray(parsed.pins)) return { pins: parsed.pins, legacy: false };
    }
    throw new Error(INVALID_LOCKFILE);
}

function resolveVersion(state: ResolvedState): string {
    if (state.version) return state.version;
    if (state.branch) {
        return state.revision ? `${state.branch}+${state.revision.slice(0, 7)}` : state.branch;
    }
    return state.revision ?? '';
}

export function getPackagesWithInfo(filePath: string): Map<string, PackageInfo> {
    const { pins, legacy } = parseResolved(filePath);
    if (pins.length > MAX_PINS) throw new Error('Package.resolved exceeds the supported number of pins.');
    const packages = new Map<string, PackageInfo>();
    for (const pin of pins) {
        if (!isRecord(pin)) throw new Error(INVALID_LOCKFILE);
        if (pin.state !== undefined && pin.state !== null && !isRecord(pin.state)) throw new Error(INVALID_LOCKFILE);
        const url = pinString(legacy ? pin.repositoryURL : pin.location) ?? '';
        const identity = legacy
            ? (identityFromLegacyUrl(url) ?? pinString(pin.package)?.toLowerCase())
            : pinString(pin.identity)?.toLowerCase();
        if (!identity || packages.has(identity)) throw new Error(INVALID_LOCKFILE);

        const state = {
            version: pinString(pin.state?.version),
            branch: pinString(pin.state?.branch),
            revision: pinString(pin.state?.revision)
        };
        const kind = legacy
            ? path.isAbsolute(url)
                ? 'localSourceControl'
                : 'remoteSourceControl'
            : pinString(pin.kind);
        packages.set(identity, { version: resolveVersion(state), url, state, kind });
    }
    return packages;
}

/** Projects the package map to identity and display version. */
export function toVersionMap(info: Map<string, PackageInfo>): Map<string, string> {
    return new Map([...info].map(([identity, { version }]) => [identity, version]));
}

export interface CompareResult {
    removed: string[];
    added: string[];
    updated: string[];
}

function samePin(before: string | PackageInfo, after: string | PackageInfo): boolean {
    if (typeof before === 'string' || typeof after === 'string') return before === after;
    return (
        before.url === after.url &&
        before.kind === after.kind &&
        (before.state?.version ?? before.version) === (after.state?.version ?? after.version) &&
        before.state?.branch === after.state?.branch &&
        before.state?.revision === after.state?.revision
    );
}

export function comparePackages(
    before: ReadonlyMap<string, string | PackageInfo>,
    after: ReadonlyMap<string, string | PackageInfo>
): CompareResult {
    const removed = [...before.keys()].filter((k) => !after.has(k));
    const added: string[] = [];
    const updated: string[] = [];
    for (const [identity, current] of after) {
        const previous = before.get(identity);
        if (previous === undefined) added.push(identity);
        else if (!samePin(previous, current)) updated.push(identity);
    }
    return { removed, added, updated };
}

function identityFromLegacyUrl(url: string): string | undefined {
    const repositoryPath = parseRepositoryUrl(url)?.pathname ?? (path.isAbsolute(url) ? url : undefined);
    if (repositoryPath) return path.basename(normalizeRepositoryPath(repositoryPath)).toLowerCase() || undefined;
}

// ─── HTML report ─────────────────────────────────────────────────────────────

const HTML_STYLES = `
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 2rem; color: #1d1d1f; }
  h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
  .meta { font-size: 0.875rem; color: #6e6e73; margin-bottom: 1.5rem; }
  .meta span { margin-right: 1.5rem; }
  table { border-collapse: collapse; width: 100%; font-size: 0.9rem; }
  th { background: #f5f5f7; text-align: left; padding: 10px 12px; border-bottom: 2px solid #d1d1d6; }
  td { padding: 9px 12px; border-bottom: 1px solid #e5e5ea; vertical-align: middle; }
  tr:hover td { background: #f9f9f9; }
  tr.added td { background: #e6f9ec; }
  tr.removed td { background: #fde8e8; text-decoration: line-through; color: #6e6e73; }
  tr.updated td { background: #fff8e6; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 0.78rem; font-weight: 500; }
  .badge-app { background: #e3f2fd; color: #1565c0; }
  .badge-dev { background: #f3e5f5; color: #7b1fa2; }
  .badge-added { background: #e6f9ec; color: #2e7d32; }
  .badge-removed { background: #fde8e8; color: #c62828; }
  .badge-updated { background: #fff8e6; color: #e65100; }
  a { color: #0071e3; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .version-arrow { color: #6e6e73; margin: 0 4px; }
  h2 { font-size: 1.2rem; margin-top: 2.5rem; margin-bottom: 0.25rem; }
  .graph-legend { font-size: 0.8rem; color: #6e6e73; margin-bottom: 0.75rem; }
  .graph { padding: 0; list-style: none; }
  .graph li { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem; margin-bottom: 0.5rem; }
  .graph .node { background: #f5f5f7; border-radius: 0.3rem; padding: 0.2rem 0.5rem; overflow-wrap: anywhere; }
  .graph .direct { background: #e3f2fd; color: #1565c0; }
`.trim();

type ChangeKind = 'added' | 'removed' | 'updated';

/** Builds an identity → change-kind lookup once, replacing repeated Array.includes scans per row. */
function classifyChanges(compare: CompareResult): Map<string, ChangeKind> {
    const kinds = new Map<string, ChangeKind>();
    for (const identity of compare.added) kinds.set(identity, 'added');
    for (const identity of compare.removed) kinds.set(identity, 'removed');
    for (const identity of compare.updated) kinds.set(identity, 'updated');
    return kinds;
}

function typeBadge(identity: string, devPackages: Set<string>): string {
    return devPackages.has(identity)
        ? '<span class="badge badge-dev">🛠 Development</span>'
        : '<span class="badge badge-app">📦 App</span>';
}

function changeBadge(kind: ChangeKind | undefined): string {
    switch (kind) {
        case 'added':
            return '<span class="badge badge-added">✨ added</span>';
        case 'removed':
            return '<span class="badge badge-removed">🗑 removed</span>';
        case 'updated':
            return '<span class="badge badge-updated">⬆ updated</span>';
        default:
            return '';
    }
}

function rowClass(kind: ChangeKind | undefined): string {
    return kind ? ` class="${kind}"` : '';
}

function versionCell(
    identity: string,
    beforeInfo: Map<string, PackageInfo>,
    afterInfo: Map<string, PackageInfo>,
    kind: ChangeKind | undefined
): string {
    const beforeVersion = beforeInfo.get(identity)?.version ?? '';
    const afterVersion = afterInfo.get(identity)?.version ?? '';

    if (kind === 'updated' && beforeVersion && afterVersion && beforeVersion !== afterVersion) {
        return `${escapeHtml(beforeVersion)}<span class="version-arrow">→</span>${escapeHtml(afterVersion)}`;
    }
    return escapeHtml(afterVersion || beforeVersion);
}

function latestCell(identity: string, latest: Map<string, string>): string {
    const version = latest.get(identity);
    return version ? `<code>${escapeHtml(version)}</code>` : '—';
}

function urlCell(identity: string, currentUrl: string | undefined): string {
    const url = currentUrl && shareableRepositoryUrl(currentUrl);
    if (!url || !/^https?:\/\//.test(url)) return escapeHtml(identity);
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(identity)}</a>`;
}

function renderGraph(graph: DependencyGraph, packages: Map<string, PackageInfo>): string {
    function node(identity: string): string {
        const direct = graph.direct.has(identity);
        const version = packages.get(identity)?.version;
        const label = version ? `${identity} ${version}` : identity;
        // A node can appear on many edges. Keep labels short in the graph and complete in the table.
        const shortLabel = label.length > 160 ? `${label.slice(0, 157)}…` : label;
        return `<span class="node${direct ? ' direct' : ''}">${escapeHtml(shortLabel)}</span>`;
    }

    const rows = [...packages.keys()].sort().map((identity) => {
        const children = (graph.edges.get(identity) ?? []).filter((child) => packages.has(child));
        return `<li>${node(identity)}${children.length ? ` <span aria-label="depends on">→</span> ${children.map(node).join(' ')}` : ''}</li>`;
    });
    return `<h2>Dependency graph</h2>
<p class="graph-legend">Inferred from selected project files and compatible checkout manifests. Blue nodes have a matching direct reference. Missing links and highlights indicate unknown relationships. Full package names and versions are listed above.</p>
<ul class="graph">
${rows.join('\n')}
</ul>`;
}

export function generateHtmlReport(
    beforeInfo: Map<string, PackageInfo>,
    afterInfo: Map<string, PackageInfo>,
    compare: CompareResult,
    devPackages: Set<string> = new Set(),
    latest: Map<string, string> = new Map(),
    graph?: DependencyGraph
): string {
    const allIdentities = [...new Set([...beforeInfo.keys(), ...afterInfo.keys()])].sort();
    const changes = classifyChanges(compare);

    const rows = allIdentities
        .map((identity) => {
            const kind = changes.get(identity);

            return [
                `<tr${rowClass(kind)}>`,
                `  <td>${urlCell(identity, afterInfo.get(identity)?.url)}</td>`,
                `  <td><code>${versionCell(identity, beforeInfo, afterInfo, kind)}</code></td>`,
                `  <td>${latestCell(identity, latest)}</td>`,
                `  <td>${typeBadge(identity, devPackages)}</td>`,
                `  <td>${changeBadge(kind)}</td>`,
                `</tr>`
            ].join('\n');
        })
        .join('\n');

    const total = allIdentities.length;
    const added = compare.added.length;
    const removed = compare.removed.length;
    const updated = compare.updated.length;
    const generated = new Date().toUTCString();

    const graphSection = graph ? renderGraph(graph, afterInfo) : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Swift Package Dependencies</title>
<style>${HTML_STYLES}</style>
</head>
<body>
<h1>Swift Package Dependencies</h1>
<div class="meta">
  <span>📦 Total: ${total}</span>
  <span>✨ Added: ${added}</span>
  <span>🗑 Removed: ${removed}</span>
  <span>⬆ Updated: ${updated}</span>
  <span>🕒 ${escapeHtml(generated)}</span>
</div>
<table>
<thead>
  <tr>
    <th>Package</th>
    <th>Version</th>
    <th>Latest available</th>
    <th>Type</th>
    <th>Change</th>
  </tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
${graphSection}
</body>
</html>`;
}

function escapeHtml(str: string): string {
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── CycloneDX SBOM ──────────────────────────────────────────────────────────

// Replaced with a literal version string by esbuild's --define at build time (see package.json)
// and by the matching `define` in vitest.config.ts under test.
declare const __PACKAGE_VERSION__: string;

/** Parses a remote Git location for artifact presentation and graph matching. */
function parseRepositoryUrl(location: string): URL | undefined {
    if (/[\p{Cc}]/u.test(location)) return undefined;
    const scp = /^([\w.-]+)@([\w.-]+|\[[0-9a-f:]+\]):([^?#]+)$/i.exec(location);
    const url = scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3].replace(/^\//, '')}` : location;
    if (!/^(?:https?|ssh|git):\/\//i.test(url)) return undefined;
    try {
        const parsed = new URL(url);
        return parsed.hostname ? parsed : undefined;
    } catch {
        return undefined;
    }
}

/** A repository URL suitable for including in shareable artifacts. */
export function shareableRepositoryUrl(location: string): string | undefined {
    const parsed = parseRepositoryUrl(location);
    if (!parsed) return undefined;
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.href;
}

function normalizeRepositoryPath(pathname: string): string {
    return pathname.replace(/\/+$/, '').replace(/\.git$/, '');
}

export function repositoryGraphKey(location: string): string | undefined {
    const parsed = parseRepositoryUrl(location);
    if (!parsed) return undefined;
    const authority = `${parsed.username ? `${parsed.username}@` : ''}${parsed.host.toLowerCase()}`;
    return `${parsed.protocol}//${authority}${normalizeRepositoryPath(parsed.pathname)}${parsed.search}${parsed.hash}`;
}

function encodePurlPart(part: string): string {
    return encodeURIComponent(part)
        .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
        .replace(/%3A/g, ':');
}

function buildPurl(version: string | undefined, url: string): string | undefined {
    const source = parseRepositoryUrl(url);
    // The Swift PURL namespace requires both a host and an owner. Keep endpoints
    // outside that format in the VCS reference rather than inventing a coordinate.
    if (!source || source.port || source.search || source.hash) return undefined;
    try {
        const repositoryPath = source.pathname.replace(/\/+$/, '').slice(1);
        const segments = repositoryPath.split('/').map(decodeURIComponent);
        if (segments.length < 2 || segments.some((segment) => !segment || segment.includes('/'))) return undefined;
        const name = segments.pop()!.replace(/\.git$/, '');
        if (!name) return undefined;

        const coordinate = [source.hostname.toLowerCase(), ...segments, name].map(encodePurlPart).join('/');
        return `pkg:swift/${coordinate}${version ? `@${encodePurlPart(version)}` : ''}`;
    } catch {
        return undefined;
    }
}

export function generateSbom(afterInfo: Map<string, PackageInfo>, devPackages: Set<string> = new Set()): string {
    const components = [...afterInfo.entries()].map(([identity, info]) => {
        const version = info.state ? info.state.version : info.version;
        const { branch, revision } = info.state ?? {};
        const url = shareableRepositoryUrl(info.url);
        return {
            type: 'library',
            name: identity,
            version: version || undefined,
            scope: devPackages.has(identity) ? 'excluded' : 'required',
            purl: info.kind === 'registry' ? undefined : buildPurl(version, info.url),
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
            tools: [{ name: 'xcode-packages-update', version: __PACKAGE_VERSION__ }]
        },
        components
    };

    return JSON.stringify(sbom, null, 2);
}
