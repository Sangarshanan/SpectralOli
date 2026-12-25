// DSL: Spectral expression language
// Grammar (full spec: references/DSL-CHAINING-RULES.md), each statement optional, at most once:
//   GLOBAL     clock <mult>  gain <expr>  fft <n>  slicep <n>  slicem <n>  slicee <n>
//   SEQUENCE   seq(...).within(...).at(...)...
//   MASK       !band(100,2000) - band(400,600) + high(5000)  (infix, '!' negate/'+' union/'-' subtract, not chainable)
//   PIPELINE   blur(0.85, 0.2).rotate(45)  (dot-chained, applied in order)
// Mask and pipeline are independent top-level statements in either order; a mask always feeds its track's pipeline.
import * as PatternOps from './slice-pattern.js';

const VARIABLES = ['time', 'freq', 'x', 'y', 'tRel', 'fRel'];
const REGIONS = new Set(['low', 'high', 'band', 'harmonic']);
// Only these can appear in the transform pipeline (dot-chained, last-write-wins per
// slot), each with its arguments in order and their defaults.
const TRANSFORMS = {
    blur: { timeAmt: 0.5, freqAmt: 0.5, mix: 1 },
    sgranulate: { scatter: 0.5, mix: 0.8 },
    scale: { xStretch: 1, yStretch: 1, mix: 1 },
    rotate: { degrees: 0, mix: 1 },
    skew: { xSkew: 0, ySkew: 0, mix: 1 },
    transpose: { mix: 1 },
};
export const TRANSFORM_NAMES = Object.keys(TRANSFORMS);
const PATTERN_OPS = new Set(Object.keys(PatternOps).filter(k => k !== 'seq'));
export const CLOCK_DEFAULTS = { speedMultiplier: 1.0, isReversed: false };

// Tokenizer

// Blanks comments out with spaces, so positions still match the original source.
function stripComments(src) {
    let out = '';
    let i = 0;
    let inQuote = null;
    while (i < src.length) {
        const ch = src[i];
        if (inQuote) {
            out += ch;
            if (ch === inQuote && src[i - 1] !== '\\') inQuote = null;
            i++;
        } else if (ch === '"' || ch === "'") {
            inQuote = ch;
            out += ch;
            i++;
        } else if (ch === '/' && src[i + 1] === '/') {
            while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
        } else if (ch === '/' && src[i + 1] === '*') {
            const close = src.indexOf('*/', i + 2);
            const end = close < 0 ? src.length : close + 2;
            out += ' '.repeat(end - i);
            i = end;
        } else {
            out += ch;
            i++;
        }
    }
    return out;
}

function tokenize(src) {
    const tokens = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        const startI = i;
        if (/\s/.test(ch)) { i++; continue; }

        if (/[a-zA-Z_]/.test(ch)) {
            let j = i + 1;
            while (j < src.length && /[a-zA-Z0-9_]/.test(src[j])) j++;
            const name = src.slice(i, j);
            // 'Math.PROP' is consumed as one MATHREF token so '.' isn't mistaken for a chain dot.
            if (name === 'Math' && src[j] === '.') {
                j++; // consume '.'
                const k = j;
                while (j < src.length && /[a-zA-Z0-9_]/.test(src[j])) j++;
                tokens.push({ t: 'MATHREF', v: src.slice(k, j), pos: startI });
            } else {
                tokens.push({ t: 'ID', v: name, pos: startI });
            }
            i = j;
            continue;
        }

        // Quoted string literals ("..." or '...')
        if (ch === '"' || ch === "'") {
            const quote = ch;
            let j = i + 1;
            let str = '';
            while (j < src.length) {
                if (src[j] === '\\' && j + 1 < src.length) {
                    str += src[j + 1];
                    j += 2;
                } else if (src[j] === quote) {
                    j++;
                    break;
                } else {
                    str += src[j++];
                }
            }
            tokens.push({ t: 'STR', v: str });
            i = j;
            continue;
        }

        // Numeric literals (including decimals starting with '.' like .25)
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
            let j = i + 1;
            while (j < src.length && /[0-9.]/.test(src[j])) j++;
            tokens.push({ t: 'NUM', v: parseFloat(src.slice(i, j)), pos: startI });
            i = j;
            continue;
        }

        if ('(),.'.includes(ch)) { tokens.push({ t: ch, pos: startI }); i++; continue; }

        if (/[+\-*/%><=!&|?:^~]/.test(ch)) {
            let j = i + 1;
            while (j < src.length && /[+\-*/%><=!&|?:^~]/.test(src[j])) j++;
            tokens.push({ t: 'OP', v: src.slice(i, j), pos: startI });
            i = j;
            continue;
        }

        const err = new Error(`Unexpected character '${ch}' at position ${i}`);
        err.pos = i;
        throw err;
    }
    return tokens;
}

