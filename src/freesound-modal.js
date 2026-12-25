// Freesound search modal. Design rules, each fixing a bug class the previous version had:
// 1. Every async action restores its UI state in a `finally` (incl. success), so a
//    successful load never strands a button on "Loading...".
// 2. Page navigations are abortable/token-guarded so a slow response can't overwrite newer results.
// 3. Exactly one <audio> element exists, so two previews can never overlap.

const API_SEARCH_URL = '/api/freesound/search';
const API_PAGE_URL = '/api/freesound/page';
const API_PREVIEW_URL = '/api/freesound/preview';

const PAGE_SIZE = 20;
const SEARCH_FIELDS = 'id,name,username,duration,license,previews,bpm,images';

// Auditioning wants the smallest/soonest file; loading a track wants the best quality — same endpoint, opposite order.
const PREVIEW_QUALITY = ['preview-lq-mp3', 'preview-lq-ogg', 'preview-hq-mp3', 'preview-hq-ogg'];
const LOAD_QUALITY = ['preview-hq-mp3', 'preview-hq-ogg', 'preview-lq-mp3', 'preview-lq-ogg'];

function pickUrl(item, order) {
    return order.map(key => item.previews?.[key]).find(Boolean);
}

function proxied(url) {
    return `${API_PREVIEW_URL}?url=${encodeURIComponent(url)}`;
}

function readSourceBpm(item) {
    // Accept either the flat `bpm` field or `ac_analysis.ac_tempo` so metadata isn't silently dropped.
    const bpm = Number(item.bpm ?? item.ac_analysis?.ac_tempo);
    return Number.isFinite(bpm) && bpm > 0 ? bpm : null;
}

function describe(item) {
    return item.name || `sound ${item.id}`;
}

