const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const ROOT = __dirname;
const MAX_JSON_BYTES = 28 * 1024 * 1024;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MAX_PROVIDER_RESPONSE_BYTES = 18 * 1024 * 1024;
const MAX_JOBS = 100;
const QUEUE_RETRY_LIMIT = 12;
const QUEUE_RETRY_MAX_MS = 5 * 60 * 1000;
const ALLOWED_TASKS = new Set([
  "text-to-music",
  "lyrics-to-music",
  "instrumental",
  "cover",
  "extend",
  "vocal-removal",
  "instrumental-removal",
  "remix",
]);
const STATIC_FILES = new Set(["/index.html", "/styles.css", "/app.js"]);
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

let jobs = [];
let jobsLoaded = false;
let queueRunning = false;
let persistChain = Promise.resolve();
let ffmpegAvailable;
const abortControllers = new Map();

function loadEnvFile() {
  let contents;
  try {
    contents = fs.readFileSync(path.join(ROOT, ".env"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, "$2");
    process.env[match[1]] = value;
  }
}

loadEnvFile();

const PORT = Number(process.env.PORT || 4173);

function dataDirectory() {
  return path.resolve(process.env.MUSICNOW_DATA_DIR || path.join(os.homedir(), ".musicnow"));
}

function jobsFile() {
  return path.join(dataDirectory(), "jobs.json");
}

function outputDirectory(jobId) {
  return path.join(dataDirectory(), "outputs", jobId);
}

async function removeJobAudio(job) {
  if (job.sourceAudioPath) await fs.promises.rm(job.sourceAudioPath, { force: true });
  await fs.promises.rm(outputDirectory(job.id), { recursive: true, force: true });
}

function publicProviderConfig() {
  const aceUrl = process.env.ACE_STEP_API_URL || "";
  const falUrl = process.env.FAL_API_URL || "";
  const llmUrl = process.env.LLM_API_URL || "";
  const falConfigured = Boolean(falUrl && process.env.FAL_API_KEY);
  const falPaidEnabled = process.env.ENABLE_PAID_FAL === "true";
  return {
    music: {
      primary: "ace-step",
      aceStep: {
        ready: Boolean(aceUrl),
        model: process.env.ACE_STEP_MODEL || "ACE-Step 1.5",
        queueDepth: jobs.filter((job) => job.provider === "ace-step" && job.status === "queued").length,
      },
      fal: {
        configured: falConfigured,
        enabled: falConfigured && falPaidEnabled,
        paid: true,
        note: falConfigured && falPaidEnabled
          ? "Paid backup is enabled by server configuration."
          : "Locked. Set ENABLE_PAID_FAL=true and provide FAL_API_URL/FAL_API_KEY to allow paid requests.",
      },
    },
    songwriting: {
      ready: Boolean(llmUrl && process.env.LLM_MODEL),
      model: process.env.LLM_MODEL || "not configured",
      mode: process.env.LLM_MODE || "openai-compatible",
    },
    mastering: {
      available: Boolean(ffmpegAvailable),
      tool: "FFmpeg",
    },
    queue: {
      concurrency: 1,
      pending: jobs.filter((job) => job.status === "queued").length,
      running: jobs.filter((job) => job.status === "running").length,
      paidFallbackAutomatic: false,
    },
  };
}

function getProviderConfig(provider) {
  if (provider === "ace-step") {
    return {
      provider,
      url: process.env.ACE_STEP_API_URL,
      key: process.env.ACE_STEP_API_KEY,
    };
  }
  if (provider === "fal") {
    const enabled = process.env.ENABLE_PAID_FAL === "true";
    return {
      provider,
      url: enabled ? process.env.FAL_API_URL : "",
      key: enabled ? process.env.FAL_API_KEY : "",
    };
  }
  return null;
}

function localHostname(hostname) {
  return hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname.endsWith(".localhost");
}

function parseSecureUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && localHostname(url.hostname))) {
    throw new Error(`${label} must use HTTPS (HTTP is allowed for localhost services).`);
  }
  if (url.username || url.password) throw new Error(`${label} must not include credentials in its URL.`);
  return url;
}

function audioHosts() {
  const hosts = [
    ...(process.env.ACE_STEP_AUDIO_HOSTS || "").split(","),
    ...(process.env.FAL_AUDIO_HOSTS || "").split(","),
  ].map((host) => host.trim().toLowerCase()).filter(Boolean);
  for (const providerUrl of [process.env.ACE_STEP_API_URL, process.env.FAL_API_URL]) {
    if (!providerUrl) continue;
    try {
      hosts.push(new URL(providerUrl).hostname.toLowerCase());
    } catch {
      // Invalid endpoint configuration is surfaced on the provider request.
    }
  }
  return new Set(hosts);
}

function isAllowedAudioUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (
    localHostname(host) ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return false;
  }
  return audioHosts().has(host);
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(payload));
}

function readBody(request, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let rejected = false;
    request.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        rejected = true;
        reject(new Error("Request is too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    request.on("error", (error) => {
      if (!rejected) reject(error);
    });
  });
}

async function readJson(request) {
  const buffer = await readBody(request);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

async function ensureJobsLoaded() {
  if (jobsLoaded) return;
  jobsLoaded = true;
  try {
    const parsed = JSON.parse(await fs.promises.readFile(jobsFile(), "utf8"));
    if (!Array.isArray(parsed)) return;
    jobs = parsed.slice(-MAX_JOBS).map((job) => {
      if (job.status === "running") {
        if (job.provider === "fal" && !job.providerStatusUrl) {
          return {
            ...job,
            status: "failed",
            message: "Server restarted before Fal's request ID was saved. Check your Fal account before manually retrying.",
            updatedAt: new Date().toISOString(),
          };
        }
        return { ...job, status: "queued", message: "Resuming after server restart.", nextAttemptAt: Date.now() };
      }
      return job;
    });
  } catch (error) {
    if (error.code !== "ENOENT") console.error(`Could not load saved jobs: ${error.message}`);
  }
}

function persistJobs() {
  persistChain = persistChain.then(async () => {
    await fs.promises.mkdir(dataDirectory(), { recursive: true, mode: 0o700 });
    const file = jobsFile();
    const temporaryFile = `${file}.tmp`;
    await fs.promises.writeFile(temporaryFile, JSON.stringify(jobs.slice(-MAX_JOBS)), { mode: 0o600 });
    await fs.promises.rename(temporaryFile, file);
  });
  return persistChain;
}

function publicJob(job) {
  const queuePosition = job.status === "queued"
    ? jobs.filter((item) => item.status === "queued" && item.createdAt <= job.createdAt).length
    : 0;
  return {
    id: job.id,
    provider: job.provider,
    task: job.task,
    status: job.status,
    message: job.message,
    attempts: job.attempts,
    queuePosition,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    result: job.status === "completed" ? job.result : undefined,
    outputsReleased: job.status === "completed" ? Boolean(job.outputsReleased) : undefined,
  };
}

function retryDelay(attempt, retryAfter) {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 1000), QUEUE_RETRY_MAX_MS);
    const dateDelay = Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(dateDelay) && dateDelay > 0) return Math.min(dateDelay, QUEUE_RETRY_MAX_MS);
  }
  return Math.min(5_000 * (2 ** Math.max(0, attempt - 1)), QUEUE_RETRY_MAX_MS);
}

function delay(milliseconds, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason || new Error("Request cancelled."));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

class ProviderError extends Error {
  constructor(message, { retryable = false, retryAfter = "" } = {}) {
    super(message);
    this.retryable = retryable;
    this.retryAfter = retryAfter;
  }
}

async function readProviderJson(response) {
  const chunks = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > MAX_PROVIDER_RESPONSE_BYTES) {
        throw new ProviderError("Generation provider returned an oversized response.");
      }
      chunks.push(chunk);
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError("Generation provider must return JSON in the MusicNow adapter format.");
  }
}

function cleanText(value, maxLength) {
  return String(value || "").trim().slice(0, maxLength);
}

function audioMimeType(value) {
  const mimeType = cleanText(value, 80);
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType) ? mimeType : "audio/mpeg";
}

