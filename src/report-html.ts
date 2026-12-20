import type { ComparedPin, CompareResult, PackageInfo } from './packages.js';
import type { PackageCheck } from './report-git.js';
import type { ReleaseReport } from './requirement-preview.js';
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

function typeBadge(identity: string, devPackages: Set<string>): string {
    return devPackages.has(identity)
        ? '<span class="badge badge-dev">🛠 Development</span>'
        : '<span class="badge badge-app">📦 App</span>';
}

function changeBadge(status: ComparedPin['status']): string {
    switch (status) {
        case 'added':
            return '<span class="badge badge-added">✨ added</span>';
        case 'removed':
            return '<span class="badge badge-removed">🗑 removed</span>';
        case 'updated':
            return '<span class="badge badge-updated">⬆ updated</span>';
        case 'unchanged':
            return '';
    }
}

function rowClass(status: ComparedPin['status']): string {
    return status === 'unchanged' ? '' : ` class="${status}"`;
}

function versionCell(pin: ComparedPin): string {
    if (pin.status === 'updated' && pin.before.version !== pin.after.version) {
        const before = escapeHtml(pin.before.version || '—');
        const after = escapeHtml(pin.after.version || '—');
        return `${before}<span class="version-arrow">→</span>${after}`;
    }
    return escapeHtml((pin.after ?? pin.before).version);
}

function latestCell(version: string | undefined): string {
    return version ? `<code>${escapeHtml(version)}</code>` : '—';
}

function checkCell(result: PackageCheck): string {
    if (result.status === 'skipped') return `Skipped: ${escapeHtml(result.reason)}`;
    return result.status === 'newer' ? 'Newer tag available' : 'No newer tag';
}

function urlCell(identity: string, currentUrl: string | undefined): string {
    const url = currentUrl && redactRepositoryUrl(parseRepositoryUrl(currentUrl));
    if (!url || !/^https?:\/\//.test(url)) return escapeHtml(identity);
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(identity)}</a>`;
}

function renderGraph(graph: DependencyGraph, packages: ReadonlyMap<string, PackageInfo>): string {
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

interface HtmlReportOptions {
    declarationsComplete?: boolean;
    summary?: string;
    check?: ReleaseReport;
}

function reportStatus(compare: CompareResult, { summary, check }: HtmlReportOptions): string {
    if (summary) return `<span>${escapeHtml(summary)}. Updates were not checked.</span>`;
    if (check) {
        const notice = check.preview ? 'Xcode resolution was not run.' : 'Project compatibility was not checked.';
        return `<span>Checked ${check.latest.size} of ${check.packages.size} packages for newer stable tags. ${notice}</span>`;
    }
    const { added, removed, updated } = compare.counts;
    return `<span>✨ Added: ${added}</span>
  <span>🗑 Removed: ${removed}</span>
  <span>⬆ Updated: ${updated}</span>`;
}

export function generateHtmlReport(
    compare: CompareResult,
    devPackages: Set<string> = new Set(),
    latest?: ReadonlyMap<string, string>,
    graph?: DependencyGraph,
    options: HtmlReportOptions = {}
): string {
    const { summary, check } = options;
    const tags = check?.latest ?? latest;
    const preview = check?.preview;
    const rows = [...compare.packages.keys()]
        .sort()
        .map((identity) => {
            const pin = compare.packages.get(identity)!;
            const status = check ? checkCell(check.packages.get(identity)!) : changeBadge(pin.status);
            const proposal = preview?.entries
                ? (preview.entries.get(identity) ?? 'Managed by the resolver')
                : 'Incomplete project requirements';

            return [
                `<tr${rowClass(pin.status)}>`,
                `  <td>${urlCell(identity, pin.after?.url)}</td>`,
                `  <td><code>${versionCell(pin)}</code></td>`,
                summary ? '' : `  <td>${latestCell(tags?.get(identity))}</td>`,
                `  <td>${typeBadge(identity, devPackages)}</td>`,
                summary ? '' : `  <td>${status}</td>`,
                preview ? `  <td>${escapeHtml(proposal)}</td>` : '',
                `</tr>`
            ].join('\n');
        })
        .join('\n');

    const total = compare.packages.size;
    const generated = new Date().toUTCString();

    const graphSection = graph ? renderGraph(graph, compare.current) : '';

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
${options.declarationsComplete === false ? '<p>Some project requirements could not be read or matched to a single resolved package. The table still lists the lockfile entries.</p>' : ''}
<div class="meta">
  <span>📦 Total: ${total}</span>
  ${reportStatus(compare, options)}
  <span>🕒 ${escapeHtml(generated)}</span>
</div>
<table>
<thead>
  <tr>
    <th>Package</th>
    <th>Version</th>
    ${summary ? '' : '<th>Latest available</th>'}
    <th>Type</th>
    ${summary ? '' : `<th>${check ? 'Release check' : 'Change'}</th>`}
    ${preview ? `<th>Requirement preview (${preview.strategy})</th>` : ''}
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
