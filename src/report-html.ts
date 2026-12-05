import type { CompareResult, PackageInfo } from './packages.js';
import type { DependencyGraph } from './report-graph.js';
import { parseRepositoryUrl, redactRepositoryUrl } from './repository-url.js';

const HTML_STYLES = `body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 2rem; color: #1d1d1f; }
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
  .graph .direct { background: #e3f2fd; color: #1565c0; }`;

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
    const url = currentUrl && redactRepositoryUrl(parseRepositoryUrl(currentUrl));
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