async function downloadProviderAudio(value, fallbackMimeType) {
  let sourceUrl = value;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    let upstream;
    for (let redirects = 0; redirects < 4; redirects += 1) {
      if (!isAllowedAudioUrl(sourceUrl)) {
        throw new ProviderError("Provider audio host is not allowed. Add it to ACE_STEP_AUDIO_HOSTS or FAL_AUDIO_HOSTS.");
      }
      upstream = await fetch(sourceUrl, { redirect: "manual", signal: controller.signal });
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get("location");
      if (!location) break;
      sourceUrl = new URL(location, sourceUrl).href;
    }
    if (!upstream?.ok || !upstream.body) {
      throw new ProviderError(`Could not download generated audio (${upstream?.status || "no response"}).`);
    }
    const declaredLength = Number(upstream.headers.get("content-length") || 0);
    if (declaredLength > MAX_AUDIO_BYTES) {
      throw new ProviderError("Generated audio exceeds the 100 MB limit.");
    }
    const chunks = [];
    let length = 0;
    for await (const chunk of upstream.body) {
      length += chunk.length;
      if (length > MAX_AUDIO_BYTES) throw new ProviderError("Generated audio exceeds the 100 MB limit.");
      chunks.push(chunk);
    }
    if (!length) throw new ProviderError("Provider returned an empty audio file.");
    const contentType = upstream.headers.get("content-type") || "";
    return {
      buffer: Buffer.concat(chunks, length),
      mimeType: contentType.startsWith("audio/") ? audioMimeType(contentType) : audioMimeType(fallbackMimeType),
    };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(error.name === "AbortError" ? "Generated audio download timed out." : error.message);
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeJobInput(input) {
  const task = cleanText(input.task || "text-to-music", 40);
  if (!ALLOWED_TASKS.has(task)) throw new Error("Choose a supported music task.");
  const prompt = cleanText(input.prompt, 4000);
  const lyrics = cleanText(input.lyrics, 8000);
  if (!prompt && !lyrics && !input.sourceAudioBase64) {
    throw new Error("Add a song description, lyrics, or source audio.");
  }
  if (task === "lyrics-to-music" && !lyrics) {
    throw new Error("Add lyrics or use the Write lyrics action before choosing lyrics-to-music.");
  }
  const provider = input.provider === "fal" ? "fal" : "ace-step";
  const sourceAudioBase64 = typeof input.sourceAudioBase64 === "string" ? input.sourceAudioBase64 : "";
  if (sourceAudioBase64.length > 27 * 1024 * 1024) throw new Error("Source audio exceeds the 20 MB edit limit.");
  return {
    provider,
    task,
    prompt,
    lyrics,
    title: cleanText(input.title, 120),
    style: cleanText(input.style, 500),
    instrumental: Boolean(input.instrumental),
    model: cleanText(input.model, 100),
    versions: Math.max(1, Math.min(4, Number(input.versions) || 1)),
    sourceAudioBase64,
    sourceAudioType: cleanText(input.sourceAudioType, 100) || "audio/mpeg",
  };
}

async function normalizeProviderResult(job, result, endpointUrl) {
  const responseTracks = Array.isArray(result.tracks)
    ? result.tracks
    : Array.isArray(result.data)
      ? result.data
      : [result.track || result.data || result];
  const tracks = [];
  const directory = outputDirectory(job.id);
  for (const [index, rawTrack] of responseTracks.entries()) {
    const track = rawTrack && typeof rawTrack === "object" ? rawTrack : {};
    let audioUrl = track.audioUrl || track.audio_url || track.url || track.downloadUrl || track.download_url ||
      track.audio?.url || track.audio_file?.url || track.audioFile?.url;
    const encodedAudio = track.audioBase64 || track.audio_base64 || track.audio;
    let audioBuffer;
    let mimeType = audioMimeType(track.mimeType || track.mime_type);
    if (typeof audioUrl === "string" && audioUrl) {
      audioUrl = new URL(audioUrl, endpointUrl).href;
      if (!isAllowedAudioUrl(audioUrl)) {
        throw new ProviderError("Provider audio host is not allowed. Add it to ACE_STEP_AUDIO_HOSTS or FAL_AUDIO_HOSTS.");
      }
      const downloaded = await downloadProviderAudio(audioUrl, mimeType);
      audioBuffer = downloaded.buffer;
      mimeType = downloaded.mimeType;
    } else if (typeof encodedAudio === "string") {
      const cleanBase64 = encodedAudio.replace(/^data:audio\/[^;]+;base64,/, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanBase64)) {
        throw new ProviderError("Provider returned invalid base64 audio.");
      }
      audioBuffer = Buffer.from(cleanBase64, "base64");
      if (!audioBuffer.length || audioBuffer.length > MAX_AUDIO_BYTES) {
        throw new ProviderError("Generated audio is empty or exceeds the 100 MB limit.");
      }
      mimeType = audioMimeType(track.mimeType || track.mime_type);
    }
    if (!audioBuffer) continue;
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(directory, `${index}.audio`), audioBuffer, { mode: 0o600 });
    audioUrl = `/api/jobs/${encodeURIComponent(job.id)}/audio/${index}`;
    tracks.push({
      title: cleanText(track.title, 120) || job.title || `MusicNow ${job.task}`,
      style: cleanText(track.style, 500) || job.style,
      audioUrl,
      mimeType,
    });
  }
  if (!tracks.length) {
    const taskId = result.id || result.taskId || result.task_id;
    const message = taskId
      ? `Provider returned asynchronous task ${taskId}. Configure a synchronous ACE-Step adapter endpoint.`
      : "Provider response contained no tracks. Expected tracks[] or audioUrl/audio_url/audioBase64.";
    throw new ProviderError(message);
  }
  return tracks;
}

