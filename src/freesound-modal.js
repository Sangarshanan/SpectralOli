// Freesound search. Results are dots on a map, where loops that sound alike are close together.
import { el } from './dom.js';
import { formatLicense } from './track-dom.js';
import { layoutLoops, MAP_W, MAP_H } from './loop-map.js';

const SEARCH_FIELDS = 'id,name,username,duration,license,previews,bpm,images,brightness,onset_count,tonality,tonality_confidence,sim_laion_clap';
const PAGE_SIZE = 150; // the most Freesound returns at once
const MAX_ZOOM = 10;
const HOVER_DELAY = 90; // ms, so crossing the map doesn't play every dot on the way

// Listening wants the smallest file, loading a track the best one.
const PREVIEW_QUALITY = ['preview-lq-mp3', 'preview-lq-ogg', 'preview-hq-mp3', 'preview-hq-ogg'];
const LOAD_QUALITY = ['preview-hq-mp3', 'preview-hq-ogg', 'preview-lq-mp3', 'preview-lq-ogg'];
const pickUrl = (item, order) => order.map(key => item.previews?.[key]).find(Boolean);

// Dot colours: blue to yellow for a value going from 0 to 1, and how well a loop fits the picked key.
const UNKNOWN_COLOUR = '#5b6b66';
const SAME_KEY_COLOUR = '#2ee87f';
const NEAR_KEY_COLOUR = '#f5cf3d';
const ramp = t => `hsl(${230 - 180 * t} 75% ${45 + 15 * t}%)`;

// The circle of fifths: neighbours mix well. A minor key shares its place with the major key that has the same notes.
const MAJOR_KEYS = ['C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F'];
const MINOR_KEYS = ['A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F', 'C', 'G', 'D'];

function keyIndex({ tonality, tonality_confidence }) {
    if (!tonality || tonality_confidence < 0.7) return -1;
    const [note, mode] = tonality.split(' ');
    return (mode === 'minor' ? MINOR_KEYS : MAJOR_KEYS).indexOf(note);
}

function keyFitColour(index, picked) {
    if (index < 0) return UNKNOWN_COLOUR;
    const steps = (index - picked + 12) % 12;
    if (steps === 0) return SAME_KEY_COLOUR;
    return steps === 1 || steps === 11 ? NEAR_KEY_COLOUR : UNKNOWN_COLOUR;
}

