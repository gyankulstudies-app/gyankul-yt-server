const express = require('express');
const cors = require('cors');
const { execFile, spawn } = require('child_process');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();

app.use(cors({
    origin: '*',
    exposedHeaders: ['Content-Length', 'X-File-Size', 'Content-Type', 'X-Stream-Source']
}));

function getCookieFilePath() {
    const raw = (process.env.YT_COOKIES || '').trim();
    if (!raw) return null;
    const cookiePath = path.join(os.tmpdir(), 'yt_cookies.txt');
    try {
        const content = raw.includes('\t') ? raw : Buffer.from(raw, 'base64').toString('utf8');
        fs.writeFileSync(cookiePath, content, 'utf8');
        return cookiePath;
    } catch (e) {
        return null;
    }
}

// Fetch a stream URL and verify it actually returns video bytes (200/206), not 403/HTML
async function openVerifiedVideoStream(url, extraHeaders, signal) {
    const headers = Object.assign({
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
        'Accept': '*/*'
    }, extraHeaders || {});

    const upstream = await fetch(url, {
        signal,
        redirect: 'follow',
        headers
    });

    if (!upstream.ok || !upstream.body) {
        try { await upstream.body?.cancel(); } catch (e) {}
        throw new Error('HTTP ' + upstream.status);
    }

    const ct = (upstream.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/html') || ct.includes('application/json')) {
        try { await upstream.body.cancel(); } catch (e) {}
        throw new Error('Non-video content: ' + ct);
    }

    return upstream;
}

// 1. Collect candidate stream URLs from Piped + Invidious mirrors in parallel
async function fetchMirrorCandidates(vid, maxH) {
    const pipedMirrors = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.adminforge.de',
        'https://api.piped.private.coffee',
        'https://pipedapi.ducks.party',
        'https://pipedapi.r4fo.com',
        'https://pipedapi.leptons.xyz'
    ];

    const invidiousMirrors = [
        'https://inv.nadeko.net',
        'https://yewtu.be',
        'https://invidious.nerdvpn.de',
        'https://inv.tux.pizza'
    ];

    const candidates = [];

    const pipedTasks = pipedMirrors.map(async (base) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 7000);
        try {
            const r = await fetch(`${base}/streams/${vid}`, {
                signal: ac.signal,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (!r.ok) return;
            const data = await r.json();
            const streams = Array.isArray(data.videoStreams) ? data.videoStreams : [];
            let muxed = streams.filter(s => !s.videoOnly && s.url && /mp4/i.test(s.mimeType || ''));
            if (muxed.length === 0) muxed = streams.filter(s => !s.videoOnly && s.url);
            if (muxed.length === 0) return;

            muxed.sort((a, b) => Math.abs((parseInt(a.quality, 10) || 360) - maxH) - Math.abs((parseInt(b.quality, 10) || 360) - maxH));
            candidates.push({
                url: muxed[0].url,
                source: 'piped:' + base.replace('https://', ''),
                headers: {}
            });
        } catch (e) {
        } finally {
            clearTimeout(t);
        }
    });

    const invTasks = invidiousMirrors.map(async (base) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 7000);
        try {
            const r = await fetch(`${base}/api/v1/videos/${vid}`, {
                signal: ac.signal,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (!r.ok) return;
            const data = await r.json();
            const streams = Array.isArray(data.formatStreams) ? data.formatStreams : [];
            const muxed = streams.filter(s => s.url && /mp4/i.test(s.container || s.type || 'mp4'));
            if (muxed.length === 0) return;

            muxed.sort((a, b) => Math.abs((parseInt(a.qualityLabel, 10) || 360) - maxH) - Math.abs((parseInt(b.qualityLabel, 10) || 360) - maxH));
            candidates.push({
                url: muxed[0].url,
                source: 'invidious:' + base.replace('https://', ''),
                headers: {}
            });
        } catch (e) {
        } finally {
            clearTimeout(t);
        }
    });

    await Promise.allSettled([...pipedTasks, ...invTasks]);
    return candidates;
}

