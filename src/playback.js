import { playBtn, trackNavigator } from './dom.js';
import { state } from './state.js';
import { drawLoop } from './spectrogram.js';
import { CLOCK_DEFAULTS } from './dsl.js';
import { sendSlicesToWorklet } from './waveform.js';
import { beatAt, nextDownbeat } from './audio-context.js';

// Clock: a track spans its own musical length (loopBeats) instead of the global
// beatsPerCycle, so multi-bar loops play at their true tempo, and retempoing is
// idempotent since rate is derived fresh from (bpm, loopBeats) each time.
// null loopBeats falls back to the global cycle length (unmetered material).

export function sendClockToWorklet(track) {
    track.workletNode.port.postMessage({
        type: 'updateClock',
        bpm: state.bpm,
        beatsPerCycle: state.beatsPerCycle,
        loopBeats: track.loopBeats ?? null,
        anchorBeat: state.anchorBeat,
        anchorTime: state.anchorTime,
    });
}

// Tempo changes take effect on the next downbeat, where the beat count carries on
// at the new rate — so every track changes together and nothing jumps.
export function setClock(bpm, beatsPerCycle) {
    const now = state.audioCtx?.currentTime ?? 0;
    if (state.anchorTime <= now) {
        const time = nextDownbeat(now + 0.25); // longer than the largest fft window
        state.anchorBeat = Math.round(beatAt(time));
        state.anchorTime = time;
    }
    state.bpm = bpm;
    state.beatsPerCycle = beatsPerCycle;
    for (const track of state.tracks.values()) sendClockToWorklet(track);
}

// Pushes a compiled DSL result to a track's worklet — shared by applyTrackCode
// and duplicateTrack so the two call sites can't drift out of sync.
export function sendCompiledDSLToWorklet(track, compiled) {
    const { port } = track.workletNode;
    const { code, blur, clockMod, sgranulate, scale, rotate, skew, transpose, seqIndices, fftSize } = compiled;

    port.postMessage({ type: 'updateFFT', size: fftSize ?? 1024 });
    port.postMessage({ type: 'updateClockMod', clockMod: clockMod || CLOCK_DEFAULTS });
    port.postMessage({ type: 'updateCode', code });
    port.postMessage({ type: 'updateBlur', freqAmt: blur?.freqAmt ?? 0, timeAmt: blur?.timeAmt ?? 0, mix: blur?.mix ?? 1 });
    port.postMessage({ type: 'updateGranulate', params: sgranulate });
    port.postMessage({ type: 'updateScale', params: scale });
    port.postMessage({ type: 'updateRotate', params: rotate });
    port.postMessage({ type: 'updateSkew', params: skew });
    port.postMessage({ type: 'updateTranspose', params: transpose });
    sendSlicesToWorklet(track);
    port.postMessage({ type: 'updateSeq', indices: seqIndices });
}

// Schedules a compiled DSL payload for the next downbeat. If the transport isn't
// running it applies immediately (nothing to sync to); otherwise it's stashed on
// the track and the worklet is told to flush it via 'applyPending' on the downbeat.
export function scheduleDSLUpdate(track, compiled, wasAlreadyPlaying = false) {
    if (!wasAlreadyPlaying) {
        // Not running yet — apply now rather than waiting for a downbeat that won't come.
        track.pendingCompiledDSL = null; // an older update may still be waiting from before a stop
        sendCompiledDSLToWorklet(track, compiled);
        return;
    }
    // Already playing — defer to the next downbeat to avoid a mid-bar glitch.
    track.pendingCompiledDSL = compiled;
    track.workletNode.port.postMessage({ type: 'setPendingUpdate' });
}


// Starts one track, and the transport with it if nothing was playing yet.
export function startSingleTrack(track) {
    if (state.audioCtx.state === 'suspended') state.audioCtx.resume();

    sendClockToWorklet(track);
    track.workletNode.port.postMessage({
        type: 'updateClockMod',
        clockMod: track.clockMod || CLOCK_DEFAULTS,
    });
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