// Token cursor plus the arithmetic expression grammar shared by 'gain <expr>' and method
// arguments: +  -  *  /  %  unary-  parens  Math.*  time  freq.
// Constants fold at parse time; 'time'/'freq' stay as runtime JS strings.
function createParser(tokens) {
    let pos = 0;
    const peek = () => tokens[pos];
    const eat = () => tokens[pos++];
    const need = (t, v) => {
        const tok = eat();
        if (!tok || tok.t !== t || (v !== undefined && tok.v !== v))
            throw new Error(`Expected ${t}${v !== undefined ? ` "${v}"` : ''}, got ${JSON.stringify(tok)}`);
        return tok;
    };
    const isNum = v => typeof v === 'number';

    function binOp(op, a, b) {
        if (isNum(a) && isNum(b)) {
            if (op === '+') return a + b;
            if (op === '-') return a - b;
            if (op === '*') return a * b;
            if (op === '/') return a / b;
            if (op === '%') return a % b;
        }
        return `${a} ${op} ${b}`;
    }

    function parseAddSub() {
        let v = parseMulDiv();
        while (peek()?.t === 'OP' && (peek().v === '+' || peek().v === '-')) {
            const op = eat().v;
            v = binOp(op, v, parseMulDiv());
        }
        return v;
    }

    function parseMulDiv() {
        let v = parseUnary();
        while (peek()?.t === 'OP' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
            const op = eat().v;
            v = binOp(op, v, parseUnary());
        }
        return v;
    }

    function parseUnary() {
        if (peek()?.t === 'OP' && peek().v === '-') {
            eat();
            const v = parsePrimary();
            return isNum(v) ? -v : `-(${v})`;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        const tok = peek();
        if (tok?.t === 'NUM') { eat(); return tok.v; }
        if (tok?.t === 'STR') { eat(); return tok.v; }
        if (tok?.t === '(') {
            eat();
            const v = parseAddSub();
            need(')');
            return isNum(v) ? v : `(${v})`;
        }
        if (tok?.t === 'ID') {
            const name = eat().v;
            if (VARIABLES.includes(name)) return name;
            throw new Error(`Unknown identifier '${name}' — use time/freq/x/y/tRel/fRel`);
        }
        if (tok?.t === 'MATHREF') {
            eat();
            const prop = tok.v;
            if (peek()?.t === '(') {
                eat();
                if (peek()?.t === ')') {
                    eat();
                    if (typeof Math[prop] !== 'function') throw new Error(`Math.${prop} is not a function`);
                    return `Math.${prop}()`;
                }
                const fnArgs = [parseAddSub()];
                while (peek()?.t === ',') { eat(); fnArgs.push(parseAddSub()); }
                need(')');
                if (typeof Math[prop] !== 'function') throw new Error(`Math.${prop} is not a function`);
                // Constant-fold when all args are known numbers
                if (fnArgs.every(isNum)) return Math[prop](...fnArgs);
                return `Math.${prop}(${fnArgs.join(', ')})`;
            }
            // Math constant: Math.PI, Math.E, Math.LN2 …
            if (typeof Math[prop] !== 'number') throw new Error(`Math.${prop} is not a numeric constant`);
            return Math[prop];
        }
        throw new Error(`Expected a number, time/freq/x/y/tRel/fRel, or Math expr, got ${JSON.stringify(tok)}`);
    }

    return { peek, eat, need, parseAddSub };
}

// Parser

// Bare global directives (stripped before tokenising the mask/pipeline expression):
//   clock <mult> speed multiplier · gain <expr> output amplitude (dynamic expr allowed)
//   fft <n> power-of-two FFT window 256–8192 · slicep/slicem <n> onset detection · slicee <n> equal-width chunks
const CLOCK_STMT_RE = /^clock\s+(-?\d*\.?\d+)\b\s*(?:;)?\s*/;
const FFT_STMT_RE = /^fft\s+(\d+)\b\s*(?:;)?\s*/;
const SLICE_ONSET_RE = /^(slicep|slicem)\s+(\d+)\b\s*(?:;)?\s*/;
const SLICEE_RE = /^slicee\s+(\d+)\b\s*(?:;)?\s*/;
// Fixed window sizes fft/slicep/slicem accept; also drives code-editor.js's autocomplete.
export const FFT_SIZES = [256, 512, 1024, 2048, 4096, 8192];
const FFT_SIZE_HINT = `use one of ${FFT_SIZES.join(', ')}`;
// True if the source already declares a sequence (lets slice snippets skip their starter seq()).
export const hasSeqStatement = (src) => /\bseq\s*\(/.test(src);

// Pulls a bare 'gain <expr>' directive off the front of source — unlike other
// global directives, gain's value is a full arithmetic expression, so it needs
// the tokenizer/expression-parser rather than a plain numeric regex.
function stripGainStmt(source) {
    if (!/^gain\b/.test(source)) return null;
    let rest = source.slice('gain'.length);
    if (/^\s*\(/.test(rest)) {
        throw new Error(`gain is a global directive, not a call — write 'gain <value>' without parentheses, e.g. 'gain 1.5'`);
    }
    const leadWs = rest.match(/^[ \t]+/);
    if (!leadWs) throw new Error(`gain needs a value, e.g. 'gain 1.5'`);
    rest = rest.slice(leadWs[0].length);
    const toks = tokenize(rest);
    if (toks.length === 0) throw new Error(`gain needs a value, e.g. 'gain 1.5'`);
    const parser = createParser(toks);
    const value = parser.parseAddSub();
    const remainder = rest.slice(parser.peek()?.pos ?? rest.length).replace(/^\s*(?:;)?\s*/, '');
    return { value: String(value), remainder };
}

function extractSlicePatternStmt(src) {
    if (!src.startsWith('seq(')) return null;
    let depth = 0;
    let inQuote = null;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (inQuote) {
            if (ch === inQuote && src[i - 1] !== '\\') inQuote = null;
        } else if (ch === '"' || ch === "'") {
            inQuote = ch;
        } else if (ch === '(') {
            depth++;
        } else if (ch === ')' && --depth === 0) {
            const rest = src.slice(i + 1);
            const chained = rest.match(/^\s*\.\s*(\w*)/);
            if (chained && PATTERN_OPS.has(chained[1])) continue; // .at(), .every() … belong to the pattern
            return { stmt: src.slice(0, i + 1), remainder: rest.replace(chained ? /^\s*\.\s*/ : /^\s*;?\s*/, '') };
        }
    }
    return null;
}

export function parse(src) {
    let source = normalizeDSL(src);
    let fftSize = null;
    let seqIndices = null;
    let pendingSlice = null;
    let clockMod = null;
    let gainExpr = null;

    const take = (re) => {
        const match = source.match(re);
        if (match) source = source.slice(match[0].length);
        return match;
    };
    const checkFFTSize = (name, digits) => {
        const n = parseInt(digits, 10);
        if (!FFT_SIZES.includes(n)) throw new Error(`${name} ${n} invalid — ${FFT_SIZE_HINT}`);
        return n;
    };

    // Strip bare global directives + seq(...) in any order
    let before;
    do {
        before = source;

        const clockMatch = take(CLOCK_STMT_RE);
        if (clockMatch) {
            const v = parseFloat(clockMatch[1]);
            if (v === 0) throw new Error(`clock ${clockMatch[1]} cannot be zero`);
            clockMod = { speedMultiplier: Math.abs(v), isReversed: v < 0 };
        }
        const fftMatch = take(FFT_STMT_RE);
        if (fftMatch) fftSize = checkFFTSize('fft', fftMatch[1]);
        const onsetMatch = take(SLICE_ONSET_RE);
        if (onsetMatch) {
            const [, name, digits] = onsetMatch;
            pendingSlice = { kind: name === 'slicep' ? 'percussion' : 'melodic', fftSize: checkFFTSize(name, digits) };
        }
        const sliceeMatch = take(SLICEE_RE);
        if (sliceeMatch) {
            const n = parseInt(sliceeMatch[1], 10);
            if (n < 1) throw new Error(`slicee ${n} needs n >= 1`);
            pendingSlice = { kind: 'equal', n };
        }
        const gainMatch = stripGainStmt(source);
        if (gainMatch) {
            gainExpr = gainMatch.value;
            source = gainMatch.remainder;
        }
        const patMatch = extractSlicePatternStmt(source);
        if (patMatch) {
            try {
                const fn = new Function(...Object.keys(PatternOps), `return ${patMatch.stmt};`);
                seqIndices = fn(...Object.values(PatternOps));
            } catch (err) {
                throw new Error(`Bad seq pattern: ${err.message}`);
            }
            source = patMatch.remainder;
        }
    } while (source !== before);

    const tokens = tokenize(source.trim());
    const { peek, eat, need, parseAddSub } = createParser(tokens);

    // Parse a comma-separated list of numeric argument expressions: (expr, expr, ...)
    function parseNumArgList() {
        const args = [];
        if (peek()?.t !== ')') {
            args.push(parseAddSub());
            while (peek()?.t === ',') { eat(); args.push(parseAddSub()); }
        }
        return args;
    }

    // One transform call; arguments left out keep their defaults.
    function parseTransform(method) {
        const params = { ...TRANSFORMS[method] };
        const names = Object.keys(params);
        need('(');
        for (const name of peek()?.t === ')' ? [] : names) {
            params[name] = parseAddSub();
            if (peek()?.t !== ',' || name === names.at(-1)) break;
            eat();
        }
        need(')');
        return { method, params };
    }

    // --- Frequency mask grammar ---------------------------------------------
    // maskExpr := maskTerm (('+' | '-') maskTerm)*
    // maskTerm := '!'* maskAtom
    // maskAtom := region '(' args ')'  |  '(' maskExpr ')'

    function parseRegionCall() {
        const name = need('ID').v;
        if (!REGIONS.has(name)) throw new Error(`Expected a region (${Array.from(REGIONS).join('/')}), got '${name}'`);
        need('(');
        const args = parseNumArgList();
        need(')');
        return { type: 'Region', name, args };
    }

    function parseMaskTerm() {
        let negate = false;
        while (peek()?.t === 'OP' && peek().v === '!') { eat(); negate = !negate; }
        let node;
        if (peek()?.t === '(') {
            eat();
            node = parseMaskExpr();
            need(')');
        } else if (peek()?.t === 'ID' && REGIONS.has(peek().v)) {
            node = parseRegionCall();
        } else {
            throw new Error(`Expected a region (low/high/band/harmonic) or '(' in the frequency mask, got ${JSON.stringify(peek())}`);
        }
        return negate ? { type: 'Not', expr: node } : node;
    }

    function parseMaskExpr() {
        let left = parseMaskTerm();
        while (peek()?.t === 'OP' && (peek().v === '+' || peek().v === '-')) {
            const op = eat().v;
            const right = parseMaskTerm();
            left = { type: 'BinOp', op, left, right };
        }
        return left;
    }

    // --- Transform pipeline grammar ------------------------------------------
    // pipeline := transform ('.' transform)*

    function parsePipeline() {
        const chain = [];
        const nameTok = need('ID');
        chain.push(parseTransform(nameTok.v));
        while (peek()?.t === '.') {
            eat();
            const m = need('ID');
            if (!TRANSFORM_NAMES.includes(m.v)) {
                if (REGIONS.has(m.v)) {
                    throw new Error(`'.${m.v}()' cannot be chained onto a transform — frequency masks are a separate statement, e.g. write '${m.v}(...)' on its own line instead of chaining it.`);
                }
                if (PATTERN_OPS.has(m.v)) {
                    throw new Error(`'.${m.v}()' must follow seq(...), not a transform pipeline.`);
                }
                throw new Error(`Unknown chain method '.${m.v}()'`);
            }
            chain.push(parseTransform(m.v));
        }
        return chain;
    }

    // --- Top level: mask and/or pipeline, in either order --------------------

    function isMaskStart() {
        const p = peek();
        if (!p) return false;
        if (p.t === 'OP' && p.v === '!') return true;
        if (p.t === '(') return true;
        return p.t === 'ID' && REGIONS.has(p.v);
    }
    function isPipelineStart() {
        const p = peek();
        return p?.t === 'ID' && TRANSFORM_NAMES.includes(p.v);
    }

    let mask = null;
    let pipeline = [];

    try {
        if (tokens.length === 0) {
            // No mask or transform (empty, all commented out, or only directives / seq) — passthrough.
        } else if (isMaskStart()) {
            mask = parseMaskExpr();
            if (peek()?.t === '.') {
                throw new Error(`'.' chaining is not allowed on a frequency mask — write the transform pipeline as a separate statement, e.g. put 'blur(...)' on its own line after the mask.`);
            }
            if (isPipelineStart()) pipeline = parsePipeline();
        } else if (isPipelineStart()) {
            pipeline = parsePipeline();
            if (isMaskStart()) mask = parseMaskExpr();
        } else {
            throw new Error(`Expected a region (low/high/band/harmonic), '!', or a transform (${TRANSFORM_NAMES.join('/')}), got ${JSON.stringify(peek())}`);
        }

        if (peek()) {
            throw new Error(`Unexpected token '${peek().v || peek().t}' — a track has at most one frequency mask and one transform pipeline`);
        }

        return { mask, pipeline, fftSize, seqIndices, pendingSlice, clockMod, gain: gainExpr };
    } catch (e) {
        if (e.pos === undefined) e.pos = peek()?.pos ?? src.trim().length;
        throw e;
    }
}

// Reorders DSL statements into canonical form without changing semantics:
// 1. global directives, 2. seq(...) chains, 3. frequency-region algebra, 4. spectral transforms.
// Uses a line-by-line classifier (not ^-anchored regexes) so directives are found
// regardless of source order or what precedes them.
function normalizeDSL(src) {
    const globals = [];
    const seqStmts = [];
    const rest = [];

    const lines = stripComments(src).split('\n').map(l => l.trim()).filter(Boolean);
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];

        i++;
        // Global directives — all single-line, identified by a leading keyword
        if (/^(clock|fft|slicep|slicem|slicee|gain)\s/.test(line)) {
            globals.push(line.replace(/\s*;?\s*$/, '')); // strip trailing semicolons
        } else if (/^seq\s*\(/.test(line)) {
            // Accumulate any continuation lines that begin with a dot-chained method
            let stmt = line;
            while (lines[i]?.startsWith('.')) stmt += '\n' + lines[i++];
            seqStmts.push(stmt);
        } else {
            // Frequency mask or transform pipeline — leave as-is, parser handles both orders
            rest.push(line);
        }
    }

    return [globals, seqStmts, rest].map(section => section.join('\n')).filter(Boolean).join('\n\n');
}

const MATH = {
    // Regions — return 0 or 1
    band: (a, b) => `(freq >= ${a} && freq <= ${b} ? 1 : 0)`,
    low: (hz) => `(freq <= ${hz} ? 1 : 0)`,
    high: (hz) => `(freq >= ${hz} ? 1 : 0)`,
    harmonic: (base, count, width = 45) => `((Math.round(freq / (${base})) >= 1 && Math.round(freq / (${base})) <= (${count}) && Math.abs(freq - Math.round(freq / (${base})) * (${base})) <= (${width}) / 2) ? 1 : 0)`,
};

// Compiles a mask AST node to a per-bin 0..1 gate expression. '+' is a saturating
// (clamped) union, not Math.max, so overlapping soft-edged gates stack honestly. '-' is
// clamped subtraction, '!' is a complement.
function compileMask(node) {
    switch (node.type) {
        case 'Region': return MATH[node.name](...node.args);
        case 'Not': return `(1 - (${compileMask(node.expr)}))`;
        case 'BinOp': return `${node.op === '+' ? 'Math.min(1,' : 'Math.max(0,'} (${compileMask(node.left)}) ${node.op} (${compileMask(node.right)}))`;
    }
}

// Compiler

export function compile({ mask, pipeline, gain, clockMod, seqIndices, fftSize, pendingSlice }) {
    const transforms = Object.fromEntries(TRANSFORM_NAMES.map(name => [name, null]));
    for (const { method, params } of pipeline) transforms[method] = params;

    const baseCode = mask ? `mag * ${compileMask(mask)}` : 'mag';
    const code = gain !== null ? `(${baseCode}) * (${gain})` : baseCode;
    return { code, ...transforms, clockMod, seqIndices, fftSize, pendingSlice };
}

// Returns the { from, to } source range of one argument of the nth mask region, so a
// drag can edit just that number and leave the rest of the code alone.
export function findRegionArg(src, regionIdx, argIdx) {
    const code = stripComments(src);
    const region = [...code.matchAll(/\b(?:low|high|band|harmonic)\s*\(/g)][regionIdx];
    if (!region) return null;
    let from = region.index + region[0].length;
    let depth = 0;
    for (let i = from; i < code.length; i++) {
        const ch = code[i];
        if (depth === 0 && (ch === ',' || ch === ')')) {
            if (argIdx-- === 0) {
                const [, lead, arg] = code.slice(from, i).match(/^(\s*)(.*?)\s*$/s);
                return { from: from + lead.length, to: from + lead.length + arg.length };
            }
            if (ch === ')') return null;
            from = i + 1;
        } else if (ch === '(') depth++;
        else if (ch === ')') depth--;
    }
    return null;
}

// compile(parse(src)) plus { error, errorPos } — error is null on success, and code that
// doesn't compile counts as a plain passthrough.
export function tryCompileDSL(src) {
    try {
        return { ...compile(parse(src)), error: null, errorPos: null };
    } catch (e) {
        return { ...compile(parse('')), error: e.message, errorPos: e.pos ?? null };
    }
}