// 2. Extract URL + exact matching HTTP headers via yt-dlp --dump-json
function extractViaYtDlpJson(vid, maxH) {
    return new Promise((resolve) => {
        const ytUrl = `https://www.youtube.com/watch?v=${vid}`;
        const cookiePath = getCookieFilePath();
        const fmt = `best[height<=${maxH}][ext=mp4][acodec!=none][vcodec!=none]/18/best[acodec!=none][vcodec!=none]/best[ext=mp4]`;

        const clients = cookiePath
            ? ['youtube:player_client=web,mweb']
            : ['youtube:player_client=android_vr', 'youtube:player_client=tv_embedded', 'youtube:player_client=ios'];

        let idx = 0;
        let lastErr = '';

        function tryNext() {
            if (idx >= clients.length) {
                return resolve({ url: null, error: lastErr || 'yt-dlp failed' });
            }
            const clientArg = clients[idx++];
            const args = [
                '--no-playlist',
                '--no-warnings',
                '--no-check-certificates',
                '--extractor-args', clientArg,
                '-f', fmt,
                '-J',
                ytUrl
            ];
            if (cookiePath) args.unshift('--cookies', cookiePath);

            execFile('yt-dlp', args, { timeout: 22000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
                if (!err && stdout) {
                    try {
                        const info = JSON.parse(stdout);
                        const directUrl = info.url || (Array.isArray(info.requested_formats) && info.requested_formats[0]?.url);
                        if (directUrl && directUrl.startsWith('http')) {
                            return resolve({
                                url: directUrl,
                                headers: info.http_headers || {},
                                size: info.filesize || info.filesize_approx || 0,
                                source: 'yt-dlp:' + clientArg.split('=').pop()
                            });
                        }
                    } catch (parseErr) {}
                }
                lastErr = (stderr || err?.message || '').trim();
                tryNext();
            });
        }

        tryNext();
    });
}

// Try every candidate until ONE actually opens a valid 200 video stream
async function openWorkingStream(vid, maxH, signal) {
    const errors = [];

    // Step A: Try verified Piped + Invidious mirrors first (fast)
    const mirrorCandidates = await fetchMirrorCandidates(vid, maxH);
    for (const cand of mirrorCandidates) {
        try {
            const upstream = await openVerifiedVideoStream(cand.url, cand.headers, signal);
            return { upstream, source: cand.source, sizeHint: 0 };
        } catch (e) {
            errors.push(`${cand.source} (${e.message})`);
        }
    }

    // Step B: Fallback to yt-dlp with exact matching HTTP headers
    const ytRes = await extractViaYtDlpJson(vid, maxH);
    if (ytRes.url) {
        try {
            const upstream = await openVerifiedVideoStream(ytRes.url, ytRes.headers, signal);
            return { upstream, source: ytRes.source, sizeHint: ytRes.size || 0 };
        } catch (e) {
            errors.push(`${ytRes.source} (${e.message})`);
        }
    } else if (ytRes.error) {
        errors.push('yt-dlp: ' + ytRes.error.slice(0, 140));
    }

    return { upstream: null, errors };
}

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Gyankul Studies Verified YT Stream Server v3',
        cookiesLoaded: Boolean(process.env.YT_COOKIES)
    });
});

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

// Tests BOTH URL extraction AND actual video byte streaming (200 OK check)
app.get('/debug', async (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Valid 11-char YouTube ID dein (?v=...)' });
    }

    const t0 = Date.now();
    const ac = new AbortController();
    const result = await openWorkingStream(vid, 480, ac.signal);
    const ms = Date.now() - t0;

    if (result.upstream) {
        const len = result.upstream.headers.get('content-length') || result.sizeHint || 0;
        const ct = result.upstream.headers.get('content-type') || 'video/mp4';
        try { await result.upstream.body.cancel(); } catch (e) {}
        return res.json({
            ok: true,
            source: result.source,
            streamVerified: true,
            contentType: ct,
            sizeMB: len ? Number((Number(len) / (1024 * 1024)).toFixed(2)) : 'unknown',
            timeMs: ms
        });
    }

    return res.status(502).json({
        ok: false,
        timeMs: ms,
        cookiesLoaded: Boolean(process.env.YT_COOKIES),
        errors: result.errors
    });
});

app.get('/download', async (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Invalid YouTube Video ID' });
    }

    const q = parseInt(req.query.quality, 10) || 480;
    const maxH = [360, 480, 720].includes(q) ? q : 480;

    const upstreamAbort = new AbortController();
    req.on('close', () => {
        if (!res.writableEnded) upstreamAbort.abort();
    });

    try {
        const result = await openWorkingStream(vid, maxH, upstreamAbort.signal);

        if (!result.upstream) {
            const joined = (result.errors || []).join(' | ');
            const isBotBlock = /sign in|bot|cookies|429/i.test(joined);
            return res.status(502).json({
                error: isBotBlock
                    ? 'YouTube bot-check blocked server (YT_COOKIES chahiye)'
                    : 'Video stream unavailable — dobara try karein',
                detail: joined.slice(0, 300)
            });
        }

        const upstream = result.upstream;
        const len = upstream.headers.get('content-length') || (result.sizeHint ? String(result.sizeHint) : '');

        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
        if (len) {
            res.setHeader('Content-Length', len);
            res.setHeader('X-File-Size', len);
        }
        res.setHeader('X-Stream-Source', result.source || 'proxy');
        res.setHeader('Cache-Control', 'no-store');

        const nodeStream = Readable.fromWeb(upstream.body);
        nodeStream.on('error', () => {
            if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
    } catch (err) {
        if (!res.headersSent) {
            res.status(502).json({ error: 'Stream error: ' + err.message });
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log('Gyankul Verified YT Stream Server v3 running on port', PORT);
});
