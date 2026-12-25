import { TRACK_SPEC_W, TRACK_SPEC_H, TRACK_WAVE_W, TRACK_WAVE_H } from './constants.js';
import { trackLanes } from './dom.js';
import { state } from './state.js';
import { tryCompileDSL, parse, hasSeqStatement, TRANSFORM_NAMES } from './dsl.js';
import { setupWaveformDrag, drawTrackWaveform } from './waveform.js';
import { findSlices } from './warp.js';
import { renderTrackOverlay } from './overlay.js';
import { updateNavigator, toggleCollapse, selectTrack } from './navigator.js';
import { updateMuteSolo, startSingleTrack, scheduleDSLUpdate, setClock } from './playback.js';
import { duplicateTrack, removeTrack } from './tracks.js';
import { isMac } from './shortcuts.js';
import { drawFreqAxis } from './spectrogram.js';
import { createTrackCodeEditor, getTrackCode, setEditorError } from './code-editor.js';

// Lanes scrolled out of the viewport are skipped by the draw loop.
const laneVisibilityObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
        const id = entry.target.dataset.trackId;
        const track = state.tracks.get(id);
        if (track) track.visible = entry.isIntersecting;
    }
}, { rootMargin: '200px 0px' });

// Track DOM builder

const SUGGESTION_GROUPS = {
    entries: [
        [
            { label: 'slicep()', insert: 'slicep 512\nseq("0:")', tooltip: 'slicep n - Percussive slicing', domain: 'global' },
            { label: 'slicem()', insert: 'slicem 2048\nseq("0:")', tooltip: 'slicem n - Melodic slicing', domain: 'global' },
            { label: 'slicee()', insert: 'slicee 16\nseq("0:")', tooltip: 'slicee n - Equal-time slicing', domain: 'global' }
        ],
        [
            { label: 'band()', insert: 'band(200, 4000)', tooltip: 'band(lowHz, highHz) - Filter freq band', domain: 'mask' },
            { label: 'harmonic()', insert: 'harmonic(110, 6, 45)', tooltip: 'harmonic(baseHz, count, [width]) - Harmonic series filter', domain: 'mask' },
            { label: 'low()', insert: 'low(1000)', tooltip: 'low(hz) - Low-pass filter', domain: 'mask' },
            { label: 'high()', insert: 'high(2000)', tooltip: 'high(hz) - High-pass filter', domain: 'mask' }
        ],
        [
            { label: 'fft', insert: 'fft 1024', tooltip: 'fft n - Set the STFT frame size', domain: 'global' },
            { label: 'clock', insert: 'clock 0.5', tooltip: 'clock multiplier - Global speed multiplier', domain: 'global' },
            { label: 'gain', insert: 'gain 1.5', tooltip: 'gain expr - Output gain (dynamic expression allowed)', domain: 'global' }
        ]
    ],
    chain_pattern: [
        [
            { label: '.at()', insert: '.at("0", , 0.5)', tooltip: '.at(spec, op, [prob]) - Apply operation to steps at these positions', offset: -6, domain: 'time' },
            { label: '.every()', insert: '.every(4, )', tooltip: '.every(n, op) - Run operation every n-th cycle', domain: 'time' },
            { label: '.fast()', insert: '.fast(2)', tooltip: '.fast(multiplier) - Speed up sequence loop or steps', domain: 'time' },
            { label: '.slow()', insert: '.slow(2)', tooltip: '.slow(multiplier) - Slow down sequence loop or steps', domain: 'time' }
        ]
    ],
    chain_spectrum: [
        [
            { label: '.blur()', insert: '.blur(0.3, 0.5)', tooltip: '.blur(timeAmt, freqAmt) - Spectral blur', domain: 'transform' },
            { label: '.sgranulate()', insert: '.sgranulate(0.5, 0.8)', tooltip: '.sgranulate(scatter, mix) - Spectral granulation', domain: 'transform' },
            { label: '.scale()', insert: '.scale(1.5, 1.0)', tooltip: '.scale(time, freq, [mix]) - Scale time & frequency', domain: 'transform' },
            { label: '.rotate()', insert: '.rotate(45)', tooltip: '.rotate(degrees, [mix]) - Rotate spectrum', domain: 'transform' },
            { label: '.skew()', insert: '.skew(0.5, 0.0)', tooltip: '.skew(x_skew, y_skew, [mix]) - Skew freq across time', domain: 'transform' }
        ],
        [
            { label: '.transpose()', insert: '.transpose(12)', tooltip: '.transpose(semitones, [mix]) - Pitch shift', domain: 'transform' },
            { label: '+ region', insert: ' + high(4000)', tooltip: '+ region - Add to the frequency mask (saturating union)', domain: 'mask', sameLine: true },
            { label: '- region', insert: ' - band(800, 1200)', tooltip: '- region - Subtract from the frequency mask (clamped)', domain: 'mask', sameLine: true },
            { label: '! negate', insert: '', tooltip: '! - Wrap the mask in a complement (1 - x)', domain: 'mask', wrapNegate: true }
        ]
    ],
    modifiers: [
        [
            { label: 'stutter()', insert: 'stutter(2)', tooltip: 'stutter(n) - Repeat step n times', isModifier: true, domain: 'time' },
            { label: 'silence()', insert: 'silence()', tooltip: 'silence() - Mute targeted steps', isModifier: true, domain: 'time' },
            { label: 'reverse()', insert: 'reverse()', tooltip: 'reverse() - Reverse step audio', isModifier: true, domain: 'time' },
            { label: 'every()', insert: 'every(2, )', tooltip: 'every(n, op) - Run every n-th cycle', isModifier: true, domain: 'time' },
            { label: 'euclid()', insert: 'euclid(k, n, offset)', tooltip: 'euclid(k, n, [offset]) - Euclidean rhythm generator; offset rotates the pattern', isModifier: true, domain: 'time' }
        ],
        [
            { label: 'shuffle()', insert: 'shuffle()', tooltip: 'shuffle([rng]) - Randomize step order', isModifier: true, domain: 'time' },
            { label: 'repeat()', insert: 'repeat(2)', tooltip: 'repeat(n) - Loop targeted block', isModifier: true, domain: 'time' },
            { label: 'mirror()', insert: 'mirror()', tooltip: 'mirror() - Play block forwards, then in reverse order', isModifier: true, domain: 'time' }
        ]
    ]
};

