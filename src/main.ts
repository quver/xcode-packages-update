import * as core from '@actions/core';
import * as exec from '@actions/exec';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StringDecoder } from 'string_decoder';
import { prepareLockfile } from './lockfile-recovery.js';
import {
    comparePackages,
    getPackagesWithInfo,
    pinChangeNote,
    type ComparedPin,
    type CompareResult,
    type PackageInfo
} from './packages.js';
import { selectXcodeContainer } from './project-paths.js';
import { getLatestVersions } from './report-git.js';
import { checkReleases, previewStrategy, type ReleaseReport, type Strategy } from './requirement-preview.js';
import { buildDependencyGraph, classifyHtmlPackages, scanSelectedProjects } from './report-graph.js';
import { generateHtmlReport } from './report-html.js';
import { generateSbom } from './report-sbom.js';
import { hasControlCharacters, isInside, safePath, statIfPresent, replaceFile } from './safe-files.js';
import { existingOwnedDirectory } from './temp-dir.js';
import { nativeArtifact } from './native-proposal.js';
import { checkResult, context, dependencySubmissionRequested, publish, setCheckOutputs } from './publish.js';
import { packageIdentities, readUpdatePolicy, type UpdatePolicy } from './update-policy.js';
import { type Selection, prepareIsolatedUpdate, validateLockfile } from './validate.js';

interface ReportOutput {
    input: string;
    root: string;
    file: string;
}

const COMMAND_FILE_VARIABLES = ['GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'];
const XCODE_METADATA = /\.(?:pbxproj|xcproj|xcworkspacedata|xcscheme|xcconfig|xcsettings)$/;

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
    replaceFile(output.root, output.file, content);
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
        const parts = path.relative(output.root, output.file).toLowerCase().split(path.sep);
        if (parts.some((part) => part === 'package.resolved' || XCODE_METADATA.test(part))) {
            throw new Error('Report paths must be separate from Xcode configuration and lockfiles.');
        }
        destinations.add(destination);
    }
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
    return transition + pinChangeNote(pin);
}

function* changeLines(diff: CompareResult, requirements: [string, string, string][]): Iterable<string> {
    for (const [identity, from, to] of requirements) {
        yield `- requirement: ${markdownField(identity)}: ${markdownField(from)} → ${markdownField(to)}`;
    }
    for (const status of ['removed', 'added', 'updated'] as const) {
        if (!diff.counts[status]) continue;
        const prefix = `- ${status}: ${status === 'added' ? '  ' : ''}`;
        for (const [identity, pin] of diff.packages) {
            if (pin.status !== status) continue;
            yield `${prefix}${markdownField(identity)}: ${summaryVersion(pin)}`;
        }
    }
}

function* checkLines(check: ReleaseReport, pins: ReadonlyMap<string, PackageInfo>): Iterable<string> {
    // Keep available releases visible even when the preview or skipped list exceeds the output budget.
    for (const [identity, result] of check.packages) {
        if (result.status === 'newer') {
            yield `- available: ${markdownField(identity)}: ${markdownField(result.current)} → ${markdownField(result.latest)}`;
        }
    }
    if (check.preview?.entries) {
        for (const [identity, description] of check.preview.entries) {
            yield `- preview: ${markdownField(identity)} pinned at ${markdownField(pins.get(identity)!.version)} — ${markdownField(description)}`;
        }
    }
    for (const [identity, result] of check.packages) {
        if (result.status === 'skipped') yield `- skipped: ${markdownField(identity)} (${result.reason})`;
    }
}

