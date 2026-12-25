import { state } from './state.js';

const DEFAULT_SLICE_COUNT = 16;

/**
 * @typedef {Object} Step
 * @property {number} sliceIndex
 * @property {boolean} muted
 * @property {number} slot               Position in the sequence, which at() selects by. Repeats share one.
 * @property {boolean} [reversed]
 * @property {number} [pass]            Which loop of an every() pattern the step belongs to.
 * @property {number} [duration]        Share of the slice's natural length the step lasts (default 1).
 * @property {number} [speedMultiplier] Playback rate within the step (default 1).
 */

/**
 * @typedef {Step[]} Pattern
 */

/**
 * @typedef {(p: Pattern) => Pattern} Operation
 */

const shorten = (step, n) => ({ ...step, duration: (step.duration ?? 1) / n });

// A number in the millions would freeze the page, even while it is still being typed.
function countOf(n) {
    if (n > 64) throw new Error(`${n} is too many, use 64 or less`);
    return Math.max(1, Math.round(n) || 1);
}

const slotsOf = (steps) => [...new Set(steps.map(step => step.slot))];

// Gives reordered or repeated steps the slot they now play in, out of those `from` had.
function reslot(steps, from) {
    const slots = slotsOf(from);
    const total = from.reduce((sum, step) => sum + (step.duration ?? 1), 0);
    let time = 1e-9;
    return steps.map(step => {
        const slot = slots[Math.floor(time / total * slots.length)];
        time += step.duration ?? 1;
        return { ...step, slot };
    });
}

// Splits a pattern into its loops: one, unless every() has unrolled it into several.
function passesOf(pattern) {
    const passes = [];
    for (const step of pattern) (passes[step.pass ?? 0] ??= []).push(step);
    return passes.filter(Boolean);
}

const eachPass = (operation) => (pattern) => attachMethods(passesOf(pattern).flatMap(pass => operation(pass)));

/**
 * Resolves a slice-spec string ("0, 2, -1, 4:8") to positions in a sequence of `length`.
 * @returns {number[]}
 */
function parseSpec(spec, length) {
    if (typeof spec !== 'string') return [];
    const fromEnd = (i) => (i < 0 ? length + i : i);
    const bound = (text, fallback) => {
        const n = text && !isNaN(Number(text)) ? parseInt(text, 10) : fallback;
        return Math.max(0, Math.min(length, fromEnd(n)));
    };
    return spec.split(',').flatMap(token => {
        if (token.includes(':')) {
            const [start, stop] = token.split(':').map(s => s.trim());
            const from = bound(start, 0);
            return Array.from({ length: Math.max(0, bound(stop, length) - from) }, (_, i) => from + i);
        }
        const index = fromEnd(parseInt(token, 10));
        if (index >= 0 && index < length) return [index];
        if (!isNaN(index)) console.warn(`[SlicePattern] Index ${token.trim()} out of bounds for length ${length}`);
        return [];
    });
}

// Makes the pattern chainable: seq().stutter(2).at(...)
function attachMethods(pattern) {
    const define = (name, value) => Object.defineProperty(pattern, name, { value, enumerable: false, writable: true, configurable: true });

    for (const [name, op] of Object.entries({ at, every })) {
        define(name, function (...args) { return op(...args)(this); });
    }
    for (const [name, op] of Object.entries({ stutter, reverse, shuffle, silence, repeat, euclid, mirror })) {
        define(name, function (...args) { return eachPass(op(...args))(this); });
    }
    // Chained onto a whole pattern, fast/slow change its length; inside at() they don't.
    define('fast', function (mult = 2) {
        const factor = Math.abs(Number(mult)) || 1;
        return attachMethods(fast(factor)(this).map(step => shorten(step, factor)));
    });
    define('slow', function (mult = 2) { return this.fast(1 / (Number(mult) || 1)); });

    return pattern;
}

/**
 * Generate a Pattern from a slice-spec string, counting the active track's slices.
 * @param {string} [spec] All slices when left out.
 * @param {number} [sliceCount]
 * @returns {Pattern}
 */
export function seq(spec, sliceCount = state.activeTrack?.slices?.length ?? DEFAULT_SLICE_COUNT) {
    const all = typeof spec !== 'string' || !spec.trim();
    return attachMethods(parseSpec(all ? ':' : spec, sliceCount).map((sliceIndex, slot) => ({ sliceIndex, muted: false, slot })));
}

/**
 * Apply an operation to a subset of steps in a pattern selected by spec, probabilistically per step.
 * @param {string} spec 
 * @param {Operation} operation 
 * @param {number} [prob=1] 
 * @param {() => number} [rng=Math.random] 
 * @returns {Operation}
 */
export function at(spec, operation, prob = 1, rng = Math.random) {
    // every() counts passes of the whole pattern, not of the targeted steps.
    if (operation?.every) return every(operation.every.n, at(spec, operation.every.operation, prob, rng));
    return eachPass(within(spec, operation, prob, rng));
}

function within(spec, operation, prob, rng) {
    return (pattern) => {
        const slots = slotsOf(pattern);
        const p = typeof prob === 'number' ? prob : 1;
        const chosen = new Set([...new Set(parseSpec(spec, slots.length))].sort((a, b) => a - b).filter(() => !(p < 1) || rng() < p));
        if (!chosen.size) return pattern;

        const targeted = (step) => chosen.has(slots.indexOf(step.slot));
        const operated = operation(pattern.filter(targeted));
        const rest = pattern.filter(step => !targeted(step));
        return [...rest, ...operated].sort((a, b) => a.slot - b.slot);
    };
}

