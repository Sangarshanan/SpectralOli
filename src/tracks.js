import { UI_BANDS, TRACK_SPEC_W } from './constants.js';
import { state } from './state.js';
import { ensureAudioCtx } from './audio-context.js';
import { findLoop, renderLoop } from './warp.js';
import { drawTrackWaveform, sendLoopPointsToWorklet } from './waveform.js';
import { updatePlayButton, updateNavigator, scrollToTrack } from './navigator.js';
import { updateMuteSolo, sendClockToWorklet, sendCompiledDSLToWorklet, startSingleTrack, stopAllTracks } from './playback.js';
import { buildTrackDOM, unobserveTrackLane, applyTrackCode } from './track-dom.js';
import { setTrackCode } from './code-editor.js';

// Track creation

function createTrackId() {
    return crypto.randomUUID
        ? crypto.randomUUID()
        : `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// `loop` is what findLoop() returns.
export async function createTrack(loop, name, initialVolume = 1, license = null) {
    let bpm, rendered;
    while (bpm !== state.bpm) { // again if the tempo changes while rendering
        bpm = state.bpm;
        rendered = await renderLoop(loop, bpm);
    }

    const id = createTrackId();

    const workletNode = new AudioWorkletNode(state.audioCtx, 'spectral-coder-processor', {
        outputChannelCount: [1],
    });
    const gainNode = state.audioCtx.createGain();
    gainNode.gain.value = initialVolume;
    workletNode.connect(gainNode);
    gainNode.connect(state.masterGain);

    const timeCols = TRACK_SPEC_W;
    const visPreData = Array.from({ length: timeCols }, () => new Float32Array(UI_BANDS));
    const visPostData = Array.from({ length: timeCols }, () => new Float32Array(UI_BANDS));

    workletNode.port.onmessage = ({ data }) => {
        if (data.type === 'renderBatch') {
            const track = state.tracks.get(id);
            if (!track) return;
            for (const frame of data.frames) {
                track.visPreData[track.visHead].set(frame.pre);
                track.visPostData[track.visHead].set(frame.post);
                track.visHead = (track.visHead + 1) % timeCols;
            }
        } else if (data.type === 'applyPending') {
            // The worklet detected the downbeat and is asking us to flush the
            // pending compiled DSL. Apply it now — sendCompiledDSLToWorklet
            // posts each update message synchronously so they are processed
            // before the next process() call.
            const track = state.tracks.get(id);
            if (track && track.pendingCompiledDSL) {
                sendCompiledDSLToWorklet(track, track.pendingCompiledDSL);
                track.pendingCompiledDSL = null;
            }
        }
    };

    const track = {
        id,
        name: name || 'untitled',
        license,
        ...loop, // audioBuffer, loopBeats, onsets
        workletNode,
        gainNode,
        volume: initialVolume,
        muted: false,
        solo: false,
        loopStartRatio: 0,
        loopEndRatio: 1,
        code: '',
        visHead: 0,
        visPreData,
        visPostData,
        dragging: null,
        collapsed: false,
        isPlaying: false,
        slices: null,
        activeSliceIndices: null,
        pendingCompiledDSL: null,  // compiled DSL payload waiting for the next downbeat
    };

    state.tracks.set(id, track);

    sendLoopPointsToWorklet(track);
    sendClockToWorklet(track, rendered);
    buildTrackDOM(track);
    drawTrackWaveform(track);
    updatePlayButton();
    updateNavigator();

    return track;
}

// Track removal

export function removeTrack(id) {
    const track = state.tracks.get(id);
    if (!track) return;

    track.workletNode.port.postMessage({ type: 'stop' });
    track.workletNode.disconnect();
    track.gainNode.disconnect();

    unobserveTrackLane(track);
    track.el.remove();

    state.tracks.delete(id);
    if (![...state.tracks.values()].some(t => t.isPlaying)) stopAllTracks();

    updateMuteSolo();
    updatePlayButton();
    updateNavigator();
}

// Track duplication

export async function duplicateTrack(sourceTrackId) {
    const src = state.tracks.get(sourceTrackId);
    if (!src) return;

    const baseName = src.name.replace(/\s*\(\d+\)$/, '');
    let copyNum = 2;
    for (const t of state.tracks.values()) {
        const m = t.name.match(new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*\\((\\d+)\\))?$`));
        if (m) copyNum = Math.max(copyNum, (parseInt(m[1]) || 1) + 1);
    }

    const { audioBuffer, loopBeats, onsets } = src;
    const newTrack = await createTrack({ audioBuffer, loopBeats, onsets }, `${baseName} (${copyNum})`, 1, src.license);

    newTrack.loopStartRatio = src.loopStartRatio;
    newTrack.loopEndRatio = src.loopEndRatio;
    sendLoopPointsToWorklet(newTrack);

    setTrackCode(newTrack.codeView, src.code);
    await applyTrackCode(newTrack, false); // redraws its waveform too

    scrollToTrack(newTrack.id);
}

// Load track from raw audio bytes

// Freshly imported loops land quiet rather than at full volume: a performer
// bringing in a new loop mid-set is auditioning it against what's already
// playing, not replacing it outright, so it shouldn't jump in at the same
// level as a track that's been faded up deliberately.
const IMPORT_DEFAULT_VOLUME = 0.12;

export async function addTrackFromArrayBuffer(rawArrayBuffer, trackName, sourceBpm = null, license = null) {
    await ensureAudioCtx();
    const buffer = await state.audioCtx.decodeAudioData(rawArrayBuffer);

    const loop = await findLoop(buffer, { hintBpm: sourceBpm });
    const track = await createTrack(loop, trackName, IMPORT_DEFAULT_VOLUME, license);

    // Do not automatically start playback when a new loop is added.
    scrollToTrack(track.id);
}

// Recorded loops already have an exact musical length, unlike uploaded files
// whose tempo may be unknown. Keep this entry point separate so recording can
// join a running transport immediately without changing import behaviour.
export async function addRecordedTrack(audioBuffer, trackName, loopBeats, startPlaying) {
    const track = await createTrack(await findLoop(audioBuffer, { beats: loopBeats }), trackName, IMPORT_DEFAULT_VOLUME);

    if (startPlaying) startSingleTrack(track);
    scrollToTrack(track.id);
}
