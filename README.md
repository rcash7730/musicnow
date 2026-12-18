# MusicNow

MusicNow is a local-first music studio with a browser-local audio library and a persistent server-side project queue. ACE-Step 1.5 is the primary music engine, but it is only used through a separately configured remote adapter or GPU worker. Songwriting uses a separately configured OpenAI-compatible endpoint; no model is downloaded or run by this app on the user's computer.

## Run

Requires Node.js 20 or newer. The server currently has no third-party npm dependencies.

```sh
cp .env.example .env
npm start
```

Open [http://localhost:4173](http://localhost:4173). The backend listens on loopback only. Queue metadata and temporary generated/provider input files are kept under `~/.musicnow` by default; set `MUSICNOW_DATA_DIR` to change this. The queue retains at most 100 jobs and persists it in `jobs.json` under that directory. Temporary generated audio is removed after it has been copied into the browser library. Final songs and imports are saved in the current browser's IndexedDB; clearing browser site data removes that browser's library.

## Engines and cost controls

Set `ACE_STEP_API_URL` to a remote ACE-Step 1.5 adapter endpoint. Set `ACE_STEP_API_KEY` if the adapter needs a bearer token; `ACE_STEP_MODEL` defaults to `ACE-Step 1.5`. The adapter receives a synchronous JSON `POST` with `model`, `task`, `prompt`, `lyrics`, `title`, `style`, `instrumental`, and `versions`. Audio-to-audio tasks additionally receive `sourceAudioBase64` and `sourceAudioType`. It must return audio synchronously in a supported shape such as `{ "tracks": [{ "title": "...", "style": "...", "audioUrl": "https://..." }] }` or a track containing `audioBase64`/`audio_base64`. Provider JSON responses are limited to 18 MB, so use an audio URL for larger files. The adapter is responsible for translating this normalized contract to the exact ACE-Step 1.5 deployment or GPU host API.

Requests enter a persistent, single-worker queue. ACE-Step HTTP 408/425/429/500/502/503/504 responses and network failures are retried with backoff, for up to 12 attempts, so the queue waits instead of launching concurrent GPU jobs. Jobs already running on the provider are not switched to another provider automatically. MusicNow does not provision GPU instances or guarantee that a free host will be available. Configure a remote worker/adapter separately; this repository does not include GPU hosting credentials or a bundled ACE-Step deployment.

Fal is an optional paid backup and is never selected automatically. It remains locked unless `FAL_API_URL`, `FAL_API_KEY`, and `ENABLE_PAID_FAL=true` are all set. MusicNow sends `FAL_API_KEY` using Fal's `Key` authentication and, for queued responses, polls Fal's `status_url` and reads `response_url`. Set `FAL_API_URL` to the chosen Fal model endpoint. Model input schemas vary, so use a thin adapter if that model does not accept MusicNow's normalized fields. Add returned CDN hosts to `FAL_AUDIO_HOSTS`. Accepted Fal jobs resume by polling after a server restart; Fal submissions are not automatically retried after ambiguous errors to avoid duplicate charges. Selecting Fal can incur provider charges.

## Songwriting

Set `LLM_API_URL` and `LLM_MODEL` for a separate OpenAI-compatible chat-completions endpoint. `LLM_API_KEY` is optional and is sent as an optional bearer token. `LLM_MODE=openai-compatible` is the only mode implemented by the server. MusicNow does not choose or host a songwriting model for you. The UI's **Write lyrics** action posts `prompt`, `theme`, and `style` to `/api/lyrics`; without both URL and model the endpoint returns 503 and no lyrics are generated.

## Audio editing and mastering

Library edit actions enqueue ACE-Step tasks for `vocal-removal`, `instrumental-removal`, `cover`, `extend`, or `remix` and send the selected source audio to the configured worker. Edit sources are limited to 20 MB. Source audio is stored temporarily under the configured data directory and removed after completion or terminal failure.

If FFmpeg is installed on the MusicNow host, the library's master action creates a new MP3 copy using FFmpeg loudness normalization (`-14 LUFS`, LRA 11, true peak -1.5 dB) at 192 kbps. The source remains unchanged. Audacity is not bundled or invoked; for multitrack arranging or hands-on mastering, edit/export audio externally and import it back into the browser library.

## Configuration and privacy

Copy `.env.example` to `.env` and add only endpoints and credentials you have obtained. `.env` is ignored by git. Provider secrets never go to browser JavaScript. The browser sends generation prompts to this backend, which forwards the normalized payload to the selected provider. Imported and completed library tracks remain in browser storage.

`ACE_STEP_AUDIO_HOSTS` and `FAL_AUDIO_HOSTS` are comma-separated host allowlists for provider audio downloads. The configured provider API host is allowed automatically. Provider audio URLs must use HTTPS (loopback/explicit localhost exceptions apply only to endpoint configuration and local test/provider hosts), and redirect hosts are checked too.

The backend exposes `/api/config`, `/api/jobs`, `/api/jobs/:id`, `/api/jobs/:id/cancel`, `/api/jobs/:id/ack`, `/api/lyrics`, `/api/master`, and `/api/audio` for the studio UI. `POST /api/jobs` accepts JSON with `provider`, `task`, `prompt`, `lyrics`, `title`, `style`, `instrumental`, `versions`, and optional `model`/`sourceAudioBase64`/`sourceAudioType`; it returns 202 for a queued job, or 503 for an unconfigured provider. Provider API formats vary: if your ACE-Step or Fal host does not implement the normalized MusicNow adapter contract above, put a small adapter in front of it. No provider is contacted until configured and the request is submitted.