async function callMusicProvider(job, signal) {
  const config = getProviderConfig(job.provider);
  if (!config?.url || (job.provider === "fal" && !config.key)) {
    throw new ProviderError(`${job.provider} is not configured.`, { retryable: false });
  }
  let target;
  try {
    target = parseSecureUrl(config.url, `${job.provider} endpoint`);
  } catch (error) {
    throw new ProviderError(error.message);
  }

  const payload = {
    model: job.model || (job.provider === "ace-step" ? process.env.ACE_STEP_MODEL || "ACE-Step 1.5" : ""),
    task: job.task,
    prompt: job.prompt,
    lyrics: job.lyrics,
    title: job.title,
    style: job.style,
    instrumental: job.instrumental,
    versions: job.versions,
  };
  if (job.sourceAudioPath) {
    const buffer = await fs.promises.readFile(job.sourceAudioPath);
    payload.sourceAudioBase64 = buffer.toString("base64");
    payload.sourceAudioType = job.sourceAudioType;
  }

  if (job.provider === "fal" && job.providerStatusUrl) {
    return waitForFalResult({
      request_id: job.providerRequestId,
      status_url: job.providerStatusUrl,
      response_url: job.providerResponseUrl,
      cancel_url: job.providerCancelUrl,
    }, target.href, config.key, signal, job);
  }

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "POST",
      headers: {
        ...(config.key ? { Authorization: `${job.provider === "fal" ? "Key" : "Bearer"} ${config.key}` } : {}),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });
  } catch (error) {
    if (error.name === "AbortError") throw error;
    const retryable = job.provider === "ace-step";
    throw new ProviderError(
      job.provider === "fal"
        ? `Fal submission outcome is unknown (${error.message}); check the provider before manually retrying.`
        : `Could not reach ${job.provider}: ${error.message}`,
      { retryable },
    );
  }

  let result;
  try {
    result = await readProviderJson(upstream);
  } catch (error) {
    if ([408, 425, 429, 500, 502, 503, 504].includes(upstream.status)) {
      throw new ProviderError(`${job.provider} is busy; waiting for capacity.`, {
        retryable: job.provider === "ace-step",
        retryAfter: upstream.headers.get("retry-after"),
      });
    }
    throw error;
  }
  if (!upstream.ok) {
    const message = result.error?.message || result.error || result.message || upstream.statusText;
    const retryable = job.provider === "ace-step" &&
      [408, 425, 429, 500, 502, 503, 504].includes(upstream.status);
    throw new ProviderError(`${job.provider} returned ${upstream.status}: ${String(message).slice(0, 400)}`, {
      retryable,
      retryAfter: upstream.headers.get("retry-after"),
    });
  }
  if (job.provider === "fal" && (result.request_id || result.requestId) && result.status_url) {
    result = await waitForFalResult(result, target, config.key, signal, job);
  }
  return normalizeProviderResult(job, result, target.href);
}

function falRequestUrl(value, endpoint) {
  let url;
  try {
    url = new URL(value, endpoint);
  } catch {
    throw new ProviderError("Fal returned an invalid queue URL.");
  }
  const configuredHost = new URL(endpoint).hostname.toLowerCase();
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && localHostname(host))
  ) {
    throw new ProviderError("Fal queue URLs must use HTTPS.");
  }
  if (host !== configuredHost && host !== "fal.run" && !host.endsWith(".fal.run")) {
    throw new ProviderError("Fal returned a queue URL on an untrusted host.");
  }
  return url;
}

