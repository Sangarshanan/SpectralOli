import { defineConfig, loadEnv } from 'vite';
import { FREESOUND_API_BASE, fetchFreesoundJson, isAllowedFreesoundUrl } from './api/freesound/_shared.js';

function json(res, statusCode, payload) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(payload));
}

function text(res, statusCode, payload) {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(payload);
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    const apiKey = env.FREESOUND_API_KEY || env.VITE_FREESOUND_API_KEY || '';

    return {
        plugins: [
            {
                name: 'freesound-proxy',
                configureServer(server) {
                    server.middlewares.use('/api/freesound/search', async (req, res) => {
                        try {
                            if (!apiKey) {
                                json(res, 500, { error: 'Missing FREESOUND_API_KEY in server env' });
                                return;
                            }

                            const { search } = new URL(req.url, 'http://localhost');
                            const endpoint = `${FREESOUND_API_BASE}/search/text/${search}`;
                            const data = await fetchFreesoundJson(endpoint, apiKey);
                            json(res, 200, data);
                        } catch (err) {
                            json(res, 500, { error: err.message });
                        }
                    });

                    server.middlewares.use('/api/freesound/page', async (req, res) => {
                        try {
                            if (!apiKey) {
                                json(res, 500, { error: 'Missing FREESOUND_API_KEY in server env' });
                                return;
                            }

                            const url = new URL(req.url, 'http://localhost');
                            const targetUrl = url.searchParams.get('url');
                            if (!isAllowedFreesoundUrl(targetUrl)) {
                                json(res, 400, { error: 'Invalid pagination URL' });
                                return;
                            }

                            const data = await fetchFreesoundJson(targetUrl, apiKey);
                            json(res, 200, data);
                        } catch (err) {
                            json(res, 500, { error: err.message });
                        }
                    });

                    server.middlewares.use('/api/freesound/preview', async (req, res) => {
                        try {
                            const url = new URL(req.url, 'http://localhost');
                            const targetUrl = url.searchParams.get('url');
                            if (!isAllowedFreesoundUrl(targetUrl)) {
                                text(res, 400, 'Invalid preview URL');
                                return;
                            }

                            const resp = await fetch(targetUrl);
                            if (!resp.ok) {
                                text(res, resp.status, `Preview fetch failed: ${resp.status}`);
                                return;
                            }

                            const contentType = resp.headers.get('content-type') || 'audio/mpeg';
                            const buffer = Buffer.from(await resp.arrayBuffer());
                            res.statusCode = 200;
                            res.setHeader('Content-Type', contentType);
                            res.setHeader('Cache-Control', 'public, max-age=60');
                            res.end(buffer);
                        } catch (err) {
                            text(res, 500, err.message);
                        }
                    });
                },
            },
        ],
    };
});