function formatLicense(license) {
    if (!license) return '';
    const lower = license.toLowerCase();
    if (lower.includes('zero') || lower.includes('cc0')) return 'CC0';
    if (lower.includes('by-nc-sa')) return 'CC-BY-NC-SA';
    if (lower.includes('by-nc-nd')) return 'CC-BY-NC-ND';
    if (lower.includes('by-nc')) return 'CC-BY-NC';
    if (lower.includes('by-sa')) return 'CC-BY-SA';
    if (lower.includes('by-nd')) return 'CC-BY-ND';
    if (lower.includes('/by/') || lower === 'attribution') return 'CC-BY';
    if (lower.includes('sampling+')) return 'Sampling+';
    return license.startsWith('http') ? 'CC' : license;
}

// Creates an element with these properties and children.
function el(tag, props, ...children) {
    const element = Object.assign(document.createElement(tag), props);
    element.append(...children);
    return element;
}

export function buildTrackDOM(track) {
    const canvas = (className, width, height) => el('canvas', { className, width, height });

    // Controls column
    const header = el('div', { className: 'track-header' },
        el('button', { className: 'btn-action btn-collapse', title: 'Collapse/expand track', onclick: () => toggleCollapse(track) },
            el('span', { className: 'btn-collapse-icon', textContent: '▾' })),
        el('input', { className: 'track-name', type: 'text', value: track.name, spellcheck: false, onchange: e => {
            track.name = e.target.value;
            updateNavigator();
        } }),
        el('button', { className: 'btn-action btn-duplicate', title: 'Duplicate track', textContent: '⎘', onclick: () => duplicateTrack(track.id) }),
        el('button', { className: 'btn-action btn-remove', title: 'Remove track', textContent: '×', onclick: () => removeTrack(track.id) }),
    );

    const toggle = (className, textContent, flag) => el('button', { className, textContent, onclick: e => {
        track[flag] = !track[flag];
        e.currentTarget.classList.toggle('active', track[flag]);
        updateMuteSolo();
    } });
    const btnsRow = el('div', { className: 'track-buttons' },
        toggle('btn-mute', 'M', 'muted'),
        toggle('btn-solo', 'S', 'solo'),
        el('input', { className: 'track-volume', type: 'range', min: 0, max: 1, step: 0.01, value: track.volume, oninput: e => {
            track.volume = parseFloat(e.target.value);
            updateMuteSolo();
        } }),
    );

    track.waveCanvas = canvas('track-waveform', TRACK_WAVE_W, TRACK_WAVE_H);
    track.waveCtx = track.waveCanvas.getContext('2d');
    setupWaveformDrag(track);

    // How many beats the loop was read as, and a way to correct it.
    const beatsLabel = el('span', { textContent: `${track.loopBeats} beats` });
    const scaleBeats = (textContent, factor, title) => el('button', { className: 'btn-action', textContent, title, onclick: () => {
        const beats = track.loopBeats * factor;
        if (beats < 0.5 || beats > 512) return;
        track.loopBeats = beats;
        beatsLabel.textContent = `${beats} beats`;
        setClock();
    } });
    const beatsRow = el('div', { className: 'track-beats' },
        beatsLabel,
        scaleBeats('÷2', 0.5, 'Plays too slowly: halve the beats'),
        scaleBeats('×2', 2, 'Plays too fast: double the beats'),
    );

    const controls = el('div', { className: 'track-controls' }, header, btnsRow, track.waveCanvas, beatsRow);

    if (track.license) {
        const isUrl = typeof track.license === 'string' && track.license.startsWith('http');
        controls.append(el(isUrl ? 'a' : 'span', {
            className: 'track-license',
            ...(isUrl && { href: track.license, target: '_blank', rel: 'noopener noreferrer' }),
            textContent: formatLicense(track.license),
            title: `License: ${track.license}`,
        }));
    }

    // Spectrogram column
    const preCanvas = canvas('track-spec-pre', TRACK_SPEC_W, TRACK_SPEC_H);
    track.preCtx = preCanvas.getContext('2d');
    const postCanvas = canvas('track-spec-post', TRACK_SPEC_W, TRACK_SPEC_H);
    track.postCtx = postCanvas.getContext('2d');

    const overlaySvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    overlaySvg.classList.add('track-overlay');
    overlaySvg.setAttribute('width', TRACK_SPEC_W);
    overlaySvg.setAttribute('height', TRACK_SPEC_H);
    // The sibling canvases are TRACK_SPEC_W x TRACK_SPEC_H bitmaps that CSS
    // stretches to fill the stack. Without a viewBox the SVG would render its
    // contents 1:1 in CSS pixels instead of stretching with them, leaving the
    // region handles misaligned from the frequencies they mark. Aspect ratio is
    // unconstrained so the overlay tracks the canvases' non-uniform stretch.
    overlaySvg.setAttribute('viewBox', `0 0 ${TRACK_SPEC_W} ${TRACK_SPEC_H}`);
    overlaySvg.setAttribute('preserveAspectRatio', 'none');
    track.overlaySvg = overlaySvg;

    track.preImgData = track.preCtx.createImageData(TRACK_SPEC_W, TRACK_SPEC_H);
    track.prePixels32 = new Uint32Array(track.preImgData.data.buffer);
    track.postImgData = track.postCtx.createImageData(TRACK_SPEC_W, TRACK_SPEC_H);
    track.postPixels32 = new Uint32Array(track.postImgData.data.buffer);

    for (let i = 3; i < track.preImgData.data.length; i += 4) track.preImgData.data[i] = 255;

    // Frequency axis is static content — drawn once here instead of every frame.
    const axisCanvas = canvas('track-spec-axis', TRACK_SPEC_W, TRACK_SPEC_H);
    axisCanvas.style.pointerEvents = 'none';
    drawFreqAxis(axisCanvas.getContext('2d'), TRACK_SPEC_W, TRACK_SPEC_H);

    const specStack = el('div', { className: 'track-spectrogram-stack' }, preCanvas, postCanvas, axisCanvas, overlaySvg);

    // Code column
    const editorHost = el('div', { className: 'track-code' });
    const codeView = createTrackCodeEditor(editorHost, {
        onApply: () => { selectTrack(track.id); applyTrackCode(track); },
        onCursorActivity: () => updateGroup(),
    });
    track.codeView = codeView;

    let activeGroup = 'entries';
    let currentPage = 0;

    const chipsRow = el('div', { className: 'snippet-chips' });

    const pick = (options) => options[Math.floor(Math.random() * options.length)];

    // A random target for .at(): one step, a few steps, one from the end, or two ranges.
    function getRandomSpec(grid) {
        const r = Math.random();
        if (r < 0.35) return `${Math.floor(Math.random() * grid)}`;
        if (r < 0.60) {
            const count = Math.min(grid, Math.random() < 0.5 ? 2 : 3);
            const steps = new Set();
            while (steps.size < count) steps.add(Math.floor(Math.random() * grid));
            return Array.from(steps).sort((a, b) => a - b).join(', ');
        }
        if (r < 0.80) return `-${Math.floor(Math.random() * Math.min(grid, 8)) + 1}`;
        const q = Math.max(2, Math.floor(Math.min(grid, 16) / 4));
        return `0:${q}, ${q * 2}:${Math.min(grid, q * 3)}`;
    }

    function insertSuggestion(item) {
        const val = getTrackCode(codeView);
        let textToInsert = item.insert;
        const grid = Math.min(state.activeTrack?.slices?.length || 16, 32);

        if (item.label === '.at()') {
            textToInsert = `.at("${getRandomSpec(grid)}", , ${pick([0.5, 0.6, 0.7, 0.8, 0.9, 1])})`;
        } else if (item.label === '.every()' || item.label === 'every()') {
            const cycles = pick([2, 3, 4, 6, 8].filter(c => c <= Math.max(4, grid / 2)));
            textToInsert = item.label.replace(')', `${cycles}, )`);
        } else if (textToInsert.includes('\nseq("0:")') && hasSeqStatement(val)) {
            // Slice chips bundle a starter seq("0:"); drop it if one already exists.
            textToInsert = textToInsert.replace('\nseq("0:")', '');
        }

        if (item.isModifier) {
            const { from: start, to: end } = codeView.state.selection.main;
            const newVal = val.slice(0, start) + textToInsert + val.slice(end);
            let newCursor;
            const emptyArg = textToInsert.indexOf(", )");
            if (emptyArg !== -1) {
                newCursor = start + emptyArg + 2;
            } else {
                const nextParen = newVal.indexOf(')', start + textToInsert.length);
                newCursor = nextParen !== -1 ? nextParen + 1 : start + textToInsert.length;
            }
            codeView.dispatch({
                changes: { from: start, to: end, insert: textToInsert },
                selection: { anchor: Math.max(0, Math.min(newCursor, newVal.length)) },
            });
        } else if (item.wrapNegate) {
            // Wraps the last non-empty line (the mask statement) in a complement.
            const lines = val.split('\n');
            let idx = lines.length - 1;
            while (idx >= 0 && !lines[idx].trim()) idx--;
            if (idx < 0) return;
            lines[idx] = `!(${lines[idx].trim()})`;
            const newVal = lines.join('\n');
            codeView.dispatch({
                changes: { from: 0, to: val.length, insert: newVal },
                selection: { anchor: newVal.length },
            });
        } else if (item.sameLine) {
            // Appends directly onto the end of the current (mask) line — no
            // leading dot, no new line, e.g. ` + high(4000)`.
            const newVal = val.trimEnd() + textToInsert;
            codeView.dispatch({
                changes: { from: 0, to: val.length, insert: newVal },
                selection: { anchor: newVal.length },
            });
        } else {
            let insertPos;
            let newVal;
            if (!val.trim()) {
                if (textToInsert.startsWith('.')) textToInsert = textToInsert.slice(1);
                newVal = textToInsert;
                insertPos = 0;
            } else if (textToInsert.startsWith('.')) {
                let trimmed = val.trimEnd();
                if (trimmed.endsWith(';')) trimmed = trimmed.slice(0, -1);
                const lastLine = trimmed.split('\n').at(-1);
                const lastLineIsPipeline = TRANSFORM_NAMES.some(name => new RegExp(`\\b${name}\\s*\\(`).test(lastLine));
                if (item.domain === 'transform' && !lastLineIsPipeline) {
                    // Last line is a mask (or something else) — a transform
                    // pipeline must start on its own line, without the dot.
                    textToInsert = textToInsert.slice(1);
                    insertPos = trimmed.length + 1;
                    newVal = trimmed + '\n' + textToInsert;
                } else {
                    if (trimmed.endsWith('.')) textToInsert = textToInsert.slice(1);
                    insertPos = trimmed.length;
                    newVal = trimmed + textToInsert;
                }
            } else {
                const trimmed = val.trimEnd();
                insertPos = trimmed.length + 1;
                newVal = trimmed + '\n' + textToInsert;
            }
            let newCursor;
            const commaGap = textToInsert.indexOf(", , ");
            const emptyArg = textToInsert.indexOf(", )");
            if (commaGap !== -1) {
                newCursor = insertPos + commaGap + 2;
            } else if (emptyArg !== -1) {
                newCursor = insertPos + emptyArg + 2;
            } else {
                newCursor = insertPos + textToInsert.length + (item.offset || 0);
            }
            codeView.dispatch({
                changes: { from: 0, to: val.length, insert: newVal },
                selection: { anchor: Math.max(0, Math.min(newCursor, newVal.length)) },
            });
        }

        codeView.focus();
        updateGroup();
    }

    function renderSuggestions() {
        const pages = SUGGESTION_GROUPS[activeGroup];
        const chip = (domain, textContent, tooltip, onclick) => {
            const button = el('button', { type: 'button', className: `snippet-chip chip-${domain}`, textContent, onclick });
            button.dataset.tooltip = tooltip;
            return button;
        };
        chipsRow.replaceChildren(...pages[currentPage].map(item => chip(item.domain, item.label, item.tooltip, () => insertSuggestion(item))));

        if (pages.length > 1) {
            const next = (currentPage + 1) % pages.length;
            chipsRow.append(chip('page', `› (${currentPage + 1}/${pages.length})`, `Next page (${next + 1}/${pages.length})`, () => {
                currentPage = next;
                renderSuggestions();
            }));
        }
    }

    function switchGroup(group) {
        if (activeGroup !== group) {
            activeGroup = group;
            currentPage = 0;
            renderSuggestions();
        }
    }

    function updateGroup() {
        const textBefore = getTrackCode(codeView).slice(0, codeView.state.selection.main.head);
        if (/(?:\.(?:at|every)|every)\([^)]*$/.test(textBefore)) {
            switchGroup('modifiers');
        } else if (/(?:seq|slicep|slicem|slicee|at|fast|slow)\b[^\n]*$/.test(textBefore)) {
            switchGroup('chain_pattern');
        } else if (/(?:band|harmonic|low|high|blur|sgranulate|scale|rotate|skew|transpose)\b[^\n]*$/.test(textBefore)) {
            switchGroup('chain_spectrum');
        } else if (!textBefore.trim()) {
            switchGroup('entries');
        }
    }

    renderSuggestions();
    track.errorSpan = el('span', { className: 'code-error' });
    const hint = el('span', { className: 'code-hint', textContent: `${isMac ? 'cmd' : 'ctrl'}+enter to apply · dsl or raw js` });
    const codeWrap = el('div', { className: 'track-code-wrap' }, chipsRow, editorHost, track.errorSpan, hint);

    // Assemble lane
    track.el = el('div', { className: 'track-lane' }, controls, specStack, codeWrap);
    track.el.dataset.trackId = track.id;
    trackLanes.append(track.el);
    track.visible = true;
    laneVisibilityObserver.observe(track.el);
}

