import * as core from '@actions/core';
import * as exec from '@actions/exec';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import {
    comparePackages,
    getPackagesWithInfo,
    type ComparedPin,
    type CompareResult,
    type PackageInfo
} from './packages.js';
import { selectXcodeContainer } from './project-paths.js';
import { getLatestVersions } from './report-git.js';
import { buildDependencyGraph, detectDevPackages, scanSelectedProjects } from './report-graph.js';
import { generateHtmlReport } from './report-html.js';
import { generateSbom } from './report-sbom.js';
import { hasControlCharacters, isInside, safePath, statIfPresent, writeReport } from './safe-files.js';
import { createOwnedDirectory, existingOwnedDirectory, removeOwnedDirectory } from './temp-dir.js';

interface ReportOutput {
    input: string;
    root: string;
    file: string;
}

const COMMAND_FILE_VARIABLES = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'];

function reportOutput(input: string, workspace: string, runnerTemp?: string): ReportOutput | undefined {
    if (!input) return;
    const file = path.resolve(workspace, input);
    for (const root of runnerTemp ? [workspace, runnerTemp] : [workspace]) {
        const canonical = fs.realpathSync(root);
        const anchor = isInside(root, file) ? root : canonical;
        if (isInside(anchor, file)) {
            return { input, root: canonical, file: safePath(anchor, file, 'file', true) };
        }
    }
    throw new Error('Report output must be inside the checkout or RUNNER_TEMP.');
}

function publishReport(output: ReportOutput, name: string, content: string): void {
    writeReport(output.root, output.file, content);
    core.setOutput(name, output.input);
    core.info(`Report written: ${logText(output.input)}`);
}

function validateDistinctOutputs(outputs: (ReportOutput | undefined)[], lockfile: string): void {
    const destinations = new Set([lockfile.toLowerCase()]);
    for (const variable of COMMAND_FILE_VARIABLES) {
        const file = process.env[variable];
        if (file) {
            destinations.add(path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file)).toLowerCase());
            if (statIfPresent(file)) destinations.add(fs.realpathSync.native(file).toLowerCase());
        }
    }
    for (const output of outputs) {
        if (!output) continue;
        const destination = output.file.toLowerCase();
        if (destinations.has(destination)) {
            throw new Error('Each report needs its own path separate from Package.resolved and runner command files.');
        }
        destinations.add(destination);
    }
}

function parseDevPackages(input: string): Set<string> {
    return new Set(
        input
            .split(/[\n,]/)
            .map((item) => item.trim().toLowerCase())
            .filter(Boolean)
    );
}

