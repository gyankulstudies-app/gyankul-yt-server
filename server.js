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

function runYtDlp(args, timeoutMs = 35000) {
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

async function resolveWithYtDlp(vid, maxH) {
    const ytUrl = `https://www.youtube.com/watch?v=${vid}`;
    const cookiePath = getCookieFilePath();

    // Direct single-file MP4 with audio+video (starts streaming in 2-3 sec, zero ffmpeg wait)
    const fmt = `best[height<=${maxH}][ext=mp4][acodec!=none][vcodec!=none]/18/best[acodec!=none][vcodec!=none]/best[ext=mp4]`;

    const clientList = cookiePath
        ? ['youtube:player_client=web,mweb', 'youtube:player_client=tv']
        : ['youtube:player_client=android_vr', 'youtube:player_client=tv_embedded,tv', 'youtube:player_client=ios', 'youtube:player_client=mweb'];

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

        const res = await runYtDlp(args, 30000);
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

async function resolveWithPipedFallback(vid, maxH) {
    const mirrors = [
        'https://pipedapi.kavin.rocks',
        'https://pipedapi.adminforge.de',
        'https://api.piped.private.coffee',
        'https://pipedapi.ducks.party'
    ];
    for (const base of mirrors) {
        try {
            const ac = new AbortController();
            const t = setTimeout(() => ac.abort(), 8000);
            const r = await fetch(`${base}/streams/${vid}`, { signal: ac.signal });
            clearTimeout(t);
            if (!r.ok) continue;
            const data = await r.json();
            const streams = Array.isArray(data.videoStreams) ? data.videoStreams : [];
            const muxed = streams.filter(s => !s.videoOnly && s.url && /mp4/i.test(s.mimeType || ''));
            if (muxed.length > 0) {
                muxed.sort((a, b) => Math.abs((parseInt(a.quality) || 360) - maxH) - Math.abs((parseInt(b.quality) || 360) - maxH));
                return { url: muxed[0].url, source: 'piped' };
            }
        } catch (e) {}
    }
    return { url: null };
}

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Gyankul Studies Fast YT Stream Server',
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
    const r1 = await resolveWithYtDlp(vid, 480);
    if (r1.url) {
        return res.json({ ok: true, source: r1.source, streamFound: true });
    }
    const r2 = await resolveWithPipedFallback(vid, 480);
    if (r2.url) {
        return res.json({ ok: true, source: r2.source, streamFound: true });
    }
    return res.status(502).json({
        ok: false,
        cookiesLoaded: Boolean(process.env.YT_COOKIES),
        ytDlpError: r1.error
    });
});

app.get('/download', async (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Invalid YouTube Video ID' });
    }

    const q = parseInt(req.query.quality, 10) || 480;
    const maxH = [360, 480, 720].includes(q) ? q : 480;

    let resolved = await resolveWithYtDlp(vid, maxH);
    if (!resolved.url) {
        const piped = await resolveWithPipedFallback(vid, maxH);
        if (piped.url) resolved = piped;
    }

    if (!resolved.url) {
        const isBotBlock = /sign in|bot|cookies|429/i.test(resolved.error || '');
        return res.status(502).json({
            error: isBotBlock
                ? 'YouTube bot-check blocked server (Render par YT_COOKIES add karein)'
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
            return res.status(502).json({ error: 'Upstream video stream error: ' + upstream.status });
        }

        const len = upstream.headers.get('content-length');
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
        if (len) {
            res.setHeader('Content-Length', len);
            res.setHeader('X-File-Size', len);
        }
        res.setHeader('X-Stream-Source', resolved.source || 'yt-dlp');
        res.setHeader('Cache-Control', 'no-store');

        const nodeStream = Readable.fromWeb(upstream.body);
        nodeStream.on('error', () => {
            if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
    } catch (err) {
        if (!res.headersSent) {
            res.status(502).json({ error: 'Stream proxy failed', detail: err.message });
        }
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log('Gyankul Fast YT Stream Server running on port', PORT);
});
