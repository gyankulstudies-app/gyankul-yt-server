const express = require('express');
const cors = require('cors');
const { execFile } = require('child_process');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();

app.use(cors({
    origin: '*',
    exposedHeaders: ['Content-Length', 'X-File-Size', 'Content-Type', 'X-Stream-Source']
}));

// Short-lived in-memory cache so repeat requests start instantly
const streamCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000;

function getCachedStream(key) {
    const entry = streamCache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.exp) {
        streamCache.delete(key);
        return null;
    }
    return entry.val;
}

function setCachedStream(key, val) {
    if (streamCache.size > 200) streamCache.clear();
    streamCache.set(key, { val, exp: Date.now() + CACHE_TTL_MS });
}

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

function runYtDlp(args, timeoutMs = 18000) {
    return new Promise((resolve) => {
        execFile('yt-dlp', args, { timeout: timeoutMs, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({
                ok: !err && Boolean((stdout || '').trim()),
                stdout: (stdout || '').trim(),
                stderr: (stderr || err?.message || '').trim()
            });
        });
    });
}

// FASTEST: Query multiple Piped mirrors IN PARALLEL (returns in 1-3 sec)
async function resolveWithPipedFast(vid, maxH) {
    const mirrors = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.adminforge.de',
        'https://api.piped.private.coffee',
        'https://pipedapi.ducks.party',
        'https://pipedapi.r4fo.com',
        'https://pipedapi.leptons.xyz'
    ];

    const attempts = mirrors.map(async (base) => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 7500);
        try {
            const r = await fetch(`${base}/streams/${vid}`, {
                signal: ac.signal,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const data = await r.json();
            const streams = Array.isArray(data.videoStreams) ? data.videoStreams : [];
            let muxed = streams.filter(s => !s.videoOnly && s.url && /mp4/i.test(s.mimeType || ''));
            if (muxed.length === 0) {
                muxed = streams.filter(s => !s.videoOnly && s.url);
            }
            if (muxed.length === 0) throw new Error('No muxed stream');

            muxed.sort((a, b) => {
                const qa = parseInt(a.quality, 10) || 360;
                const qb = parseInt(b.quality, 10) || 360;
                return Math.abs(qa - maxH) - Math.abs(qb - maxH);
            });
            return { url: muxed[0].url, source: 'piped', mirror: base };
        } finally {
            clearTimeout(t);
        }
    });

    try {
        return await Promise.any(attempts);
    } catch (e) {
        return { url: null, error: 'All Piped mirrors failed' };
    }
}

// BACKUP: yt-dlp with fast timeout (only used if Piped mirrors fail)
async function resolveWithYtDlp(vid, maxH) {
    const ytUrl = `https://www.youtube.com/watch?v=${vid}`;
    const cookiePath = getCookieFilePath();
    const fmt = `best[height<=${maxH}][ext=mp4][acodec!=none][vcodec!=none]/18/best[acodec!=none][vcodec!=none]/best[ext=mp4]`;

    const clientList = cookiePath
        ? ['youtube:player_client=web,mweb']
        : ['youtube:player_client=android_vr', 'youtube:player_client=tv_embedded'];

    let lastErr = '';
    for (const clientArg of clientList) {
        const args = [
            '--no-playlist',
            '--no-warnings',
            '--no-check-certificates',
            '--extractor-args', clientArg,
            '-f', fmt,
            '-g',
            ytUrl
        ];
        if (cookiePath) args.unshift('--cookies', cookiePath);

        const res = await runYtDlp(args, 18000);
        if (res.ok) {
            const firstUrl = res.stdout.split(/\r?\n/).find(line => line.startsWith('http'));
            if (firstUrl) {
                return { url: firstUrl, source: clientArg };
            }
        }
        lastErr = res.stderr || 'yt-dlp returned empty';
    }
    return { url: null, error: lastErr };
}

async function resolveStream(vid, maxH) {
    const cacheKey = `${vid}_${maxH}`;
    const cached = getCachedStream(cacheKey);
    if (cached) return cached;

    // 1. Try Piped parallel mirrors FIRST (super fast: 1-3 sec)
    const piped = await resolveWithPipedFast(vid, maxH);
    if (piped.url) {
        setCachedStream(cacheKey, piped);
        return piped;
    }

    // 2. Fallback to yt-dlp if Piped fails
    const ytdlp = await resolveWithYtDlp(vid, maxH);
    if (ytdlp.url) {
        setCachedStream(cacheKey, ytdlp);
        return ytdlp;
    }

    return { url: null, error: ytdlp.error || piped.error || 'Stream resolve failed' };
}

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Gyankul Studies Ultra-Fast YT Stream Server',
        cookiesLoaded: Boolean(process.env.YT_COOKIES)
    });
});

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

app.get('/debug', async (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Valid 11-char YouTube ID dein (?v=...)' });
    }
    const t0 = Date.now();
    const resolved = await resolveStream(vid, 480);
    const ms = Date.now() - t0;

    if (resolved.url) {
        return res.json({ ok: true, source: resolved.source, streamFound: true, timeMs: ms });
    }
    return res.status(502).json({
        ok: false,
        timeMs: ms,
        cookiesLoaded: Boolean(process.env.YT_COOKIES),
        error: resolved.error
    });
});

app.get('/download', async (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Invalid YouTube Video ID' });
    }

    const q = parseInt(req.query.quality, 10) || 480;
    const maxH = [360, 480, 720].includes(q) ? q : 480;

    const resolved = await resolveStream(vid, maxH);
    if (!resolved.url) {
        const isBotBlock = /sign in|bot|cookies|429/i.test(resolved.error || '');
        return res.status(502).json({
            error: isBotBlock
                ? 'YouTube bot-check blocked server'
                : 'YouTube stream extract failed',
            detail: (resolved.error || '').slice(0, 260)
        });
    }

    const upstreamAbort = new AbortController();
    req.on('close', () => {
        if (!res.writableEnded) upstreamAbort.abort();
    });

    try {
        const upstream = await fetch(resolved.url, {
            signal: upstreamAbort.signal,
            headers: {
                'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'
            }
        });

        if (!upstream.ok || !upstream.body) {
            streamCache.delete(`${vid}_${maxH}`);
            return res.status(502).json({ error: 'Upstream video stream error: ' + upstream.status });
        }

        const len = upstream.headers.get('content-length');
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
        if (len) {
            res.setHeader('Content-Length', len);
            res.setHeader('X-File-Size', len);
        }
        res.setHeader('X-Stream-Source', resolved.source || 'piped');
        res.setHeader('Cache-Control', 'no-store');

        const nodeStream = Readable.fromWeb(upstream.body);
        nodeStream.on('error', () => {
            if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
    } catch (err) {
        streamCache.delete(`${vid}_${maxH}`);
        if (!res.headersSent) {
            res.status(502).json({ error: 'Stream proxy failed', detail: err.message });
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log('Gyankul Ultra-Fast YT Stream Server running on port', PORT);
});
