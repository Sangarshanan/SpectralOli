import { playBtn, trackNavigator } from './dom.js';
import { state } from './state.js';
import { drawLoop } from './spectrogram.js';
import { beatAt, nextDownbeat } from './audio-context.js';
import { renderLoop } from './warp.js';

// Clock: a track spans its own musical length (loopBeats), so loops of any length stay in
// step. `rendered` is what renderLoop() returns: audio and clock change at the same moment.
export function sendClockToWorklet(track, rendered) {
    const { bpm, beatsPerCycle, anchorBeat, anchorTime } = state;
    track.workletNode.port.postMessage(
        { type: 'updateClock', bpm, beatsPerCycle, anchorBeat, anchorTime, ...rendered },
        [rendered.audio.buffer],
    );
}

// Changes the tempo, the beats per bar or a loop's length on the next downbeat, once every
// loop is rendered for it. The beat count carries on, so all tracks change together.
let wanted = { bpm: state.bpm, beatsPerCycle: state.beatsPerCycle };
export let clockReady; // resolves once the latest change is in place
export const setClock = change => clockReady = changeClock(change);

async function changeClock(change) {
    const clock = wanted = { ...wanted, ...change };
    const loops = new Map();
    for (const track of state.tracks.values()) { // also visits tracks added while it waits
        loops.set(track, await renderLoop(track, clock.bpm));
        if (clock !== wanted) return; // a newer change takes over
    }

    const now = state.audioCtx?.currentTime ?? 0;
    if (state.anchorTime <= now) {
        const time = nextDownbeat(now + 0.25); // longer than the largest fft window
        state.anchorBeat = Math.round(beatAt(time));
        state.anchorTime = time;
    }
    Object.assign(state, clock);
    for (const [track, rendered] of loops) sendClockToWorklet(track, rendered);
}

// Pushes a compiled DSL result to a track's worklet.
export function sendCompiledDSLToWorklet(track, compiled) {
    const { port } = track.workletNode;
    const { code, blur, clockMod, sgranulate, scale, rotate, skew, transpose, seqIndices, fftSize } = compiled;

    port.postMessage({ type: 'updateFFT', size: fftSize ?? 1024 });
    port.postMessage({ type: 'updateClockMod', clockMod });
    port.postMessage({ type: 'updateCode', code });
    port.postMessage({ type: 'updateBlur', freqAmt: blur?.freqAmt ?? 0, timeAmt: blur?.timeAmt ?? 0, mix: blur?.mix ?? 1 });
    port.postMessage({ type: 'updateGranulate', params: sgranulate });
    port.postMessage({ type: 'updateScale', params: scale });
    port.postMessage({ type: 'updateRotate', params: rotate });
    port.postMessage({ type: 'updateSkew', params: skew });
    port.postMessage({ type: 'updateTranspose', params: transpose });
    port.postMessage({ type: 'updateSlices', slices: track.slices });
    port.postMessage({ type: 'updateSeq', indices: seqIndices });
}

// Applies compiled code at once on a stopped track, on the next downbeat on a playing one:
// it is stashed on the track until the worklet asks for it with 'applyPending'.
export function scheduleDSLUpdate(track, compiled) {
    track.pendingCompiledDSL = track.isPlaying ? compiled : null;
    if (track.isPlaying) track.workletNode.port.postMessage({ type: 'setPendingUpdate' });
    else sendCompiledDSLToWorklet(track, compiled);
}

// Starts one track, and the transport with it if nothing was playing yet.
export function startSingleTrack(track) {
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    track.workletNode.port.postMessage({ type: 'play' });
    track.isPlaying = true;

    if (state.playing) return;
    state.playing = true;
    playBtn.textContent = '■ Stop All';
    playBtn.classList.add('active');

    if (!state.rafRunning) {
        state.rafRunning = true;
        requestAnimationFrame(drawLoop);
    }
}

export function startAllTracks() {
    for (const track of state.tracks.values()) startSingleTrack(track);
}

export function stopAllTracks() {
    for (const track of state.tracks.values()) {
        track.workletNode.port.postMessage({ type: 'stop' });
        track.isPlaying = false;
    }

    state.playing = false;
    state.rafRunning = false;
    playBtn.textContent = '▶ Play All';
    playBtn.classList.remove('active');
}

// Pause the draw loop while the tab is hidden; resume on return if still playing.
document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
        state.rafRunning = false;
    } else if (state.playing && !state.rafRunning) {
        state.rafRunning = true;
        requestAnimationFrame(drawLoop);
    }
});

// Mute / Solo

export function updateMuteSolo() {
    const anySolo = [...state.tracks.values()].some(t => t.solo);
    for (const t of state.tracks.values()) {
        const audible = anySolo ? t.solo && !t.muted : !t.muted;
        t.gainNode.gain.value = audible ? t.volume : 0;
    }
    trackNavigator.querySelectorAll('.nav-pill').forEach(pill => {
        const t = state.tracks.get(pill.dataset.trackId);
        if (t) pill.classList.toggle('muted', t.muted || (anySolo && !t.solo));
    });
}
