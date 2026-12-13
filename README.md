# Gyankul YT Server

YouTube offline video stream backend for Gyankul Studies app.

## Endpoints
- `GET /` — Status check
- `GET /health` — Health check
- `GET /download?v=<YOUTUBE_ID>&quality=<360|480|720>` — Streams MP4 directly to app private IndexedDB storage
