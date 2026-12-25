import { state } from './state.js';

let recorderWorkletPromise = null;

// AudioContext bootstrap

export async function ensureAudioCtx() {
    if (state.audioCtx) return;
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    state.masterGain = state.audioCtx.createGain();
    state.masterAnalyser = state.audioCtx.createAnalyser();
    state.masterAnalyser.fftSize = 1024;
    state.masterAnalyser.smoothingTimeConstant = 0.3;
    state.masterGain.connect(state.masterAnalyser);
    state.masterAnalyser.connect(state.audioCtx.destination);

    state.masterFreqData = new Float32Array(state.masterAnalyser.frequencyBinCount);

    await state.audioCtx.audioWorklet.addModule('/spectral-worklet.js');
}

// Load capture support lazily so a recording-only browser limitation cannot
// prevent the existing player from booting.
export async function ensureLoopRecorderWorklet() {
    await ensureAudioCtx();
    if (!recorderWorkletPromise) {
        recorderWorkletPromise = state.audioCtx.audioWorklet
            .addModule('/loop-recorder-worklet.js')
            .catch(err => {
                recorderWorkletPromise = null;
                throw err;
            });
    }
    await recorderWorkletPromise;
}

// Loop length estimation — a loop's beat count is a more reliable playback
// anchor than its stated BPM, letting the clock retempo non-destructively.

const BEAT_GRID = [1, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64];

// Log-domain distance so the tolerance is proportional, not absolute.
function snapToBeatGrid(rawBeats) {
    let beats = BEAT_GRID[0];
    let err = Infinity;
    for (const candidate of BEAT_GRID) {
        const d = Math.abs(Math.log2(rawBeats / candidate));
        if (d < err) { err = d; beats = candidate; }
    }
    return { beats, err };
}

/**
 * Derive a loop's length in beats from its duration and stated source tempo.
 * Returns null when the audio doesn't sit convincingly on the grid (one-shots,
 * unmetered recordings, bad metadata) so the caller can fall back rather than
 * warp to an invented tempo. Octave errors in automated BPM metadata are left
 * to an explicit user override — silently re-interpreting a tempo that doesn't
 * fit produces confident wrong answers on exactly the material least suited to
 * being warped.
 * @param {number} durationSec
 * @param {number} sourceBpm
 * @returns {number|null} Beat count, or null when the loop doesn't fit the grid.
 */
export function deriveLoopBeats(durationSec, sourceBpm) {
    if (!(durationSec > 0) || !(sourceBpm > 0)) return null;

    const rawBeats = durationSec * sourceBpm / 60;
    // Below 2 beats it's a one-shot; above 96 it's an arrangement/stem.
    if (rawBeats < 2 || rawBeats > 96) return null;

    const { beats, err } = snapToBeatGrid(rawBeats);
    // ~5.7% tolerance — beyond that the metadata doesn't describe this audio.
    return err < 0.08 ? beats : null;
}

// Shared clock: every track, the clock bar and the recorder read their position from here.
export const beatAt = time => state.anchorBeat + (time - state.anchorTime) * state.bpm / 60;

// Audio time of the first downbeat at or after `time`.
export function nextDownbeat(time) {
    const beat = Math.ceil(beatAt(Math.max(time, state.anchorTime)) / state.beatsPerCycle) * state.beatsPerCycle;
    return state.anchorTime + (beat - state.anchorBeat) * 60 / state.bpm;
}
