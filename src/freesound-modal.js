// Freesound search. Results are dots on a map, where loops that sound alike are close together.
import { el } from './dom.js';
import { formatLicense } from './track-dom.js';
import { layoutLoops, MAP_W, MAP_H } from './loop-map.js';

const SEARCH_FIELDS = 'id,name,username,duration,license,previews,bpm,images,brightness,sim_laion_clap';
const PAGE_SIZE = 150; // the most Freesound returns at once
const HOVER_DELAY = 90; // ms, so crossing the map doesn't play every dot on the way

// Listening wants the smallest file, loading a track the best one.
const PREVIEW_QUALITY = ['preview-lq-mp3', 'preview-lq-ogg', 'preview-hq-mp3', 'preview-hq-ogg'];
const LOAD_QUALITY = ['preview-hq-mp3', 'preview-hq-ogg', 'preview-lq-mp3', 'preview-lq-ogg'];
const pickUrl = (item, order) => order.map(key => item.previews?.[key]).find(Boolean);

// Dark sounds are blue, bright ones yellow.
function dotColour({ brightness = 50 }) {
    const t = Math.min(1, Math.max(0, (brightness - 20) / 60));
    return `hsl(${230 - 180 * t} 75% ${45 + 15 * t}%)`;
}

export function setupFreesoundModal({ addTrackFromArrayBuffer, getBpm, getGlobalLoopDuration }) {
    const ui = Object.fromEntries(Object.entries({
        openBtn: 'queryFreesoundBtn', modal: 'freesoundModal', closeBtn: 'freesoundCloseBtn', query: 'fsQueryInput',
        durationMin: 'fsDurationMin', durationMax: 'fsDurationMax', bpmMin: 'fsBpmMin', bpmMax: 'fsBpmMax',
        searchBtn: 'fsSearchBtn', backBtn: 'fsBackBtn', status: 'fsStatus', map: 'fsMap', info: 'fsInfo',
    }).map(([name, id]) => [name, document.getElementById(id)]));
    ui.map.setAttribute('viewBox', `0 0 ${MAP_W} ${MAP_H}`);

    const audio = new Audio();
    audio.loop = true;

    const views = []; // { dots, status } of every map opened since the last search, the current one last
    const heard = new Set();
    let pinned = null; // the clicked circle: keeps playing until it or another one is clicked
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
    }

    // ── Drawing ─────────────────────────────────────────────────────────────

    function drawDot(dot) {
        const [item] = dot.items;
        const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        const attributes = { cx: dot.x, cy: dot.y, r: dot.r, fill: dotColour(item), tabindex: 0, role: 'button', 'aria-label': item.name };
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

    function drawView() {
        stopPreview();
        const { dots, status } = views.at(-1);
        ui.map.replaceChildren(...dots.map(drawDot));
        ui.info.replaceChildren('Move over the dots to listen, click one to keep it playing.');
        ui.backBtn.hidden = views.length < 2;
        setStatus(status);
    }

    function showInfo(dot) {
        const [item] = dot.items;
        const facts = [`@${item.username}`, item.bpm > 0 && `${Math.round(item.bpm)} BPM`, `${item.duration.toFixed(1)} s`, formatLicense(item.license)];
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
            views.push(view);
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
    ui.backBtn.addEventListener('click', () => {
        request?.abort();
        views.pop();
        drawView();
    });
    for (const input of [ui.query, ui.durationMin, ui.durationMax, ui.bpmMin, ui.bpmMax]) {
        input.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    }
    for (const input of [ui.bpmMin, ui.bpmMax]) input.addEventListener('input', () => { bpmIsAuto = false; });
    ui.modal.addEventListener('click', e => { if (e.target === ui.modal) closeModal(); });
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || !isOpen()) return;
        const zoom = document.querySelector('.fs-spectro-zoom');
        if (zoom) zoom.remove();
        else closeModal();
    });

    return { syncBpmFromGlobal };
}
