const express = require('express');
const cors = require('cors');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();

app.use(cors({
    origin: '*',
    exposedHeaders: ['Content-Length', 'X-File-Size', 'Content-Type']
}));

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        service: 'Gyankul Studies YT Offline Downloader',
        usage: '/download?v=YOUTUBE_ID&quality=480'
    });
});

app.get('/health', (req, res) => {
    res.status(200).send('OK');
});

app.get('/download', (req, res) => {
    const vid = String(req.query.v || '').trim();
    if (!/^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return res.status(400).json({ error: 'Invalid YouTube Video ID' });
    }

    const q = parseInt(req.query.quality, 10) || 480;
    const maxH = [360, 480, 720].includes(q) ? q : 480;
    const ytUrl = `https://www.youtube.com/watch?v=${vid}`;
    const outPath = path.join(os.tmpdir(), `gk_${vid}_${maxH}_${Date.now()}.mp4`);

    const args = [
        '-f', `bestvideo[height<=${maxH}][ext=mp4]+bestaudio[ext=m4a]/best[height<=${maxH}][ext=mp4]/best`,
        '--merge-output-format', 'mp4',
        '--no-playlist',
        '--no-warnings',
        '-o', outPath,
        ytUrl
    ];

    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        try {
            if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
        } catch (e) {}
    };

    const child = execFile('yt-dlp', args, { timeout: 240000 }, (err) => {
        if (err || !fs.existsSync(outPath)) {
            cleanup();
            if (!res.headersSent) {
                return res.status(500).json({ error: 'YouTube video fetch failed' });
            }
            return;
        }

        try {
            const stat = fs.statSync(outPath);
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Content-Length', stat.size);
            res.setHeader('X-File-Size', stat.size);
            res.setHeader('Cache-Control', 'no-store');

            const stream = fs.createReadStream(outPath);
            stream.on('error', () => {
                cleanup();
                if (!res.writableEnded) res.end();
            });
            stream.on('close', cleanup);
            res.on('close', cleanup);
            stream.pipe(res);
        } catch (streamErr) {
            cleanup();
            if (!res.headersSent) {
                res.status(500).json({ error: 'Stream read failed' });
            }
        }
    });

    req.on('close', () => {
        if (!res.writableEnded) {
            try { child.kill('SIGKILL'); } catch (e) {}
            cleanup();
        }
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log('Gyankul YT Downloader running on port', PORT);
});
