// Listens to loops and re-times them, off the main thread so the page never waits for it.
import FFT from './vendor/fft.js';

const ffts = {};
const getFFT = size => ffts[size] ??= new FFT(size);
const hann = size => Float32Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1)));
const mod = (i, n) => ((i % n) + n) % n;
const sum = values => values.reduce((a, b) => a + b, 0);

// Copies a window of the loop, centred on `centre` and wrapping round its ends.
function readWindow(x, centre, win, out) {
    let i = mod(Math.round(centre) - win.length / 2, x.length);
    for (let j = 0; j < win.length; j++) {
        out[j] = x[i] * win[j];
        if (++i === x.length) i = 0;
    }
}

// ─── Finding hits ────────────────────────────────────────────────────────────

// How strong each frequency is in `count` windows, `step` samples apart.
function spectra(x, size, start, step, count) {
    const fft = getFFT(size), win = hann(size), buf = new Float64Array(size), spec = fft.createComplexArray();
    return Array.from({ length: count }, (_, f) => {
        readWindow(x, start + f * step, win, buf);
        fft.realTransform(spec, buf);
        return Float32Array.from({ length: size / 2 + 1 }, (_, k) => Math.sqrt(spec[2 * k] ** 2 + spec[2 * k + 1] ** 2));
    });
}

// How much louder each frequency from `from` up to `to` got, added up.
function rise(before, now, from, to) {
    let total = 0;
    for (let k = from; k < to; k++) total += Math.max(0, now[k] - before[k]);
    return total;
}

// Where slicep (jumps in the highest frequencies) and slicem (jumps in any) cut the loop,
// as fractions of it.
function findSlices(x, sampleRate, { fftSize, kind }) {
    const hop = fftSize / 4, bins = fftSize / 2 + 1;
    const mags = spectra(x, fftSize, fftSize / 2, hop, Math.max(1, Math.floor((x.length - fftSize) / hop) + 1));
    const treble = Float32Array.from(mags, mag => sum(mag.subarray(Math.floor(0.6 * bins))));
    const rises = Float32Array.from(mags, (mag, f) => f && (kind === 'percussion' ? Math.max(0, treble[f] - treble[f - 1]) : rise(mags[f - 1], mag, 0, bins)));
    const threshold = 1.5 * sum(rises) / rises.length, gap = Math.max(2, Math.ceil(0.05 * sampleRate / hop)), peaks = [];
    rises.forEach((v, f) => {
        if (v > threshold && v > rises[f - 1] && v >= rises[f + 1] && !(f - peaks.at(-1) < gap)) peaks.push(f);
    });
    const starts = [0, ...peaks.map(f => f * hop / x.length)];
    return starts.map((start, i) => ({ start, end: starts[i + 1] ?? 1 }));
}

// ─── Finding the beat ────────────────────────────────────────────────────────

const BANDS = 8;

// How much louder each frequency band gets from one moment to the next.
function onsetBands(x, sampleRate) {
    const size = 2 ** Math.round(Math.log2(sampleRate / 43));
    const frames = Math.max(16, Math.round(x.length / sampleRate / 0.0058));
    const mags = spectra(x, size, 0, x.length / frames, frames);
    const loudest = mags.reduce((max, mag) => Math.max(max, ...mag), 1e-9);
    for (const mag of mags) for (let k = 0; k < mag.length; k++) mag[k] = Math.log1p(1000 / loudest * mag[k]);
    const edge = b => Math.max(1, Math.round(40 * 400 ** (b / BANDS) * size / sampleRate));
    return Array.from({ length: BANDS }, (_, b) => {
        const from = edge(b), to = Math.max(from + 1, edge(b + 1));
        return Float32Array.from(mags, (mag, f) => rise(mags.at(f - 2), mag, from, to) / (to - from));
    });
}