function visibleText(value: string): string {
    return value.replace(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
        (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`
    );
}

function logText(value: string): string {
    return visibleText(value).replaceAll('##[', '\\u{23}#[');
}

function markdownField(value: string): string {
    const text = visibleText(value);
    if (!text.trim()) return '—';
    let length = 1;
    for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
    const fence = '`'.repeat(length);
    return `${fence} ${text} ${fence}`;
}

function summaryVersion(pin: ComparedPin): string {
    const version = markdownField((pin.after ?? pin.before).version);
    if (pin.status !== 'updated') return version;
    const transition = `${markdownField(pin.before.version)} → ${version}`;
    if (pin.before.version !== pin.after.version) return transition;
    const fields = pin.reasons.map((field) => (field === 'kind' ? 'source kind' : field));
    return `${transition} (${fields.join(' and ')} changed)`;
}

function summarizeChanges(diff: CompareResult): string[] {
    const lines: string[] = [];
    const limit = 64 * 1024;
    const notice = () => `- … ${diff.changeCount - lines.length} more package changes`;
    let bytes = 0;
    for (const status of ['removed', 'added', 'updated'] as const) {
        if (!diff.counts[status]) continue;
        const prefix = `- ${status}: ${status === 'added' ? '  ' : ''}`;
        for (const [identity, pin] of diff.packages) {
            if (pin.status !== status) continue;
            const line = `${prefix}${markdownField(identity)}: ${summaryVersion(pin)}`;
            const length = Buffer.byteLength(line);
            if (bytes + length > limit) {
                // Include the omission notice in the byte budget, dropping whole lines if necessary.
                while (bytes + Buffer.byteLength(notice()) > limit) bytes -= Buffer.byteLength(lines.pop()!) + 1;
                lines.push(notice());
                return lines;
            }
            lines.push(line);
            bytes += length + 1;
        }
    }
    return lines;
}

function xcodeLogger() {
    const decoder = new StringDecoder('utf8');
    let pending = '';
    const log = (line: string): void => core.info(`[xcodebuild] ${logText(line)}`);
    return {
        write(chunk: Buffer): void {
            const lines = (pending + decoder.write(chunk)).split('\n');
            pending = lines.pop()!;
            for (const line of lines) log(line.replace(/\r$/, ''));
            if (pending.length >= 4096) {
                log(pending);
                pending = '';
            }
        },
        finish(): void {
            const last = pending + decoder.end();
            if (last) log(last);
        }
    };
}

export async function run(): Promise<void> {
    const projectInput = core.getInput('project_file');
    const workspaceInput = core.getInput('workspace_file');
    const scheme = core.getInput('scheme');
    if (!projectInput && !workspaceInput) throw new Error('Either project_file or workspace_file must be provided.');
    if (projectInput && workspaceInput)
        throw new Error('Only one of project_file or workspace_file can be provided, not both.');
    if (workspaceInput && !scheme) {
        throw new Error('scheme is required when using workspace_file. Select a shared scheme in Xcode.');
    }
    if (workspaceInput && (hasControlCharacters(scheme) || /[/\\]/.test(scheme))) {
        throw new Error('The shared scheme must be a name without path separators or control characters.');
    }
    if (scheme && !workspaceInput)
        core.warning('scheme input is ignored when project_file is used without workspace_file.');

    const root = fs.realpathSync(process.cwd());
    const {
        args,
        lockfile: packageResolved,
        getProjects
    } = selectXcodeContainer(root, projectInput || workspaceInput, workspaceInput ? scheme : undefined);

    const runnerTemp = process.env.RUNNER_TEMP;
    const html = reportOutput(core.getInput('html_report_path'), root, runnerTemp);
    const sbom = reportOutput(core.getInput('sbom_path'), root, runnerTemp);
    if (html || sbom) validateDistinctOutputs([html, sbom], packageResolved);
    const devPackages = parseDevPackages(core.getInput('development_packages'));

    // Validate the baseline before moving it. A bad historical lockfile must not
    // be misinterpreted as an empty pin list or removed from the workspace.
    const original = statIfPresent(packageResolved);
    const before = original ? getPackagesWithInfo(packageResolved) : new Map<string, PackageInfo>();
    const scratch = createOwnedDirectory(root, core.getInput('temporary_packages_dir_path') || '.spm-tmp');
    core.saveState('scratch_directory', JSON.stringify(scratch));
    const backup = original ? createOwnedDirectory(runnerTemp || os.tmpdir(), 'xcode-packages-snapshot') : undefined;
    if (backup) {
        core.saveState('snapshot_directory', JSON.stringify(backup));
        core.saveState('workspace_root', root);
        core.saveState('package_resolved_path', packageResolved);
        // Xcode only selects newer compatible versions when the existing lockfile is absent.
        fs.renameSync(safePath(root, packageResolved, 'file'), path.join(backup.directory, 'Package.resolved'));
    }

    const stdout = xcodeLogger();
    const stderr = xcodeLogger();
    try {
        await exec.exec(
            'xcodebuild',
            [
                ...args,
                '-resolvePackageDependencies',
                '-disablePackageRepositoryCache',
                '-clonedSourcePackagesDirPath',
                scratch.directory
            ],
            { silent: true, listeners: { stdout: stdout.write, stderr: stderr.write } }
        );
    } finally {
        stdout.finish();
        stderr.finish();
    }

    const after = getPackagesWithInfo(safePath(root, packageResolved, 'file'));
    const diff = comparePackages(before, after);
    if (sbom) publishReport(sbom, 'sbom_path', generateSbom(after, devPackages));
    if (html) {
        const { projects, complete } = getProjects();
        const scan = scanSelectedProjects(root, projects);
        const htmlDevPackages = devPackages.size || !complete ? devPackages : detectDevPackages(after, scan);
        const latest = await getLatestVersions(after);
        const directory = existingOwnedDirectory(scratch);
        const graph = directory ? buildDependencyGraph(after, scan, path.join(directory, 'checkouts')) : undefined;
        publishReport(html, 'html_report_path', generateHtmlReport(diff, htmlDevPackages, latest, graph));
    }

    removeOwnedDirectory(scratch);
    if (backup) removeOwnedDirectory(backup);

    const lines = summarizeChanges(diff);
    core.info(diff.changeCount ? 'Dependencies changed:' : 'Dependencies up to date');
    for (const line of lines) core.info(`[dependencies] ${logText(line)}`);
    core.setOutput('dependenciesChanged', diff.changeCount ? 'true' : 'false');
    core.setOutput('summary', lines.join('\n'));
}