export function setupFreesoundModal({ addTrackFromArrayBuffer, getBpm, getGlobalLoopDuration }) {
    const ui = Object.fromEntries(Object.entries({
        openBtn: 'queryFreesoundBtn', modal: 'freesoundModal', closeBtn: 'freesoundCloseBtn', query: 'fsQueryInput',
        durationMin: 'fsDurationMin', durationMax: 'fsDurationMax', bpmMin: 'fsBpmMin', bpmMax: 'fsBpmMax',
        searchBtn: 'fsSearchBtn', backBtn: 'fsBackBtn', status: 'fsStatus', map: 'fsMap', info: 'fsInfo',
        colourBy: 'fsColorBy', legend: 'fsLegend',
    }).map(([name, id]) => [name, document.getElementById(id)]));
    ui.map.setAttribute('viewBox', `0 0 ${MAP_W} ${MAP_H}`);

    const audio = new Audio();
    audio.loop = true;

    const views = []; // { dots, status, zoom, x, y } of every map opened since the last search, the current one last
    const heard = new Set();
    let pinned = null; // the clicked circle: keeps playing until it or another one is clicked
    let pickedKey = -1; // place on the circle of fifths, -1 until the user picks one
    let hoverTimer = null;
    let request = null; // AbortController of the search under way
    let loading = false;
    let lastFocus = null;
    let bpmIsAuto = true; // until the user edits a BPM field: then it's theirs, we stop syncing it

    const isOpen = () => ui.modal.classList.contains('open');
    const setStatus = message => { ui.status.textContent = message; };

    // ── Listening ───────────────────────────────────────────────────────────

    function stopPreview() {
        clearTimeout(hoverTimer);
        audio.pause();
        pinned = null;
        ui.map.querySelector('.playing')?.classList.remove('playing');
    }

    function play(dot, circle) {
        const [item] = dot.items;
        ui.map.querySelector('.playing')?.classList.remove('playing');
        circle.classList.add('playing', 'heard');
        heard.add(item.id);
        showInfo(dot);
        audio.src = pickUrl(item, PREVIEW_QUALITY) ?? '';
        audio.play().catch(err => {
            if (err.name !== 'AbortError') setStatus(`Preview failed: ${err.message}`); // aborted: another dot took over
        });
    }

    function togglePin(dot, circle) {
        const wasPinned = pinned === circle;
        stopPreview();
        if (wasPinned) return;
        pinned = circle;
        play(dot, circle);
        const key = keyIndex(dot.items[0]);
        if (key >= 0) pickKey(key);
    }

    // ── Drawing ─────────────────────────────────────────────────────────────

    function drawDot(dot) {
        const [item] = dot.items;
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        const attributes = { r: dot.r, tabindex: 0, role: 'button', 'aria-label': item.name };
        for (const [name, value] of Object.entries(attributes)) circle.setAttribute(name, value);
        circle.classList.toggle('heard', heard.has(item.id));
        circle.addEventListener('mouseenter', () => {
            if (!pinned) hoverTimer = setTimeout(play, HOVER_DELAY, dot, circle);
        });
        circle.addEventListener('mouseleave', () => { if (!pinned) stopPreview(); });
        circle.addEventListener('click', () => togglePin(dot, circle));
        circle.addEventListener('keydown', e => { if (e.key === 'Enter') togglePin(dot, circle); });
        return circle;
    }

    // What each "Color by" choice measures, and the values and names of the two ends of its scale.
    const scales = {
        brightness: () => [item => item.brightness, 20, 80, 'Dark', 'Bright'],
        busyness: () => [item => item.onset_count / item.duration, 0, 7, 'Few hits', 'Many hits'],
        tempo: () => {
            const min = +ui.bpmMin.value || 60, max = +ui.bpmMax.value || 180;
            return [item => item.bpm || NaN, min, max, `${min} BPM`, `${max} BPM`];
        },
    };

    function pickKey(index) {
        pickedKey = index;
        paint();
    }

    function mostCommonKey() {
        const counts = MAJOR_KEYS.map(() => 0);
        for (const { items: [item] } of views.at(-1)?.dots ?? []) counts[keyIndex(item)]++; // unsure ones land on counts[-1], which is ignored
        return counts.indexOf(Math.max(...counts));
    }

    // Colours the dots by the chosen feature and draws the legend to match.
    function paint() {
        const swatch = background => el('span', { className: 'fs-swatch', style: `background: ${background}` });
        let colour;
        if (ui.colourBy.value === 'key') {
            const picked = pickedKey < 0 ? mostCommonKey() : pickedKey;
            colour = item => keyFitColour(keyIndex(item), picked);
            ui.legend.replaceChildren(
                el('div', { className: 'fs-keys' }, ...MAJOR_KEYS.map((major, i) => el('button', {
                    className: 'fs-btn', textContent: `${major}/${MINOR_KEYS[i]}m`, ariaPressed: String(i === picked),
                    onclick: () => {
                        pickKey(i);
                        ui.legend.querySelectorAll('button')[i].focus(); // the buttons were just redrawn
                    },
                }))),
                ...[[SAME_KEY_COLOUR, 'same key'], [NEAR_KEY_COLOUR, 'mixes well'], [UNKNOWN_COLOUR, 'other or unsure']]
                    .map(([background, label]) => el('span', {}, swatch(background), label)),
            );
        } else {
            const [measure, min, max, low, high] = scales[ui.colourBy.value]();
            colour = item => {
                const t = (measure(item) - min) / (max - min || 1);
                return Number.isNaN(t) ? UNKNOWN_COLOUR : ramp(Math.min(1, Math.max(0, t)));
            };
            const bar = swatch(`linear-gradient(90deg, ${[0, 0.25, 0.5, 0.75, 1].map(ramp)})`);
            bar.classList.add('fs-ramp');
            ui.legend.replaceChildren(low, bar, high);
        }
        views.at(-1)?.dots.forEach(({ items: [item] }, i) => ui.map.children[i].setAttribute('fill', colour(item)));
    }

    function drawView() {
        stopPreview();
        const { dots, status } = views.at(-1);
        ui.map.replaceChildren(...dots.map(drawDot));
        moveMap();
        paint();
        ui.info.replaceChildren('Move over the dots to listen, click one to keep it playing. Scroll to zoom, drag to move, double-click to see everything.');
        ui.backBtn.hidden = views.length < 2;
        setStatus(status);
    }

    // ── Zooming and moving the map ──────────────────────────────────────────

    // Zooms by `factor` and brings what was at `from` to `to`. Dots move apart but keep their size.
    function moveMap(from = { x: 0, y: 0 }, to = from, factor = 1) {
        const view = views.at(-1);
        if (!view) return;
        const zoom = Math.min(MAX_ZOOM, Math.max(1, view.zoom * factor));
        const shift = (axis, size) => Math.min(size - size / zoom, Math.max(0, view[axis] + from[axis] / view.zoom - to[axis] / zoom));
        Object.assign(view, { x: shift('x', MAP_W), y: shift('y', MAP_H), zoom });
        view.dots.forEach((dot, i) => {
            ui.map.children[i].setAttribute('cx', (dot.x - view.x) * zoom);
            ui.map.children[i].setAttribute('cy', (dot.y - view.y) * zoom);
        });
    }

    const pointers = new Map(); // where each finger, or the mouse, is held down
    let dragStart = null;
    let dragged = false;
    const pointOnMap = e => new DOMPoint(e.clientX, e.clientY).matrixTransform(ui.map.getScreenCTM().inverse());

    // The middle of the held pointers, and how far apart two fingers are.
    function grip() {
        const [a, b = a] = pointers.values();
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(a.x - b.x, a.y - b.y) || 1 };
    }

    function startDrag(e) {
        if (!pointers.size) {
            dragStart = e;
            dragged = false;
        }
        pointers.set(e.pointerId, pointOnMap(e));
    }

    function drag(e) {
        if (!e.buttons) pointers.delete(e.pointerId); // let go outside the map
        if (!pointers.has(e.pointerId)) return;
        // A click may wobble a little without becoming a drag.
        if (!dragged && pointers.size < 2 && Math.hypot(e.clientX - dragStart.clientX, e.clientY - dragStart.clientY) < 5) return;
        dragged = true;
        ui.map.setPointerCapture(e.pointerId);
        const before = grip();
        pointers.set(e.pointerId, pointOnMap(e));
        const after = grip();
        moveMap(before, after, after.spread / before.spread);
    }

    function showInfo(dot) {
        const [item] = dot.items;
        const facts = [`@${item.username}`, item.bpm > 0 && `${Math.round(item.bpm)} BPM`, keyIndex(item) < 0 ? 'key unsure' : item.tonality, `${item.duration.toFixed(1)} s`, formatLicense(item.license)];
        const button = (textContent, onclick) => el('button', { className: 'fs-btn', textContent, onclick });
        const loadBtn = button('Load', () => loadItem(item, loadBtn));
        ui.info.replaceChildren(
            ...item.images?.spectral_m ? [el('img', {
                className: 'fs-spectro-thumb', src: item.images.spectral_m, alt: `Spectrogram of ${item.name}`, onclick: () => showSpectroZoom(item),
            })] : [],
            el('div', { className: 'fs-facts' }, el('strong', { textContent: item.name }), facts.filter(Boolean).join(' · ')),
            ...dot.count > 1 ? [button(`Show all ${dot.count}`, () => openDot(dot))] : [],
            button('More like this', () => findSimilar(item)),
            loadBtn,
        );
    }

    function showSpectroZoom({ name, images }) {
        const overlay = el('div', { className: 'fs-spectro-zoom', onclick: () => overlay.remove() },
            el('img', { src: images.spectral_l || images.spectral_m, alt: `Spectrogram of ${name}` }));
        document.body.append(overlay);
    }

    // ── Searching ───────────────────────────────────────────────────────────

    function buildFilter() {
        const range = (field, min, max) => (min.value || max.value) && `${field}:[${min.value || '0'} TO ${max.value || '*'}]`;
        return [range('duration', ui.durationMin, ui.durationMax), range('bpm', ui.bpmMin, ui.bpmMax), 'tag:loop'].filter(Boolean).join(' ');
    }

    async function fetchLoops({ filter = '', ...params }, signal) {
        const search = new URLSearchParams({ fields: SEARCH_FIELDS, page_size: PAGE_SIZE, ...params, filter: `${filter} ${buildFilter()}`.trim() });
        const response = await fetch(`/api/freesound/search?${search}`, { signal });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
        return { total: data.count, results: data.results.filter(item => item.sim_laion_clap) };
    }

    // Runs `find(signal)` and opens the { dots, status } it resolves to as a new map. A newer search cancels it.
    async function explore(label, find) {
        request?.abort();
        const { signal } = request = new AbortController();
        stopPreview();
        setStatus(label);
        try {
            const view = await find(signal);
            if (signal.aborted) return;
            if (!view.dots.length) {
                setStatus('Nothing found. Try other words or a wider BPM or duration range.');
                return;
            }
            views.push({ ...view, zoom: 1, x: 0, y: 0 });
            drawView();
        } catch (err) {
            if (!signal.aborted) setStatus(`Error: ${err.message}`);
        }
    }

    function doSearch() {
        const query = ui.query.value.trim();
        if (!query) {
            setStatus('Enter a search query first.');
            ui.query.focus();
            return;
        }
        return explore('Searching Freesound…', async signal => {
            const { total, results } = await fetchLoops({ query, group_by_pack: 1 }, signal);
            if (!signal.aborted && results.length) views.length = 0;
            const more = total > PAGE_SIZE ? `, the first ${PAGE_SIZE} of ${total} packs and single loops: narrow the search to see others` : '';
            const dots = layoutLoops(results);
            return { dots, status: `“${query}”: ${dots.length} dots${more}.` };
        });
    }

    const findSimilar = item => explore(`Looking for loops like ${item.name}…`, async signal => {
        const { results } = await fetchLoops({ similar_to: item.id, similarity_space: 'laion_clap', group_by_pack: 1 }, signal);
        const { n_from_same_pack: _, ...single } = item; // its pack is already among the results
        const dots = layoutLoops([single, ...results.filter(({ id }) => id !== item.id)]);
        return { dots, status: `${dots.length} dots that sound like ${item.name}.` };
    });

    // Every loop behind a dot: the rest of its packs, and the lookalikes folded into it.
    const openDot = dot => explore('Opening…', async signal => {
        const found = await Promise.all(dot.items.map(async item => {
            if (!item.more_from_same_pack) return [item];
            // Freesound's link to the rest of the pack leaves out our own filters.
            const link = new URL(item.more_from_same_pack).searchParams;
            const { results } = await fetchLoops({ query: link.get('query') ?? '', filter: link.get('filter') }, signal);
            return [item, ...results];
        }));
        const loops = [...new Map(found.flat().map(({ n_from_same_pack: _, ...item }) => [item.id, item])).values()];
        return { dots: layoutLoops(loops, false), status: `${loops.length} related loops by @${dot.items[0].username}.` };
    });

    // ── Loading a loop into a track ─────────────────────────────────────────

    async function loadItem(item, btn) {
        if (loading) return;
        loading = btn.disabled = true;
        stopPreview();
        try {
            setStatus(`Fetching ${item.name}…`);
            const response = await fetch(`/api/freesound/preview?url=${encodeURIComponent(pickUrl(item, LOAD_QUALITY))}`);
            if (!response.ok) throw new Error(`fetch failed (HTTP ${response.status})`);
            const name = `${item.name}_${item.id}`.replace(/\.[^/.]+$/, '');
            await addTrackFromArrayBuffer(await response.arrayBuffer(), name, item.bpm > 0 ? item.bpm : null, item.license);
            setStatus(`Loaded ${item.name}.`);
            closeModal();
        } catch (err) {
            setStatus(`Load failed: ${err.message}`);
        } finally {
            loading = btn.disabled = false;
        }
    }

    // ── Open / close ────────────────────────────────────────────────────────

    // Keeps the BPM range following the global BPM until the user types their own numbers.
    function syncBpmFromGlobal() {
        if (!bpmIsAuto) return;
        const bpm = getBpm();
        ui.bpmMin.value = Math.max(1, Math.round(bpm - 20));
        ui.bpmMax.value = Math.round(bpm + 20);
    }

    function openModal() {
        lastFocus = document.activeElement;
        // Only fills blanks, so reopening never discards values the user typed.
        if (!ui.durationMin.value && !ui.durationMax.value) {
            const duration = getGlobalLoopDuration();
            ui.durationMin.value = Math.max(0, duration - 10).toFixed(1);
            ui.durationMax.value = (duration + 10).toFixed(1);
        }
        syncBpmFromGlobal();
        paint();
        ui.modal.classList.add('open');
        ui.modal.setAttribute('aria-hidden', 'false');
        ui.query.focus();
        ui.query.select();
    }

    // Stops a search under way; a track that is loading still finishes.
    function closeModal() {
        stopPreview();
        request?.abort();
        ui.modal.classList.remove('open');
        ui.modal.setAttribute('aria-hidden', 'true');
        lastFocus?.focus?.();
    }

    // ── Wiring ──────────────────────────────────────────────────────────────

    ui.openBtn.addEventListener('click', openModal);
    ui.closeBtn.addEventListener('click', closeModal);
    ui.searchBtn.addEventListener('click', doSearch);
    ui.colourBy.addEventListener('change', paint);
    ui.map.addEventListener('wheel', e => {
        e.preventDefault();
        moveMap(pointOnMap(e), undefined, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002))); // a trackpad pinch arrives as ctrl + small steps
    }, { passive: false });
    ui.map.addEventListener('pointerdown', startDrag);
    ui.map.addEventListener('pointermove', drag);
    for (const end of ['pointerup', 'pointercancel']) ui.map.addEventListener(end, e => pointers.delete(e.pointerId));
    ui.map.addEventListener('click', e => { if (dragged) e.stopPropagation(); }, true); // letting go of a drag is not a click on a dot
    ui.map.addEventListener('dblclick', e => { if (e.target === ui.map) moveMap(undefined, undefined, 1 / MAX_ZOOM); });
    ui.backBtn.addEventListener('click', () => {
        request?.abort();
        views.pop();
        drawView();
    });
    for (const input of [ui.query, ui.durationMin, ui.durationMax, ui.bpmMin, ui.bpmMax]) {
        input.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    }
    for (const input of [ui.bpmMin, ui.bpmMax]) input.addEventListener('input', () => { bpmIsAuto = false; });
    ui.modal.addEventListener('mousedown', e => { if (e.target === ui.modal) closeModal(); }); // not click: a drag let go out here would close it
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !isOpen()) return;
        const zoom = document.querySelector('.fs-spectro-zoom');
        if (zoom) zoom.remove();
        else closeModal();
    });

    return { syncBpmFromGlobal };
}