export function setupFreesoundModal({ addTrackFromArrayBuffer, getBpm, getGlobalLoopDuration }) {
    const el = {
        openBtn: document.getElementById('queryFreesoundBtn'),
        modal: document.getElementById('freesoundModal'),
        closeBtn: document.getElementById('freesoundCloseBtn'),
        query: document.getElementById('fsQueryInput'),
        durationMin: document.getElementById('fsDurationMin'),
        durationMax: document.getElementById('fsDurationMax'),
        bpmMin: document.getElementById('fsBpmMin'),
        bpmMax: document.getElementById('fsBpmMax'),
        sort: document.getElementById('fsSortSelect'),
        searchBtn: document.getElementById('fsSearchBtn'),
        status: document.getElementById('fsStatus'),
        results: document.getElementById('fsResults'),
        prevBtn: document.getElementById('fsPrevBtn'),
        nextBtn: document.getElementById('fsNextBtn'),
        pageInfo: document.getElementById('fsPageInfo'),
    };

    // One <audio> for the modal's lifetime — keeps the decoder/connection warm between previews.
    const audio = new Audio();
    audio.preload = 'none';

    const session = {
        page: 1,
        nextUrl: null,
        prevUrl: null,
        navToken: 0,
        navAbort: null,
        loading: false,
        previewBtn: null,
        lastFocus: null,
        // True until the user edits a BPM field directly — then it's theirs, we stop syncing it.
        bpmIsAuto: true,
    };

    // ── Small UI helpers ────────────────────────────────────────────────────

    const isOpen = () => el.modal.classList.contains('open');
    const setStatus = msg => { el.status.textContent = msg; };

    function updatePagination() {
        el.pageInfo.textContent = `Page ${session.page}`;
        el.prevBtn.disabled = !session.prevUrl;
        el.nextBtn.disabled = !session.nextUrl;
    }

    function setNavBusy(busy) {
        el.searchBtn.disabled = busy;
        if (busy) {
            el.prevBtn.disabled = true;
            el.nextBtn.disabled = true;
        } else {
            updatePagination();
        }
    }

    // ── Preview ─────────────────────────────────────────────────────────────

    function setPreviewLabel(btn, label, playing) {
        btn.textContent = label;
        btn.classList.toggle('playing', playing);
    }

    function stopPreview() {
        audio.pause();
        if (session.previewBtn) {
            setPreviewLabel(session.previewBtn, 'Preview', false);
            session.previewBtn = null;
        }
    }

    function togglePreview(item, btn) {
        if (session.previewBtn === btn) {
            stopPreview();
            return;
        }
        stopPreview();

        const url = pickUrl(item, PREVIEW_QUALITY);
        if (!url) {
            setStatus('Preview not available for this sound.');
            return;
        }

        session.previewBtn = btn;
        setPreviewLabel(btn, 'Buffering…', true);
        audio.src = proxied(url);
        audio.play().catch(err => {
            if (session.previewBtn !== btn) return; // superseded by another click
            setStatus(`Preview failed: ${err.message}`);
            stopPreview();
        });
    }

    audio.addEventListener('playing', () => {
        if (session.previewBtn) setPreviewLabel(session.previewBtn, 'Pause', true);
    });
    audio.addEventListener('waiting', () => {
        if (session.previewBtn) setPreviewLabel(session.previewBtn, 'Buffering…', true);
    });
    audio.addEventListener('ended', stopPreview);
    audio.addEventListener('error', () => {
        if (!session.previewBtn) return;
        setStatus('Preview failed to load.');
        stopPreview();
    });

    // ── Loading a result into a track ───────────────────────────────────────

    async function loadItem(item, btn) {
        if (session.loading) return;

        const url = pickUrl(item, LOAD_QUALITY);
        if (!url) {
            setStatus('No audio available for this sound.');
            return;
        }

        session.loading = true;
        btn.disabled = true;
        btn.textContent = 'Loading…';
        stopPreview();

        try {
            setStatus(`Fetching ${describe(item)}…`);
            const response = await fetch(proxied(url));
            if (!response.ok) throw new Error(`fetch failed (HTTP ${response.status})`);

            const raw = await response.arrayBuffer();
            const sourceBpm = readSourceBpm(item);
            const name = `${item.name || 'freesound'}_${item.id}`.replace(/\.[^/.]+$/, '');
            await addTrackFromArrayBuffer(raw, name, sourceBpm, item.license);

            // Tempo is matched at playback time from the loop's length, not time-stretched here.
            setStatus(sourceBpm
                ? `Loaded ${describe(item)} — source ${sourceBpm} BPM.`
                : `Loaded ${describe(item)}.`);
            closeModal();
        } catch (err) {
            setStatus(`Load failed: ${err.message}`);
        } finally {
            // Runs on success too. This is the fix for the stranded-button bug.
            session.loading = false;
            btn.disabled = false;
            btn.textContent = 'Load';
        }
    }

    // ── Rendering ───────────────────────────────────────────────────────────

    function buildRow(item) {
        const row = document.createElement('div');
        row.className = 'fs-item';

        const left = document.createElement('div');

        const title = document.createElement('div');
        title.textContent = `${item.name || 'untitled'} · @${item.username || 'unknown'}`;

        const meta = document.createElement('div');
        meta.className = 'fs-meta';
        const duration = Number.isFinite(item.duration) ? `${item.duration.toFixed(2)}s` : 'unknown';
        const bpm = readSourceBpm(item);
        meta.textContent = `id:${item.id} · ${duration}${bpm ? ` · ${bpm} BPM` : ''} · ${item.license || 'license n/a'}`;

        left.append(title, meta);

        const thumbUrl = item.images?.spectral_m;
        let thumb = null;
        if (thumbUrl) {
            thumb = document.createElement('img');
            thumb.className = 'fs-spectro-thumb';
            thumb.src = thumbUrl;
            thumb.alt = `Spectrogram of ${describe(item)}`;
            thumb.loading = 'lazy';
            thumb.addEventListener('click', () => showSpectroZoom(item));
            thumb.addEventListener('error', () => thumb.remove());
        }

        const actions = document.createElement('div');
        actions.className = 'fs-actions';

        const previewBtn = document.createElement('button');
        previewBtn.className = 'fs-preview-btn';
        previewBtn.textContent = 'Preview';
        previewBtn.addEventListener('click', () => togglePreview(item, previewBtn));

        const loadBtn = document.createElement('button');
        loadBtn.className = 'fs-load-btn';
        loadBtn.textContent = 'Load';
        loadBtn.addEventListener('click', () => loadItem(item, loadBtn));

        actions.append(previewBtn, loadBtn);
        row.append(left);
        if (thumb) row.append(thumb);
        row.append(actions);

        return row;
    }

    function showSpectroZoom(item) {
        const overlay = document.createElement('div');
        overlay.className = 'fs-spectro-zoom';

        const img = document.createElement('img');
        img.src = item.images.spectral_l || item.images.spectral_m;
        img.alt = `Spectrogram of ${describe(item)}`;

        const close = () => overlay.remove();
        overlay.addEventListener('click', close);
        document.addEventListener('keydown', function onKey(e) {
            if (e.key === 'Escape') {
                close();
                document.removeEventListener('keydown', onKey);
            }
        });

        overlay.appendChild(img);
        document.body.appendChild(overlay);
    }

    function renderResults(results) {
        if (!results.length) {
            setStatus('No results. Try a broader query or a wider duration range.');
            return;
        }

        el.results.replaceChildren(...results.map(buildRow));

        setStatus(`Found ${results.length} result(s). Preview or load a sound.`);
    }

    // ── Requests ────────────────────────────────────────────────────────────

    function buildFilter() {
        const filters = [];
        const minDur = el.durationMin.value.trim();
        const maxDur = el.durationMax.value.trim();
        const minBpm = el.bpmMin.value.trim();
        const maxBpm = el.bpmMax.value.trim();

        if (minDur || maxDur) filters.push(`duration:[${minDur || '0'} TO ${maxDur || '*'}]`);
        if (minBpm || maxBpm) filters.push(`bpm:[${minBpm || '0'} TO ${maxBpm || '*'}]`);
        filters.push('tag:loop');

        return filters.join(' ');
    }

    async function getJson(url, signal) {
        const resp = await fetch(url, { signal });
        if (!resp.ok) {
            const body = await resp.text();
            throw new Error(`HTTP ${resp.status}: ${body.slice(0, 120)}`);
        }
        return resp.json();
    }

    function searchUrl(query, page) {
        const params = new URLSearchParams({
            query,
            page: String(page),
            page_size: String(PAGE_SIZE),
            sort: el.sort.value,
            fields: SEARCH_FIELDS,
            filter: buildFilter(),
        });
        return `${API_SEARCH_URL}?${params}`;
    }

    function pageUrl(url) {
        return `${API_PAGE_URL}?${new URLSearchParams({ url })}`;
    }

    // Single funnel for every page transition: aborting/race-guarding/busy-state restoration live here once.
    async function navigate(label, buildUrl, nextPage) {
        session.navAbort?.abort();
        const abort = new AbortController();
        session.navAbort = abort;
        const token = ++session.navToken;

        stopPreview();
        el.results.replaceChildren();
        setStatus(label);
        setNavBusy(true);

        try {
            const data = await getJson(buildUrl(), abort.signal);
            if (token !== session.navToken) return; // a newer navigation won

            session.page = nextPage();
            session.nextUrl = data.next || null;
            session.prevUrl = data.previous || null;
            renderResults(data.results || []);
        } catch (err) {
            if (err.name === 'AbortError' || token !== session.navToken) return;
            setStatus(`Error: ${err.message}`);
        } finally {
            if (token === session.navToken) {
                session.navAbort = null;
                setNavBusy(false);
            }
        }
    }

    function doSearch() {
        const query = el.query.value.trim();
        if (!query) {
            setStatus('Enter a search query first.');
            el.query.focus();
            return;
        }
        return navigate('Searching Freesound…', () => searchUrl(query, 1), () => 1);
    }

    function goNext() {
        if (!session.nextUrl) return;
        const url = session.nextUrl;
        return navigate('Loading next page…', () => pageUrl(url), () => session.page + 1);
    }

    function goPrev() {
        if (!session.prevUrl) return;
        const url = session.prevUrl;
        return navigate('Loading previous page…', () => pageUrl(url), () => Math.max(1, session.page - 1));
    }

    // ── Open / close ────────────────────────────────────────────────────────

    // Only fills blanks, so reopening never discards values the user typed.
    function prefillFilters() {
        const duration = getGlobalLoopDuration();
        if (!el.durationMin.value && !el.durationMax.value) {
            el.durationMin.value = Math.max(0, duration - 10).toFixed(1);
            el.durationMax.value = (duration + 10).toFixed(1);
        }

        syncBpmFromGlobal();
    }

    // Keeps the BPM range following the global BPM until the user types their own
    // numbers (session.bpmIsAuto); safe whether the modal is open/closed or fields are blank.
    function syncBpmFromGlobal() {
        if (!session.bpmIsAuto) return;
        const bpm = getBpm();
        el.bpmMin.value = String(Math.max(1, Math.round(bpm - 20)));
        el.bpmMax.value = String(Math.round(bpm + 20));
    }

    function openModal() {
        session.lastFocus = document.activeElement;
        prefillFilters();
        updatePagination();
        el.modal.classList.add('open');
        el.modal.setAttribute('aria-hidden', 'false');
        el.query.focus();
        el.query.select();
    }

    function closeModal() {
        stopPreview();
        // In-flight page requests are aborted; an in-flight track load is left running deliberately.
        session.navAbort?.abort();
        session.navAbort = null;
        setNavBusy(false);

        el.modal.classList.remove('open');
        el.modal.setAttribute('aria-hidden', 'true');
        session.lastFocus?.focus?.();
        session.lastFocus = null;
    }

    // ── Wiring ──────────────────────────────────────────────────────────────

    el.openBtn.addEventListener('click', openModal);
    el.closeBtn.addEventListener('click', closeModal);
    el.searchBtn.addEventListener('click', doSearch);
    el.prevBtn.addEventListener('click', goPrev);
    el.nextBtn.addEventListener('click', goNext);

    for (const input of [el.query, el.durationMin, el.durationMax, el.bpmMin, el.bpmMax]) {
        input.addEventListener('keydown', e => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            doSearch();
        });
    }
    el.sort.addEventListener('change', () => {
        if (el.query.value.trim()) doSearch();
    });

    // Once the user edits a BPM field themselves, we stop overwriting it on global BPM changes.
    for (const input of [el.bpmMin, el.bpmMax]) {
        input.addEventListener('input', () => { session.bpmIsAuto = false; });
    }

    el.modal.addEventListener('click', e => {
        if (e.target === el.modal) closeModal();
    });

    window.addEventListener('keydown', e => {
        if (e.key === 'Escape' && isOpen()) closeModal();
    });

    updatePagination();

    return { syncBpmFromGlobal };
}