// Scores any tempo by how strongly the hits pulse at it and at its multiples. The weights
// were fitted on 200 loops with a known tempo and tested on 200 others.
function tempoScorer(bands, framesPerSecond, hintBpm) {
    const means = bands.map(band => sum(band) / band.length), overall = sum(means) / BANDS + 1e-9;
    // Even out the bands, but don't blow up nearly silent ones.
    const level = bands[0].map((_, f) => sum(bands.map((band, b) => (band[f] - means[b]) * Math.min(1, 4 * means[b] / overall) / (means[b] + 1e-6))));
    const size = Math.max(2 ** 17, 2 ** Math.ceil(Math.log2(2 * level.length)));
    const fft = getFFT(size), spec = fft.createComplexArray(), padded = new Float32Array(size);
    padded.set(level);
    fft.realTransform(spec, padded);
    const scale = Math.sqrt(sum(level.map(v => v * v)) * level.length / 2) + 1e-9;
    return bpm => {
        const pulse = times => {
            const k = Math.round(times * bpm / 60 / framesPerSecond * size);
            return Math.hypot(spec[2 * k], spec[2 * k + 1]) / scale;
        };
        return -9 * Math.log2(bpm / 99) ** 2 + (Math.abs(bpm / hintBpm - 1) < 0.03 ? 6 : 0)
            + 9.5 * pulse(0.5) + 8 * pulse(1) + 10 * pulse(1.5) + 17.5 * pulse(2) + 25 * pulse(3) + 33 * pulse(4);
    };
}

// Finds the part of the audio that loops, how many beats it holds and where its hits are.
// `beats` skips the search when the length is already known, `hintBpm` only helps it.
function analyse(x, sampleRate, { beats, hintBpm }) {
    const loudest = x.reduce((max, v) => Math.max(max, Math.abs(v)), 0), isSound = v => Math.abs(v) > 0.006 * loudest;
    let first = Math.max(0, x.findIndex(isSound)), last = x.findLastIndex(isSound) + 1 || x.length;
    // Less than 10 ms of silence belongs to the loop, more is padding around it.
    if (beats || first < 0.01 * sampleRate) first = 0;
    if (beats || x.length - last < 0.01 * sampleRate) last = x.length;
    const sound = x.subarray(first, last);

    const bands = onsetBands(sound, sampleRate), frame = sound.length / bands[0].length;
    const rises = bands[0].map((_, f) => sum(bands.map(band => band[f])));
    const threshold = Math.max(2.5 * sum(rises) / rises.length, 0.2 * rises.reduce((a, b) => Math.max(a, b)));
    const gap = 0.04 * sampleRate, near = Math.round(gap / frame), hits = [];
    rises.forEach((v, f) => {
        if (v > threshold && v === Math.max(...rises.subarray(Math.max(0, f - near), f + near + 1))) hits.push(first + Math.round(f * frame));
    });
    // The start always counts as a hit, so that the loop's ends stay joined as they are.
    const loop = (start, end, beats) => ({ start, end, beats, onsets: [0, ...hits.map(hit => hit - start).filter(hit => hit > gap && hit < end - start - gap)] });
    if (beats) return loop(0, x.length, beats);

    // A single hit that dies away has no tempo: it plays once, unstretched.
    const tenth = Math.ceil(sound.length / 10), energy = part => sum(part.map(v => v * v));
    if (loop(first, last).onsets.length === 1 && energy(sound.subarray(-tenth)) < 0.01 * energy(sound.subarray(0, tenth))) {
        return { start: first, end: last, beats: null, onsets: null };
    }

    // Any tempo may win, but one that gives the file a usual number of beats is likelier.
    const score = tempoScorer(bands, sampleRate / frame, hintBpm);
    let best = { points: -Infinity };
    const consider = (bpm, bonus, fit) => {
        if (bpm < 50 || bpm > 200) return;
        const points = score(bpm) + bonus;
        if (points > best.points) best = { points, bpm, ...fit };
    };
    for (let bpm = 50; bpm < 200; bpm *= 1.0005) consider(bpm, 0);
    for (const start of [0, first]) for (const end of [x.length, last]) {
        for (const beats of [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128]) {
            consider(beats * 60 * sampleRate / (end - start), Number.isInteger(Math.log2(beats)) ? 3.7 : 2.3, { start, end, beats });
        }
    }
    if (best.beats) return loop(best.start, best.end, best.beats);

    // Cut from something longer: start on the strongest beat phase, unless the audio already
    // starts on a strong one, and keep the whole bars that hold every hit.
    const beat = 60 / best.bpm * sampleRate;
    const phases = Array.from({ length: Math.floor(beat / frame) }, (_, p) => {
        let total = 0;
        for (let f = p; f < rises.length; f += beat / frame) total += rises[Math.floor(f)];
        return total;
    });
    const strongest = Math.max(...phases);
    const start = phases[0] > strongest / 2 ? first : first + Math.round(phases.indexOf(strongest) * frame);
    const lastHit = ((hits.at(-1) ?? start) - start) / beat, room = (x.length - start) / beat;
    const bars = Math.min(Math.ceil((lastHit + 0.25) / 4), Math.floor((room + 0.5) / 4));
    const count = 4 * bars || Math.max(1, Math.round(room));
    return loop(start, Math.round(start + count * beat), count);
}