function boundedSummary(items: Iterable<string>, count: number, label: string, header?: string): string[] {
    const lines = header ? [header] : [];
    const limit = 64 * 1024;
    const total = count + lines.length;
    const notice = () => `- … ${total - lines.length} more ${label}`;
    let bytes = header ? Buffer.byteLength(header) + 1 : 0;
    for (const line of items) {
        const length = Buffer.byteLength(line);
        if (bytes + length > limit) {
            // Include the omission notice in the byte budget, dropping whole lines if necessary.
            while (bytes + Buffer.byteLength(notice()) > limit) bytes -= Buffer.byteLength(lines.pop()!) + 1;
            lines.push(notice());
            break;
        }
        lines.push(line);
        bytes += length + 1;
    }
    return lines;
}

function publishSummary(lines: string[], changed: boolean): void {
    for (const line of lines) core.info(`[dependencies] ${logText(line)}`);
    core.setOutput('dependenciesChanged', String(changed));
    core.setOutput('summary', lines.join('\n'));
}

function publishCheck(check: ReleaseReport, pins: ReadonlyMap<string, PackageInfo>): void {
    const skipped = check.packages.size - check.latest.size;
    const availability =
        check.updatesAvailable === 'unknown'
            ? 'Update availability unknown.'
            : `Newer stable tags found: ${check.newerCount}.`;
    let header = `${availability} Skipped: ${skipped}.`;
    if (check.preview) {
        header += ` Requirement preview (${check.preview.strategy}). Xcode resolution was not run.`;
        if (!check.preview.entries) header += ' Skipped due to incomplete or ambiguous project requirements.';
        else if (!check.preview.entries.size) header += ' No direct requirements found.';
    } else {
        header += ' Project compatibility was not checked.';
    }
    core.setOutput('check_result', checkResult(check));
    setCheckOutputs(check);
    const count = check.newerCount + skipped + (check.preview?.entries?.size ?? 0);
    publishSummary(boundedSummary(checkLines(check, pins), count, 'package checks', header), false);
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

function validationEnvironment(validationRoot: string): Record<string, string> {
    const env: Record<string, string> = { TMPDIR: path.dirname(validationRoot) };
    for (const key of ['PATH', 'HOME', 'USER', 'DEVELOPER_DIR', 'LANG', 'LC_ALL']) {
        const value = process.env[key];
        if (value) env[key] = value;
    }
    return env;
}

async function resolvePackages(
    args: string[],
    scratchDirectory: string,
    validationRoot?: string,
    strict = true
): Promise<void> {
    const stdout = xcodeLogger();
    const stderr = xcodeLogger();
    try {
        await exec.exec(
            'xcodebuild',
            [
                ...args,
                '-resolvePackageDependencies',
                ...(validationRoot && strict ? ['-disableAutomaticPackageResolution'] : []),
                '-disablePackageRepositoryCache',
                '-clonedSourcePackagesDirPath',
                scratchDirectory
            ],
            {
                silent: true,
                cwd: validationRoot,
                env: validationRoot ? validationEnvironment(validationRoot) : undefined,
                listeners: { stdout: stdout.write, stderr: stderr.write }
            }
        );
    } finally {
        stdout.finish();
        stderr.finish();
    }
}

async function prepareUpdate(
    root: string,
    selection: Selection,
    policy?: UpdatePolicy,
    strategy?: Strategy,
    proposal?: ReportOutput
) {
    if (policy || strategy || proposal) {
        const update = await prepareIsolatedUpdate(root, selection, resolvePackages, policy, strategy);
        if (proposal) {
            const artifact = nativeArtifact(root, update, context());
            publishReport(proposal, 'native_proposal_path', artifact.content);
            core.setOutput('native_proposal_sha256', artifact.sha256);
        }
        return update;
    }
    const { lockfile, args } = selection;
    const update = prepareLockfile(
        root,
        lockfile,
        core.getInput('temporary_packages_dir_path'),
        process.env.RUNNER_TEMP
    );
    await resolvePackages(args, update.scratch.directory);
    const after = getPackagesWithInfo(safePath(root, lockfile, 'file'));
    return { ...update, after, diff: comparePackages(update.before, after), requirements: [] };
}

export async function run(): Promise<void> {
    const mode = core.getInput('mode') || 'update';
    if (mode === 'publish') return publish();
    const strategy = previewStrategy(mode, core.getInput('update_strategy'));
    if (core.getInput('native_proposal_sha256') || (core.getInput('native_proposal_path') && mode !== 'update'))
        throw new Error('Export a native proposal in update mode and pass its digest only in publish mode.');
    if (
        core.getInput('github_token') ||
        core.getInput('update_provider') ||
        core.getInput('check_result') ||
        dependencySubmissionRequested()
    ) {
        throw new Error(
            'github_token, update_provider, check_result and dependency_submission are only allowed in publish mode.'
        );
    }
    if (!['update', 'report', 'check', 'validate'].includes(mode))
        throw new Error('mode must be update, report, check, validate or publish.');

    // Fail before preparing the checkout or moving its existing lockfile.
    if ((mode === 'update' || mode === 'validate') && os.platform() !== 'darwin') {
        throw new Error(`mode ${mode} requires macOS and Xcode.`);
    }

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
    const selection = selectXcodeContainer(root, projectInput || workspaceInput, workspaceInput ? scheme : undefined);
    const { lockfile: packageResolved, getProjects } = selection;

    const runnerTemp = process.env.RUNNER_TEMP;
    const html = reportOutput(core.getInput('html_report_path'), root, runnerTemp);
    const sbom = reportOutput(core.getInput('sbom_path'), root, runnerTemp);
    const proposal = reportOutput(core.getInput('native_proposal_path'), root, runnerTemp);
    if (html || sbom || proposal) validateDistinctOutputs([html, sbom, proposal], packageResolved);
    const devPackages = packageIdentities(core.getInput('development_packages'));
    const policy = mode === 'update' || mode === 'check' ? readUpdatePolicy() : undefined;
    const update = mode === 'update' ? await prepareUpdate(root, selection, policy, strategy, proposal) : undefined;
    const after =
        update?.after ??
        (mode === 'validate'
            ? await validateLockfile(root, selection, resolvePackages)
            : getPackagesWithInfo(safePath(root, packageResolved, 'file')));
    const diff = update?.diff;
    const scan =
        html || (mode === 'check' && strategy)
            ? classifyHtmlPackages(after, scanSelectedProjects(root, getProjects()), devPackages)
            : undefined;
    const check = mode === 'check' ? await checkReleases(after, strategy, scan?.requirements, policy) : undefined;
    const readOnlyTitle =
        mode === 'validate' ? 'Xcode validated Package.resolved' : 'Offline report from Package.resolved';
    if (sbom) publishReport(sbom, 'sbom_path', generateSbom(after, devPackages));
    if (html && scan) {
        const latest = update ? await getLatestVersions(after, policy) : undefined;
        const directory = update && existingOwnedDirectory(update.scratch);
        const graph = directory ? buildDependencyGraph(after, scan, path.join(directory, 'checkouts')) : undefined;
        const content = generateHtmlReport(diff ?? comparePackages(after, after), scan.development, latest, graph, {
            declarationsComplete: scan.declarationsComplete,
            summary: update || check ? undefined : readOnlyTitle,
            check
        });
        publishReport(html, 'html_report_path', content);
    }

    update?.finishResolution();

    if (check) {
        publishCheck(check, after);
    } else if (diff) {
        const { requirements } = update;
        const changeCount = diff.changeCount + requirements.length;
        core.info(changeCount ? 'Dependencies changed:' : 'Dependencies up to date');
        core.setOutput('requirementsChanged', String(requirements.length > 0));
        publishSummary(
            boundedSummary(changeLines(diff, requirements), changeCount, 'package changes'),
            diff.changeCount > 0
        );
    } else {
        const summary = `${readOnlyTitle} (${after.size} package${after.size === 1 ? '' : 's'}). Updates were not checked.`;
        publishSummary([summary], false);
    }
}