async function waitForFalResult(initial, endpoint, apiKey, signal, job) {
  const statusUrl = falRequestUrl(initial.status_url, endpoint);
  const resultUrl = initial.response_url ? falRequestUrl(initial.response_url, endpoint) : null;
  const cancelUrl = initial.cancel_url ? falRequestUrl(initial.cancel_url, endpoint) : null;
  job.providerRequestId = initial.request_id || initial.requestId || job.providerRequestId || "";
  job.providerStatusUrl = statusUrl.href;
  job.providerResponseUrl = resultUrl?.href || "";
  job.providerCancelUrl = cancelUrl?.href || "";
  await persistJobs();
  const deadline = Date.now() + 20 * 60 * 1000;
  while (Date.now() < deadline) {
    let response;
    try {
      response = await fetch(statusUrl, {
        headers: { Authorization: `Key ${apiKey}`, Accept: "application/json" },
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      job.message = "Fal status check is temporarily unavailable; keeping the accepted request and retrying its status.";
      await persistJobs();
      await delay(5000, signal);
      continue;
    }
    let status;
    try {
      status = await readProviderJson(response);
    } catch (error) {
      if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
        job.message = `Fal status returned ${response.status}; keeping the accepted request and retrying its status.`;
        await persistJobs();
        await delay(retryDelay(job.attempts, response.headers.get("retry-after")), signal);
        continue;
      }
      throw error;
    }
    if (!response.ok) {
      if ([408, 425, 429, 500, 502, 503, 504].includes(response.status)) {
        job.message = `Fal status returned ${response.status}; keeping the accepted request and retrying its status.`;
        await persistJobs();
        await delay(retryDelay(job.attempts, response.headers.get("retry-after")), signal);
        continue;
      }
      throw new ProviderError(`Fal status check returned ${response.status}.`);
    }
    const state = String(status.status || "").toUpperCase();
    if (state === "COMPLETED") {
      const outputUrl = status.response_url ? falRequestUrl(status.response_url, endpoint) : resultUrl;
      if (!outputUrl) return status.response || status;
      const outputResponse = await fetch(outputUrl, {
        headers: { Authorization: `Key ${apiKey}`, Accept: "application/json" },
        signal,
      });
      if (!outputResponse.ok) throw new ProviderError(`Fal result download returned ${outputResponse.status}.`);
      return readProviderJson(outputResponse);
    }
    if (state === "FAILED" || state === "CANCELLED") {
      throw new ProviderError(`Fal job ${state.toLowerCase()}: ${String(status.error || status.logs || "provider rejected the request").slice(0, 400)}`);
    }
    job.message = `Fal is ${state === "IN_QUEUE" ? "waiting in its paid queue" : "processing"}…`;
    await delay(2500, signal);
  }
  throw new ProviderError("Fal generation timed out.", { retryable: true });
}

async function processJob(job) {
  job.status = "running";
  job.message = `Sending request to ${job.provider === "ace-step" ? "ACE-Step 1.5" : "fal"}…`;
  job.attempts += 1;
  job.updatedAt = new Date().toISOString();
  await persistJobs();
  const controller = new AbortController();
  abortControllers.set(job.id, controller);
  const timeout = setTimeout(() => controller.abort(new Error("Music generation timed out.")), 20 * 60 * 1000);
  try {
    job.result = { tracks: await callMusicProvider(job, controller.signal) };
    job.status = "completed";
    job.message = "Generation complete. Audio is ready to save to your local library.";
    job.nextAttemptAt = 0;
    if (job.sourceAudioPath) await fs.promises.rm(job.sourceAudioPath, { force: true });
  } catch (error) {
    if (job.status === "cancelled") return;
    const retryable = error instanceof ProviderError && error.retryable;
    if (retryable && job.attempts < QUEUE_RETRY_LIMIT) {
      const wait = retryDelay(job.attempts, error.retryAfter);
      job.status = "queued";
      job.message = `${error.message} Retrying in ${Math.ceil(wait / 1000)} seconds.`;
      job.nextAttemptAt = Date.now() + wait;
    } else {
      job.status = "failed";
      job.message = error.name === "AbortError" ? "Generation timed out." : error.message;
      job.nextAttemptAt = 0;
      await removeJobAudio(job);
    }
  } finally {
    clearTimeout(timeout);
    abortControllers.delete(job.id);
    job.updatedAt = new Date().toISOString();
    await persistJobs();
  }
}

function scheduleQueue() {
  if (queueRunning) return;
  queueRunning = true;
  void (async () => {
    try {
      await ensureJobsLoaded();
      while (true) {
        const queued = jobs.filter((job) => job.status === "queued")
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        if (!queued.length) break;
        const now = Date.now();
        const next = queued[0];
        if (!next.nextAttemptAt || next.nextAttemptAt <= now) {
          await processJob(next);
          continue;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, Math.max(250, next.nextAttemptAt - now))));
      }
    } catch (error) {
      console.error(`Music queue failed: ${error.message}`);
    } finally {
      queueRunning = false;
      if (jobs.some((job) => job.status === "queued")) {
        setTimeout(scheduleQueue, 100).unref();
      }
    }
  })();
}