export function unobserveTrackLane(track) {
    laneVisibilityObserver.unobserve(track.el);
}

// Applies the code in a track's editor. The first Cmd/Ctrl+Enter also starts the track.
export async function applyTrackCode(track, start = true) {
    const wasPlaying = state.playing;
    const src = getTrackCode(track.codeView).trim();
    let compiled = tryCompileDSL(src);

    track.errorSpan.textContent = compiled.error ?? '';
    track.errorSpan.classList.toggle('visible', !!compiled.error);
    setEditorError(track.codeView, compiled.error);
    if (compiled.error) return;

    track.code = src;

    // Slices always come from the code: without a slicing directive there are none.
    const { pendingSlice } = compiled;
    let slices = null;
    if (pendingSlice?.kind === 'equal') {
        const { n } = pendingSlice;
        slices = Array.from({ length: n }, (_, i) => ({ start: i / n, end: (i + 1) / n }));
    } else if (pendingSlice) {
        slices = await findSlices(track.audioBuffer, pendingSlice);
        // Newer code may have been applied meanwhile, or the track removed.
        if (track.code !== src || !state.tracks.has(track.id)) return;
    }
    track.slices = slices;

    // Compile again so seq() counts the new slices.
    state.activeTrack = track;
    compiled = tryCompileDSL(src);
    scheduleDSLUpdate(track, compiled);
    const stoppedMeanwhile = wasPlaying && !state.playing;
    if (start && !track.isPlaying && !stoppedMeanwhile) startSingleTrack(track);

    renderTrackOverlay(track, parse(src));

    const { seqIndices } = compiled;
    track.activeSliceIndices = seqIndices && new Set(seqIndices.filter(s => !s.muted).map(s => s.sliceIndex));
    drawTrackWaveform(track);
}
