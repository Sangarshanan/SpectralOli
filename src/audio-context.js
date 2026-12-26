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

// Shared clock: every track, the clock bar and the recorder read their position from here.
export const beatAt = time => state.anchorBeat + (time - state.anchorTime) * state.bpm / 60;

// Audio time of the first downbeat at or after `time`.
export function nextDownbeat(time) {
    const beat = Math.ceil(beatAt(Math.max(time, state.anchorTime)) / state.beatsPerCycle) * state.beatsPerCycle;
    return state.anchorTime + (beat - state.anchorBeat) * 60 / state.bpm;
}
