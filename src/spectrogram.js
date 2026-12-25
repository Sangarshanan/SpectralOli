import { UI_BANDS, TRACK_SPEC_W, TRACK_SPEC_H, DEFAULT_NYQUIST } from './constants.js';
import { LUTS } from './palette.js';
import { clockFill, masterCanvas, masterStack, paletteSelect } from './dom.js';
import { state } from './state.js';
import { beatAt } from './audio-context.js';

// Pre-computed pixel row bounds per frequency band, packed as [top, bottom] pairs.
function computeBandRows(height) {
    const rowH = height / UI_BANDS;
    const rows = new Int32Array(UI_BANDS * 2);
    for (let b = 0; b < UI_BANDS; b++) {
        rows[b * 2]     = Math.floor((UI_BANDS - 1 - b) * rowH);
        rows[b * 2 + 1] = Math.floor((UI_BANDS     - b) * rowH);
    }
    return rows;
}

const trackBandRows = computeBandRows(TRACK_SPEC_H);

// Master canvas init

export function initMasterCanvas() {
    const rect = masterStack.getBoundingClientRect();
    state.masterW = Math.floor(rect.width) || Math.max(900, window.innerWidth - 80);
    state.masterH = Math.floor(rect.height) || 220;
    masterCanvas.width  = state.masterW;
    masterCanvas.height = state.masterH;

    const ctx = masterCanvas.getContext('2d');
    state.masterImgData  = ctx.createImageData(state.masterW, state.masterH);
    state.masterPixels32 = new Uint32Array(state.masterImgData.data.buffer);

    state.masterVisData = Array.from({ length: state.masterW }, () => new Float32Array(UI_BANDS));
    state.masterVisHead = 0;
    state.masterBandRows = computeBandRows(state.masterH);

    // Frequency axis is a static layer, redrawn only on init/resize.
    if (!state.masterAxisCanvas) {
        state.masterAxisCanvas = document.createElement('canvas');
        state.masterAxisCanvas.className = 'master-axis-layer';
        state.masterAxisCanvas.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;';
        masterStack.appendChild(state.masterAxisCanvas);
    }
    state.masterAxisCanvas.width  = state.masterW;
    state.masterAxisCanvas.height = state.masterH;
    drawFreqAxis(state.masterAxisCanvas.getContext('2d'), state.masterW, state.masterH);
}

// Frequency axis labels

export function drawFreqAxis(ctx, w, h) {
    const nyq   = state.audioCtx ? state.audioCtx.sampleRate / 2 : DEFAULT_NYQUIST;
    const ticks = [100, 500, 1000, 2000, 5000, 10000, 20000];
    ctx.save();
    ctx.font = '7px monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (const hz of ticks) {
        if (hz > nyq) continue;
        const y = h * (1 - hz / nyq);
        ctx.strokeStyle = 'rgba(255,255,255,0.04)';
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 6]);
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = 'rgba(255,255,255,0.2)';
        ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : `${hz}`, w - 3, y);
    }
    ctx.restore();
}

// Paints a ring buffer of band magnitudes, oldest column first, into a W-wide pixel buffer.
function paintColumns(pixels, W, columns, head, bandRows, lut, vizMax) {
    for (let x = 0; x < W; x++) {
        const frame = columns[(head + x) % W];
        for (let b = 0; b < UI_BANDS; b++) {
            const mag = frame[b];
            if (mag < 0.0001) continue;
            const ti    = Math.min(255, Math.floor(256 * Math.pow(mag / vizMax, 0.4))) * 3;
            const color = 0xFF000000 | (lut[ti + 2] << 16) | (lut[ti + 1] << 8) | lut[ti];
            const yBot  = bandRows[b * 2 + 1];
            for (let row = bandRows[b * 2]; row < yBot; row++) pixels[row * W + x] = color;
        }
    }
}

const activeLut = () => LUTS[paletteSelect.value];

// Per-track spectrogram: the untouched signal in grey under the processed one in colour.

function drawTrackSpectrogram(track) {
    track.prePixels32.fill(0xFF000000);
    paintColumns(track.prePixels32, TRACK_SPEC_W, track.visPreData, track.visHead, trackBandRows, LUTS.grey, 1);
    track.preCtx.putImageData(track.preImgData, 0, 0);

    track.postPixels32.fill(0);
    paintColumns(track.postPixels32, TRACK_SPEC_W, track.visPostData, track.visHead, trackBandRows, activeLut(), 1);
    track.postCtx.putImageData(track.postImgData, 0, 0);
}

// Master spectrogram

function drawMasterSpectrogram() {
    state.masterAnalyser.getFloatFrequencyData(state.masterFreqData);

    const col     = state.masterVisData[state.masterVisHead];
    const binSize = state.masterFreqData.length / UI_BANDS;
    for (let b = 0; b < UI_BANDS; b++) {
        let maxVal = -Infinity;
        const start = Math.floor(b * binSize);
        const end   = Math.min(Math.floor((b + 1) * binSize), state.masterFreqData.length);
        for (let k = start; k < end; k++) {
            if (state.masterFreqData[k] > maxVal) maxVal = state.masterFreqData[k];
        }
        col[b] = Math.pow(10, Math.max(maxVal, -100) / 20);
    }
    state.masterVisHead = (state.masterVisHead + 1) % state.masterW;

    let maxMag = 0;
    for (let x = 0; x < state.masterW; x++) {
        const frame = state.masterVisData[x];
        for (let b = 0; b < UI_BANDS; b++) {
            if (frame[b] > maxMag) maxMag = frame[b];
        }
    }
    state.masterVizMax += (Math.max(maxMag, 0.001) - state.masterVizMax) * 0.05;

    state.masterPixels32.fill(0xFF000000);
    paintColumns(state.masterPixels32, state.masterW, state.masterVisData, state.masterVisHead, state.masterBandRows, activeLut(), state.masterVizMax);
    masterCanvas.getContext('2d').putImageData(state.masterImgData, 0, 0);
}

// Clock UI

function updateClockUI() {
    const cycles = beatAt(state.audioCtx.currentTime) / state.beatsPerCycle;
    const masterPhase = cycles - Math.floor(cycles);
    clockFill.style.transform = `scaleX(${masterPhase})`;
}

// Animation loop, capped at 30fps — well above STFT hop rate (~11ms) so it reads identically while halving redraw work on 60/120Hz displays.
const REDRAW_INTERVAL_MS = 1000 / 30;
let lastDrawTime = 0;

export function drawLoop(now) {
    if (!state.rafRunning) return;

    if (now - lastDrawTime >= REDRAW_INTERVAL_MS) {
        lastDrawTime = now;
        updateClockUI();
        for (const track of state.tracks.values()) {
            if (!track.collapsed && track.visible !== false) drawTrackSpectrogram(track);
        }
        drawMasterSpectrogram();
    }
    requestAnimationFrame(drawLoop);
}