async function enqueueJob(request, response) {
  let input;
  try {
    input = normalizeJobInput(await readJson(request));
  } catch (error) {
    return sendJson(response, 400, { error: error.message });
  }
  const config = getProviderConfig(input.provider);
  if (!config?.url || (input.provider === "fal" && !config.key)) {
    return sendJson(response, 503, {
      error: input.provider === "fal"
        ? "Fal backup is locked. Paid requests require FAL_API_URL, FAL_API_KEY, and ENABLE_PAID_FAL=true."
        : "ACE-Step is not connected yet. Set ACE_STEP_API_URL to your remote ACE-Step 1.5 worker.",
    });
  }

  await ensureJobsLoaded();
  if (jobs.length >= MAX_JOBS) {
    const removable = jobs.findIndex((item) => ["completed", "failed", "cancelled"].includes(item.status));
    if (removable < 0) {
      return sendJson(response, 429, { error: "The project queue is full. Wait for a job to finish before adding another." });
    }
    const [oldJob] = jobs.splice(removable, 1);
    await removeJobAudio(oldJob);
  }
  const job = {
    id: randomUUID(),
    provider: input.provider,
    task: input.task,
    prompt: input.prompt,
    lyrics: input.lyrics,
    title: input.title,
    style: input.style,
    instrumental: input.instrumental,
    versions: input.versions,
    model: input.model,
    sourceAudioPath: "",
    sourceAudioType: input.sourceAudioType,
    status: "queued",
    message: "Waiting for the single remote GPU worker.",
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  if (input.sourceAudioBase64) {
    const clean = input.sourceAudioBase64.replace(/^data:audio\/[^;]+;base64,/, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
      return sendJson(response, 400, { error: "Source audio must be base64-encoded audio." });
    }
    const audio = Buffer.from(clean, "base64");
    if (!audio.length || audio.length > 20 * 1024 * 1024) {
      return sendJson(response, 400, { error: "Source audio must be between 1 byte and 20 MB." });
    }
    const directory = path.join(dataDirectory(), "inputs");
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    job.sourceAudioPath = path.join(directory, `${job.id}.audio`);
    await fs.promises.writeFile(job.sourceAudioPath, audio, { mode: 0o600 });
  }

  jobs.push(job);
  await persistJobs();
  const view = publicJob(job);
  scheduleQueue();
  sendJson(response, 202, view);
}

async function handleLyrics(request, response) {
  if (!process.env.LLM_API_URL || !process.env.LLM_MODEL) {
    return sendJson(response, 503, {
      error: "Songwriting is not configured. Set LLM_API_URL and LLM_MODEL to an open-source model endpoint.",
    });
  }
  let input;
  try {
    input = await readJson(request);
  } catch (error) {
    return sendJson(response, 400, { error: error.message });
  }
  const theme = cleanText(input.theme, 2000);
  const style = cleanText(input.style, 500);
  const prompt = cleanText(input.prompt, 3000);
  if (!theme && !prompt) return sendJson(response, 400, { error: "Describe the song before writing lyrics." });

  let target;
  try {
    target = parseSecureUrl(process.env.LLM_API_URL, "LLM_API_URL");
  } catch (error) {
    return sendJson(response, 500, { error: error.message });
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const upstream = await fetch(target, {
      method: "POST",
      headers: {
        ...(process.env.LLM_API_KEY ? { Authorization: `Bearer ${process.env.LLM_API_KEY}` } : {}),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        model: process.env.LLM_MODEL || "open-source model",
        temperature: 0.85,
        max_tokens: 1200,
        messages: [
          {
            role: "system",
            content: "Write original, singable song lyrics. Use clear section labels such as [Verse], [Chorus], and [Bridge]. Do not imitate a named living artist. Return lyrics only.",
          },
          {
            role: "user",
            content: `Song idea: ${prompt || theme}\nTheme: ${theme || prompt}\nStyle and mood: ${style || "use the mood implied by the idea"}`,
          },
        ],
      }),
      signal: controller.signal,
    });
    const result = await readProviderJson(upstream);
    if (!upstream.ok) {
      const message = result.error?.message || result.error || result.message || upstream.statusText;
      return sendJson(response, 502, { error: `Songwriting model returned ${upstream.status}: ${String(message).slice(0, 400)}` });
    }
    const lyrics = result.choices?.[0]?.message?.content || result.message?.content || result.response;
    if (typeof lyrics !== "string" || !lyrics.trim()) {
      return sendJson(response, 502, { error: "Songwriting model returned no lyrics in its response." });
    }
    return sendJson(response, 200, { lyrics: lyrics.trim() });
  } catch (error) {
    const message = error.name === "AbortError" ? "Songwriting request timed out." : error.message;
    return sendJson(response, 502, { error: message });
  } finally {
    clearTimeout(timeout);
  }
}

