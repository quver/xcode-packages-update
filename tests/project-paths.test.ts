import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { selectXcodeContainer } from '../src/project-paths.js';

let root: string;
let workspace: string;

function directory(relative: string): string {
    const target = path.join(root, relative);
    fs.mkdirSync(target, { recursive: true });
    return target;
}

function metadata(contents: string): void {
    fs.writeFileSync(path.join(workspace, 'contents.xcworkspacedata'), contents);
}

function shareScheme(project = 'App.xcworkspace'): void {
    fs.writeFileSync(path.join(directory(`${project}/xcshareddata/xcschemes`), 'Shared.xcscheme'), '');
}

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'xcode-workspace-')));
    workspace = directory('App.xcworkspace');
});

afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

test('discovers project paths with XML entities and both kinds of relative locations', () => {
    const nested = directory('Modules/A & B.xcodeproj');
    const sibling = directory('Standalone😀.xcodeproj');
    const literal = directory('Literal&#x110000;&AMP;.xcodeproj');
    shareScheme('Modules/A & B.xcodeproj');
    metadata(`<Workspace>
        <Group location='group:Modules'>
            <FileRef location="group:&#65; &amp; B.xcodeproj"/>
            <FileRef location="container:Standalone&#x1F600;.xcodeproj"></FileRef>
        </Group>
        <Group><FileRef location="group:Literal&#x110000;&AMP;.xcodeproj"/></Group>
        <Group location="group:unused"/>
        <FileRef location="group:README.md"/>
        <FileRef/>
        <!-- <FileRef location="group:Missing.xcodeproj"/> -->
        <![CDATA[<FileRef location="group:Missing.xcodeproj"/>]]>
    </Workspace>`);

    const selected = selectXcodeContainer(root, workspace, 'Shared');
    expect(selected.args).toEqual(['-workspace', workspace, '-scheme', 'Shared']);
    expect(selected.getProjects()).toMatchObject({ projects: [nested, sibling, literal], complete: true });
});

test.each(['group:/External.xcodeproj', 'absolute:/External.xcodeproj', 'unsupported:App&#46;xcodeproj'])(
    'marks a workspace with an unsupported project location %s as incomplete',
    (location) => {
        shareScheme();
        const existing = directory('Available.xcodeproj');
        metadata(`<Workspace>
            <FileRef location="group:Available.xcodeproj"/>
            <FileRef location="${location}"/>
        </Workspace>`);
        expect(selectXcodeContainer(root, workspace, 'Shared').getProjects()).toMatchObject({
            projects: [existing],
            complete: false
        });
    }
);

test('does not resolve relative children of unknown groups against the workspace', () => {
    shareScheme();
    directory('Nested/External.xcodeproj');
    const sibling = directory('Known.xcodeproj');
    metadata(`<Workspace>
        <Group location="absolute:/External">
            <Group location="group:Nested">
                <FileRef location="group:External.xcodeproj"/>
                <FileRef location="container:Known.xcodeproj"/>
            </Group>
        </Group>
    </Workspace>`);
    expect(selectXcodeContainer(root, workspace, 'Shared').getProjects()).toMatchObject({
        projects: [sibling],
        complete: false
    });
});

test('marks workspace classification incomplete when a referenced project is missing', () => {
    shareScheme();
    const existing = directory('Available.xcodeproj');
    metadata(`<Workspace>
        <FileRef location="group:Missing.xcodeproj"/>
        <FileRef location="group:Available.xcodeproj"/>
    </Workspace>`);

    expect(selectXcodeContainer(root, workspace, 'Shared').getProjects()).toMatchObject({
        projects: [existing],
        complete: false
    });
});

test('requires a workspace or referenced project to share the scheme', () => {
    expect(() => selectXcodeContainer(root, workspace, 'Shared')).toThrow('Scheme was not found');
});

test('bounds project discovery for a workspace that already contains the scheme', () => {
    shareScheme();
    const first = directory('First.xcodeproj');
    directory('Overflow.xcodeproj');
    metadata(
        `<Workspace>${'<FileRef location="group:First.xcodeproj"/>'.repeat(256)}
        <FileRef location="group:Overflow.xcodeproj"/></Workspace>`
    );

    const { projects, complete } = selectXcodeContainer(root, workspace, 'Shared').getProjects();
    expect(projects).toEqual([first]);
    expect(complete).toBe(false);
});