/**
 * Repeats each targeted step count times within that step's own original time slot.
 * @param {number} count 
 * @returns {Operation}
 */
export function stutter(count) {
    const n = countOf(count);
    return (pattern) => pattern.flatMap(step => Array.from({ length: n }, () => shorten(step, n)));
}

/**
 * Plays each targeted step's audio content backwards.
 * @returns {Operation}
 */
export function reverse() {
    return (pattern) => pattern.map(step => ({ ...step, reversed: !step.reversed }));
}

/**
 * Randomly permutes the order of the targeted steps among themselves.
 * @param {() => number} [rng=Math.random] 
 * @returns {Operation}
 */
export function shuffle(rng = Math.random) {
    return (pattern) => {
        const copy = [...pattern];
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return reslot(copy, pattern);
    };
}

/**
 * Mutes the targeted steps (sets muted: true).
 * @returns {Operation}
 */
export function silence() {
    return (pattern) => pattern.map(step => ({ ...step, muted: true }));
}

/**
 * Loops the entire targeted block n times, compressed to fit within that block's original combined duration.
 * @param {number} n 
 * @returns {Operation}
 */
export function repeat(n) {
    const count = countOf(n);
    return (pattern) => reslot(Array.from({ length: count }, () => pattern.map(step => shorten(step, count))).flat(), pattern);
}

/**
 * Euclidean rhythm: distributes `hits` onset pulses as evenly as possible
 * across the targeted block of steps using the Björklund algorithm.
 * Steps that don't land on a pulse are muted (silenced).
 * @param {number} hits   Number of active pulses (onsets).
 * @param {number} steps  Total grid length. If omitted, uses the pattern length.
 * @param {number} [offset=0] Rotates the pattern by this many positions.
 * @returns {Operation}
 */
export function euclid(hits, steps, offset = 0) {
    return (pattern) => {
        if (!pattern.length) return pattern;
        const slots = slotsOf(pattern);
        const S = (typeof steps === 'number' && steps > 0) ? countOf(steps) : slots.length;
        const H = Math.max(0, Math.min(S, Math.round(hits)));

        const pulses = bjorklund(H, S);

        const off = ((offset % S) + S) % S;
        const rotated = pulses.slice(S - off).concat(pulses.slice(0, S - off));

        return pattern.map(step => ({
            ...step,
            muted: step.muted || rotated[slots.indexOf(step.slot) % S] === 0,
        }));
    };
}

function bjorklund(hits, steps) {
    if (hits <= 0) return new Array(steps).fill(0);
    if (hits >= steps) return new Array(steps).fill(1);

    let a = Array.from({ length: hits }, () => [1]);
    let b = Array.from({ length: steps - hits }, () => [0]);

    while (b.length > 1) {
        const n = Math.min(a.length, b.length);
        const paired = [];
        for (let i = 0; i < n; i++) paired.push([...a[i], ...b[i]]);

        const leftoverA = a.slice(n);
        const leftoverB = b.slice(n);

        a = paired;
        b = leftoverA.length ? leftoverA : leftoverB;
    }

    return [...a, ...b].flat();
}

/**
 * Palindrome mirror: plays the targeted block forward then backward, each at half
 * length so both fit the block's own time window.
 * e.g. [A, B, C] → [A, B, C, C, B, A]
 * @returns {Operation}
 */
export function mirror() {
    return (pattern) => pattern.length <= 1 ? pattern
        : reslot([...pattern, ...[...pattern].reverse()].map(step => shorten(step, 2)), pattern);
}

/**
 * Applies an operation only on every n-th cycle of the pattern.
 * For cycles 1..(n-1) the targeted steps play straight; on cycle n the
 * operation fires. The pattern is baked as (n-1) straight copies followed
 * by one operated copy — the whole thing then loops naturally with no
 * worklet changes required.
 * e.g. seq().at("6:8", every(4, stutter(4)))
 *   → steps 6-7 play normally for 3 passes, then stutter on the 4th pass.
 * @param {number} n         Cycle period (must be >= 1).
 * @param {Operation} operation  The operation to fire on the n-th cycle.
 * @returns {Operation}
 */
export function every(n, operation) {
    const apply = (pattern) => {
        const cycles = countOf(n);
        const passes = passesOf(pattern);
        if (!passes.length) return attachMethods([]);
        // Unroll until both this every() and any earlier one come round together.
        let total = cycles;
        while (total % passes.length) total += cycles;
        return attachMethods(Array.from({ length: total }, (_, i) => {
            const pass = passes[i % passes.length];
            return ((i + 1) % cycles ? pass : operation(pass)).map(step => ({ ...step, pass: i }));
        }).flat());
    };
    apply.every = { n, operation };
    return apply;
}

/**
 * Changes playback speed (and pitch) inside each step's own time slot: fast(2) plays
 * the slice twice at double speed, slow(2) plays its first half at half speed.
 */
export function fast(mult = 2) {
    const factor = Math.abs(Number(mult)) || 1;
    return (pattern) => pattern.map(step => ({ ...step, speedMultiplier: (step.speedMultiplier ?? 1) * factor }));
}

export function slow(mult = 2) {
    return fast(1 / (Number(mult) || 1));
}
