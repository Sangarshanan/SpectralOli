// Main-thread side of warp-worker.js.
import { state } from './state.js';

const worker = new Worker('/warp-worker.js', { type: 'module' });
const waiting = []; // answers come back in the order they were asked for

worker.onmessage = ({ data }) => waiting.shift().resolve(data);
worker.onerror = error => waiting.shift()?.reject(error);

const run = (job, audioBuffer, options) => new Promise((resolve, reject) => {
    worker.postMessage({ job, x: audioBuffer.getChannelData(0), sampleRate: audioBuffer.sampleRate, ...options });
    waiting.push({ resolve, reject });
});

// Where slicep (kind 'percussion') and slicem ('melodic') cut the loop.
export const findSlices = (audioBuffer, options) => run('findSlices', audioBuffer, options);

// Cuts the audio down to the part that loops, and works out how many beats that is unless
// `beats` says so. `hintBpm` is the tempo its name or description claims. A single hit gets
// whole bars to itself and no onsets, which means it is never stretched.
export async function findLoop(audioBuffer, options) {
    const { start, end, beats, onsets } = await run('analyse', audioBuffer, options);
    const { sampleRate } = audioBuffer, beatsPerSample = state.bpm / 60 / sampleRate;
    let length = end - start, loopBeats = beats;
    if (beats) {
        // A loop that would play over 1.5x faster or slower goes in half or double time instead.
        const octaves = Math.log2(length * beatsPerSample / beats);
        if (Math.abs(octaves) > Math.log2(1.5)) loopBeats *= 2 ** Math.round(octaves);
    } else {
        loopBeats = Math.ceil(length * beatsPerSample / state.beatsPerCycle) * state.beatsPerCycle;
        length = Math.round(loopBeats / beatsPerSample);
    }
    const loop = state.audioCtx.createBuffer(1, length, sampleRate);
    loop.copyToChannel(audioBuffer.getChannelData(0).subarray(start, end), 0);
    return { audioBuffer: loop, loopBeats, onsets };
}

// The loop at another tempo with its pitch unchanged. Past 4x either way the engine makes
// up the rest by playing it faster or slower.
export async function renderLoop({ audioBuffer, loopBeats, onsets }, bpm) {
    const { length, sampleRate } = audioBuffer;
    const wanted = Math.max(1, Math.round(loopBeats * 60 / bpm * sampleRate));
    if (onsets) {
        const stretched = { onsets, length: Math.max(length >> 2, Math.min(length * 4, wanted)) };
        return { audio: await run('stretch', audioBuffer, stretched), loopBeats };
    }
    const audio = new Float32Array(wanted);
    audio.set(audioBuffer.getChannelData(0).subarray(0, wanted));
    return { audio, loopBeats };
}
