const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 4173);
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function readJson(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > MAX_REQUEST_BYTES) {
        reject(new Error("Request is too large."));
        request.destroy();
      }
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Request body must be valid JSON."));
      }
    });
    request.on("error", reject);
  });
}

function allowedAudioHosts() {
  const configured = (process.env.MUSIC_AUDIO_HOSTS || "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const apiUrl = process.env.MUSIC_API_URL;
  if (apiUrl) {
    try {
      configured.push(new URL(apiUrl).hostname.toLowerCase());
    } catch {
      // The generation route reports invalid API configuration explicitly.
    }
  }
  return new Set(configured);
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
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host.startsWith("127.") ||
    host.startsWith("10.") ||
    host.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return false;
  }
  return allowedAudioHosts().has(host);
}

async function handleGenerate(request, response) {
  const endpoint = process.env.MUSIC_API_URL;
  const apiKey = process.env.MUSIC_API_KEY;
  if (!endpoint || !apiKey) {
    return sendJson(response, 503, {
      error: "Song generation is not configured. Set MUSIC_API_URL and MUSIC_API_KEY.",
    });
  }

  let input;
  try {
    input = await readJson(request);
  } catch (error) {
    return sendJson(response, 400, { error: error.message });
  }

  const payload = {
    prompt: String(input.prompt || "").slice(0, 4000),
    lyrics: String(input.lyrics || "").slice(0, 8000),
    title: String(input.title || "").slice(0, 120),
    style: String(input.style || "").slice(0, 500),
    instrumental: Boolean(input.instrumental),
    model: String(input.model || "").slice(0, 100),
    versions: Math.max(1, Math.min(4, Number(input.versions) || 1)),
  };
  if (!payload.prompt.trim()) {
    return sendJson(response, 400, { error: "Describe the song you want to create." });
  }

  let target;
  try {
    target = new URL(endpoint);
    if (target.protocol !== "https:" && target.hostname !== "localhost") {
      throw new Error("The generation API URL must use HTTPS.");
    }
  } catch (error) {
    return sendJson(response, 500, { error: `Invalid MUSIC_API_URL: ${error.message}` });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const upstream = await fetch(target, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await upstream.text();
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) {
      return sendJson(response, 502, { error: "Generation provider returned an oversized response." });
    }
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      return sendJson(response, 502, {
        error: "Generation provider returned a non-JSON response. Configure an adapter for its API format.",
      });
    }
    if (!upstream.ok) {
      const message = result.error?.message || result.error || result.message || upstream.statusText;
      return sendJson(response, 502, {
        error: `Generation provider error (${upstream.status}): ${String(message).slice(0, 500)}`,
      });
    }
    return sendJson(response, 200, result);
  } catch (error) {
    const message = error.name === "AbortError"
      ? "Generation request timed out."
      : `Could not reach the generation provider: ${error.message}`;
    return sendJson(response, 502, { error: message });
  } finally {
    clearTimeout(timeout);
  }
}

async function handleAudio(request, response, requestUrl) {
  const source = requestUrl.searchParams.get("url");
  if (!source || !isAllowedAudioUrl(source)) {
    return sendJson(response, 400, {
      error: "Audio URL must use HTTPS and its host must be listed in MUSIC_AUDIO_HOSTS.",
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60_000);
  try {
    let sourceUrl = source;
    let upstream;
    for (let redirects = 0; redirects < 4; redirects += 1) {
      upstream = await fetch(sourceUrl, {
        redirect: "manual",
        signal: controller.signal,
      });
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
      total += chunk.byteLength;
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

function serveStatic(response, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(ROOT, `.${decodeURIComponent(requested)}`);
  if (!filePath.startsWith(`${ROOT}${path.sep}`)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  fs.readFile(filePath, (error, contents) => {
    if (error) {
      response.writeHead(error.code === "ENOENT" ? 404 : 500);
      response.end(error.code === "ENOENT" ? "Not found" : "Server error");
      return;
    }
    response.writeHead(200, {
      "Content-Type": MIME_TYPES[path.extname(filePath)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(contents);
  });
}

const server = http.createServer(async (request, response) => {
  const requestUrl = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (request.method === "POST" && requestUrl.pathname === "/api/generate") {
    await handleGenerate(request, response);
    return;
  }
  if (request.method === "GET" && requestUrl.pathname === "/api/audio") {
    await handleAudio(request, response, requestUrl);
    return;
  }
  if (request.method === "GET" && !requestUrl.pathname.startsWith("/api/")) {
    serveStatic(response, requestUrl.pathname);
    return;
  }
  sendJson(response, 404, { error: "Not found." });
});

if (require.main === module) {
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`MusicNow is ready at http://localhost:${PORT}`);
  });
}

module.exports = { server, isAllowedAudioUrl };
