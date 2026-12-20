const MAX_TOKENS = 150_000;

export type ProjectFormat = 'pbxproj' | 'xcproj';

/** UTF-16 offsets into the original text, excluding quotes. End is exclusive. */
export interface SourceValue {
    value: string;
    start: number;
    end: number;
}

interface Token extends SourceValue {
    kind: 'word' | 'string' | 'punctuation';
    escaped?: boolean;
}

export function lex(content: string, dialect: ProjectFormat | 'swift'): Token[] | undefined {
    const tokens: Token[] = [];
    const word = dialect !== 'swift' ? /[\w.$/+<>-]/ : /[\w]/;
    let position = 0;
    while (position < content.length) {
        if (tokens.length === MAX_TOKENS) return undefined;
        const character = content[position++];
        const next = content[position];
        if (/\s/.test(character)) continue;
        if (character === '/' && next === '/') {
            while (position < content.length && !/[\r\n]/.test(content[position])) position++;
            continue;
        }
        if (character === '/' && next === '*') {
            position++;
            let depth = 1;
            while (depth > 0 && position < content.length) {
                if (content.startsWith('/*', position) && dialect === 'swift') {
                    depth++;
                    position += 2;
                } else if (content.startsWith('*/', position)) {
                    depth--;
                    position += 2;
                } else {
                    position++;
                }
            }
            if (depth !== 0) return undefined;
            continue;
        }
        // A Swift regex, raw string, or interpolation requires the compiler to distinguish code from data.
        // Leave the entire manifest unclassified rather than treating possible literal contents as calls.
        if (dialect === 'swift' && (character === '/' || (character === '#' && (next === '"' || next === '#')))) {
            return undefined;
        }
        if (character === '"') {
            if (dialect === 'swift' && content.startsWith('""', position)) return undefined;
            const start = position;
            let escaped = false;
            while (position < content.length && content[position] !== '"') {
                if (content[position] === '\\') {
                    if (dialect === 'swift' && content[position + 1] === '(') return undefined;
                    escaped = true;
                    position++;
                }
                position++;
            }
            if (position >= content.length) return undefined;
            tokens.push({ kind: 'string', value: content.slice(start, position), start, end: position, escaped });
            position++;
        } else if (word.test(character)) {
            const start = position - 1;
            while (position < content.length && word.test(content[position])) position++;
            tokens.push({ kind: 'word', value: content.slice(start, position), start, end: position });
        } else {
            tokens.push({ kind: 'punctuation', value: character, start: position - 1, end: position });
        }
    }
    return tokens;
}

export type Dictionary = Map<string, ProjectValue>;
export type ProjectValue = SourceValue | ProjectValue[] | Dictionary | null;

/** Parse only bounded, unambiguous trees. Xcode emits trailing commas in its JSON format. */
export function parseProject(content: string, format: ProjectFormat): Dictionary | undefined {
    const tokens = lex(content, format);
    if (!tokens) return undefined;
    const input = tokens;
    const json = format === 'xcproj';
    let position = 0;

    function consume(symbol: string): boolean {
        const token = input[position];
        if (token?.kind !== 'punctuation' || token.value !== symbol) return false;
        position++;
        return true;
    }

    function scalar(token: Token): SourceValue {
        const { start, end, value } = token;
        if (json) {
            if (token.kind !== 'string') throw new Error('Expected a JSON string');
            return { start, end, value: JSON.parse(content.slice(start - 1, end + 1)) };
        }
        return { start, end, value: token.escaped ? value.replace(/\\(["\\])/g, '$1') : value };
    }

    function readValue(depth: number): ProjectValue {
        if (depth > 48) throw new Error('Project metadata nested too deeply');
        if (consume('{')) {
            const dictionary: Dictionary = new Map();
            while (!consume('}')) {
                const key = input[position++];
                if (!key || key.kind === 'punctuation' || !consume(json ? ':' : '='))
                    throw new Error('Invalid project field');
                const name = scalar(key).value;
                if (dictionary.has(name)) throw new Error('Duplicate project field');
                dictionary.set(name, readValue(depth + 1));
                if (json && consume('}')) break;
                if (!consume(json ? ',' : ';')) throw new Error('Invalid project field');
            }
            return dictionary;
        }
        if (consume(json ? '[' : '(')) {
            const array: ProjectValue[] = [];
            const close = json ? ']' : ')';
            while (!consume(close)) {
                array.push(readValue(depth + 1));
                if (!consume(',')) {
                    if (!consume(close)) throw new Error('Invalid project list');
                    break;
                }
            }
            return array;
        }
        const value = input[position++];
        if (!value || value.kind === 'punctuation') throw new Error('Invalid project value');
        if (json && value.kind === 'word') {
            // Validate numbers, booleans and null without treating them as version or URL strings.
            JSON.parse(value.value);
            return null;
        }
        return scalar(value);
    }

    try {
        const root = readValue(0);
        return position === input.length && root instanceof Map ? root : undefined;
    } catch {
        return undefined;
    }
}