async function handleAudio(request, response, requestUrl) {
  const source = requestUrl.searchParams.get("url");
  if (!source || !isAllowedAudioUrl(source)) {
    return sendJson(response, 400, {
      error: "Audio URL must use HTTPS and a host listed in ACE_STEP_AUDIO_HOSTS or FAL_AUDIO_HOSTS.",
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    let sourceUrl = source;
    let upstream;
    for (let redirects = 0; redirects < 4; redirects += 1) {
      upstream = await fetch(sourceUrl, { redirect: "manual", signal: controller.signal });
      if (![301, 302, 303, 307, 308].includes(upstream.status)) break;
      const location = upstream.headers.get("location");
      if (!location) break;
      sourceUrl = new URL(location, sourceUrl).href;
      if (!isAllowedAudioUrl(sourceUrl)) {
        return sendJson(response, 403, { error: "Audio redirect host is not allowed." });
      }
    }
    if (!upstream?.ok || !upstream.body) {
      return sendJson(response, 502, { error: "Could not download audio from the provider." });
    }
    const declaredSize = Number(upstream.headers.get("content-length") || 0);
    if (declaredSize > MAX_AUDIO_BYTES) {
      return sendJson(response, 413, { error: "Audio file exceeds the 100 MB limit." });
    }
    response.writeHead(200, {
      "Content-Type": upstream.headers.get("content-type")?.startsWith("audio/")
        ? upstream.headers.get("content-type")
        : "audio/mpeg",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    let total = 0;
    for await (const chunk of upstream.body) {
      total += chunk.length;
      if (total > MAX_AUDIO_BYTES) {
        response.destroy(new Error("Audio file exceeds the 100 MB limit."));
        return;
      }
      response.write(chunk);
    }
    response.end();
  } catch (error) {
    if (!response.headersSent) {
      sendJson(response, 502, {
        error: error.name === "AbortError" ? "Audio download timed out." : error.message,
      });
    } else {
      response.destroy(error);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function serveJobAudio(response, jobId, index) {
  if (!/^\d+$/.test(index)) return sendJson(response, 400, { error: "Invalid audio track index." });
  await ensureJobsLoaded();
  const job = jobs.find((item) => item.id === jobId);
  if (!job || job.status !== "completed") return sendJson(response, 404, { error: "Audio is not available." });
  const file = path.join(outputDirectory(jobId), `${Number(index)}.audio`);
  fs.createReadStream(file)
    .on("error", () => sendJson(response, 404, { error: "Generated audio file was not found." }))
    .on("open", () => {
      response.writeHead(200, {
        "Content-Type": audioMimeType(job.result?.tracks?.[Number(index)]?.mimeType),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
    })
    .pipe(response);
}

async function checkFfmpeg() {
  if (ffmpegAvailable !== undefined) return ffmpegAvailable;
  ffmpegAvailable = await new Promise((resolve) => {
    const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", ["-version"], { stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  return ffmpegAvailable;
}

async function handleMaster(request, response, requestUrl) {
  if (!await checkFfmpeg()) {
    return sendJson(response, 503, {
      error: "FFmpeg is not installed. Install FFmpeg and restart MusicNow to enable local mastering.",
    });
  }
  let input;
  try {
    input = await readBody(request, MAX_AUDIO_BYTES);
  } catch (error) {
    return sendJson(response, 400, { error: error.message });
  }
  if (!input.length) return sendJson(response, 400, { error: "Choose an audio file to master." });
  const preset = requestUrl.searchParams.get("preset") || "streaming";
  const loudness = preset === "podcast" ? "-18" : "-14";
  const args = [
    "-hide_banner", "-loglevel", "error", "-i", "pipe:0",
    "-af", `loudnorm=I=${loudness}:LRA=11:TP=-1.5`,
    "-codec:a", "libmp3lame", "-b:a", "192k", "-f", "mp3", "pipe:1",
  ];
  const child = spawn(process.env.FFMPEG_PATH || "ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
  const output = [];
  let outputLength = 0;
  let errorText = "";
  child.stdout.on("data", (chunk) => {
    outputLength += chunk.length;
    if (outputLength > MAX_AUDIO_BYTES) child.kill("SIGKILL");
    else output.push(chunk);
  });
  child.stderr.on("data", (chunk) => { errorText = `${errorText}${chunk}`.slice(-2000); });
  child.once("error", (error) => sendJson(response, 503, { error: `Could not start FFmpeg: ${error.message}` }));
  child.once("close", (code) => {
    if (response.headersSent) return;
    if (code !== 0 || !outputLength) {
      return sendJson(response, 422, { error: `FFmpeg could not master this audio. ${errorText.trim()}` });
    }
    response.writeHead(200, {
      "Content-Type": "audio/mpeg",
      "Content-Disposition": 'attachment; filename="musicnow-mastered.mp3"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(Buffer.concat(output, outputLength));
  });
  child.stdin.on("error", () => {});
  child.stdin.end(input);
}

async function route(request, response) {
  const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (request.method === "GET" && requestUrl.pathname === "/api/config") {
    await ensureJobsLoaded();
    return sendJson(response, 200, publicProviderConfig());
  }
  if (request.method === "GET" && requestUrl.pathname === "/api/jobs") {
    await ensureJobsLoaded();
    return sendJson(response, 200, jobs.slice().reverse().map(publicJob));
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/jobs") {
    return enqueueJob(request, response);
  }
  const jobMatch = requestUrl.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})(?:\/(cancel|ack|audio\/(\d+)))?$/i);
  if (jobMatch && request.method === "GET" && !jobMatch[2]) {
    await ensureJobsLoaded();
    const job = jobs.find((item) => item.id === jobMatch[1]);
    return job ? sendJson(response, 200, publicJob(job)) : sendJson(response, 404, { error: "Job not found." });
  }
  if (jobMatch && request.method === "POST" && jobMatch[2] === "ack") {
    await ensureJobsLoaded();
    const job = jobs.find((item) => item.id === jobMatch[1]);
    if (!job || job.status !== "completed") return sendJson(response, 404, { error: "Completed job not found." });
    await removeJobAudio(job);
    job.outputsReleased = true;
    job.updatedAt = new Date().toISOString();
    await persistJobs();
    return sendJson(response, 200, { ok: true });
  }
  if (jobMatch && request.method === "POST" && jobMatch[2] === "cancel") {
    await ensureJobsLoaded();
    const job = jobs.find((item) => item.id === jobMatch[1]);
    if (!job) return sendJson(response, 404, { error: "Job not found." });
    if (["completed", "failed", "cancelled"].includes(job.status)) {
      return sendJson(response, 409, { error: `This job is already ${job.status}.` });
    }
    if (job.provider === "fal" && job.status === "running" && job.providerRequestId) {
      if (!job.providerCancelUrl) {
        return sendJson(response, 409, {
          error: "Fal did not provide a remote cancel URL. The paid provider job may still be running.",
        });
      }
      if (!process.env.FAL_API_KEY) {
        return sendJson(response, 503, { error: "FAL_API_KEY is needed to cancel the accepted Fal job." });
      }
      try {
        const cancelUrl = falRequestUrl(job.providerCancelUrl, process.env.FAL_API_URL);
        const cancelled = await fetch(cancelUrl, {
          method: "POST",
          headers: { Authorization: `Key ${process.env.FAL_API_KEY}`, "Content-Type": "application/json" },
          body: "{}",
        });
        if (!cancelled.ok) {
          return sendJson(response, 502, { error: `Fal could not cancel the remote request (${cancelled.status}).` });
        }
      } catch (error) {
        return sendJson(response, 502, { error: `Could not cancel the remote Fal request: ${error.message}` });
      }
    }
    job.status = "cancelled";
    job.message = "Cancelled by user.";
    job.updatedAt = new Date().toISOString();
    abortControllers.get(job.id)?.abort();
    await removeJobAudio(job);
    await persistJobs();
    return sendJson(response, 200, publicJob(job));
  }
  if (jobMatch && request.method === "GET" && jobMatch[2]?.startsWith("audio/")) {
    return serveJobAudio(response, jobMatch[1], jobMatch[3]);
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/lyrics") {
    return handleLyrics(request, response);
  }
  if (request.method === "POST" && requestUrl.pathname === "/api/master") {
    return handleMaster(request, response, requestUrl);
  }
  if (request.method === "GET" && requestUrl.pathname === "/api/audio") {
    return handleAudio(request, response, requestUrl);
  }
  if (request.method === "GET" && (requestUrl.pathname === "/" || STATIC_FILES.has(requestUrl.pathname))) {
    const requested = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
    return fs.readFile(path.join(ROOT, requested), (error, contents) => {
      if (error) {
        response.writeHead(500);
        response.end("Could not read the app.");
        return;
      }
      response.writeHead(200, {
        "Content-Type": MIME_TYPES[path.extname(requested)] || "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(contents);
    });
  }
  return sendJson(response, 404, { error: "Not found." });
}

const server = http.createServer((request, response) => {
  route(request, response).catch((error) => {
    if (!response.headersSent) sendJson(response, 500, { error: error.message });
    else response.destroy(error);
  });
});

server.on("listening", () => {
  void ensureJobsLoaded().then(() => {
    if (jobs.some((job) => job.status === "queued")) scheduleQueue();
  });
  void checkFfmpeg();
});

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`MusicNow is ready at http://localhost:${PORT}`);
  });
}

module.exports = {
  server,
  isAllowedAudioUrl,
  normalizeJobInput,
  publicProviderConfig,
};