// ─── Changing the tempo ──────────────────────────────────────────────────────

// Which loop position each output position plays: a straight copy for half a window either
// side of every onset, so hits stay sharp, and stretched in between.
function timeMap(onsets, from, to, halfWindow) {
    const ratio = to / from, source = [], target = [];
    onsets.forEach((onset, i) => {
        const before = onset - (onsets[i - 1] ?? onsets.at(-1) - from);
        const after = (onsets[i + 1] ?? onsets[0] + from) - onset;
        const room = 0.45 * Math.min(1, ratio); // leaves a little to stretch between onsets
        const pre = Math.min(halfWindow, before * room), post = Math.min(halfWindow, after * room);
        source.push(onset - pre, onset + post);
        target.push(onset * ratio - pre, onset * ratio + post);
    });
    source.push(source[0] + from);
    target.push(target[0] + to);
    return t => {
        const laps = Math.floor((t - target[0]) / to);
        t -= laps * to;
        const i = target.findLastIndex((at, i) => at <= t && i < target.length - 1);
        return laps * from + source[i] + (t - target[i]) / (target[i + 1] - target[i] || 1) * (source[i + 1] - source[i]);
    };
}

// Phase vocoder over a circular loop. Each frame is turned to carry on from the last one:
// every spectral peak, with the bins around it, by the angle between what was just played
// and what came just before it in the source. A peak that has just appeared is a new sound,
// so it keeps its own phase.
function stretch(x, sampleRate, { onsets, length }) {
    if (Math.abs(length / x.length - 1) < 0.001) return x.slice(); // already at this tempo
    const size = 2 ** Math.round(Math.log2(sampleRate / 10.8)), half = size / 2; // 4096 at 44.1 and 48 kHz
    const frames = Math.max(4, Math.round(4 * length / size)), timeOf = frame => Math.round(frame * length / frames);
    const fft = getFFT(size), win = hann(size).map(Math.sqrt), buf = new Float32Array(size);
    const [now, before, played, wave] = Array.from({ length: 4 }, () => fft.createComplexArray());
    const loud = new Float32Array(half + 3), out = new Float32Array(length), weight = new Float32Array(length);
    const sourceAt = timeMap(onsets, x.length, length, half);
    const power = (spec, k) => spec[2 * k] ** 2 + spec[2 * k + 1] ** 2;
    const angle = (spec, k) => Math.atan2(spec[2 * k + 1], spec[2 * k]);

    for (let frame = -4; frame < frames; frame++) { // four extra to settle into the loop
        const time = timeOf(frame), position = sourceAt(time);
        readWindow(x, position, win, buf);
        fft.realTransform(now, buf);
        readWindow(x, position - (time - timeOf(frame - 1)), win, buf);
        fft.realTransform(before, buf);

        for (let k = 0; k <= half; k++) loud[k] = power(now, k);
        const peaks = [];
        for (let k = 0; k <= half; k++) {
            if (!(loud[k] <= loud[k - 1] || loud[k] <= loud[k - 2] || loud[k] < loud[k + 1] || loud[k] < loud[k + 2])) peaks.push(k);
        }
        let from = 0;
        peaks.forEach((peak, i) => {
            const to = i + 1 < peaks.length ? Math.ceil((peak + peaks[i + 1]) / 2) : half + 1;
            const turn = loud[peak] < 2.25 * power(before, peak) ? angle(played, peak) - angle(before, peak) : 0;
            const re = Math.cos(turn), im = Math.sin(turn);
            for (; from < to; from++) {
                const [a, b] = [now[2 * from], now[2 * from + 1]];
                played[2 * from] = a * re - b * im;
                played[2 * from + 1] = a * im + b * re;
            }
        });
        if (frame < 0) continue;

        fft.completeSpectrum(played);
        fft.inverseTransform(wave, played);
        for (let j = 0, i = mod(time - half, length); j < size; j++) {
            out[i] += wave[2 * j] * win[j];
            weight[i] += win[j] ** 2;
            if (++i === length) i = 0;
        }
    }
    return out.map((v, i) => v / (weight[i] || 1));
}

const jobs = { analyse, stretch, findSlices };
globalThis.onmessage = ({ data: { job, x, sampleRate, ...options } }) => {
    const result = jobs[job](x, sampleRate, options);
    postMessage(result, result.buffer ? [result.buffer] : []);
};
