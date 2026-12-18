# MusicNow

MusicNow is a local-first music creation studio that runs as a webpage. It includes a song prompt studio, style and lyric inputs, instrumental and variation settings, an audio library, collections, favorites, imports, playback, search, and downloads. Imported and generated audio files are stored in the browser's IndexedDB; they are not uploaded by the app.

## Run locally

Requires Node.js 20 or newer. No package installation is needed.

```sh
npm start
```

Open [http://localhost:4173](http://localhost:4173). For browser storage, use the same browser and device each time. Clearing browser site data removes the local library. Large files are subject to the browser's available storage quota.

## Connect a generation provider

Keep provider credentials on the local server, not in browser code. Set these environment variables before starting the server:

```sh
MUSIC_API_URL=https://your-provider.example/v1/music/generate
MUSIC_API_KEY=your-private-key
MUSIC_AUDIO_HOSTS=cdn.your-provider.example
npm start
```

`MUSIC_API_URL` must be a synchronous `POST` endpoint that accepts a JSON body containing `prompt`, `lyrics`, `title`, `style`, `instrumental`, `model`, and `versions`, authenticated with `Authorization: Bearer <key>`. It must respond with JSON containing either one track's `audioUrl`/`audio_url` (or `url`/`downloadUrl`) or `audioBase64`/`audio_base64`; multiple results can be returned as `{ "tracks": [...] }`. Optional result fields include `title`, `style`, and `mimeType`. Audio URLs must be HTTPS and their host must match `MUSIC_AUDIO_HOSTS` (comma-separated); redirects are checked too. Audio downloads are capped at 100 MB.

Music generation APIs differ in authentication, request fields, task polling, and response format. This generic adapter does not pretend those formats are interchangeable: asynchronous-task providers or providers with a different contract need a small provider-specific adapter in `server.js`. No generation API is called until it is configured.

## Local data

Song audio and metadata are saved in IndexedDB in the current browser profile. Collection names use localStorage. The player can play, seek, change volume, and download songs; imported audio can be favorited, organized, searched, or deleted.
