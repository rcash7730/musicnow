const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { server, isAllowedAudioUrl } = require("./server");

const ENV_KEYS = [
  "ACE_STEP_API_URL",
  "ACE_STEP_API_KEY",
  "ACE_STEP_MODEL",
  "ACE_STEP_AUDIO_HOSTS",
  "LLM_API_URL",
  "LLM_API_KEY",
  "LLM_MODEL",
  "FAL_API_URL",
  "FAL_API_KEY",
  "FAL_AUDIO_HOSTS",
  "ENABLE_PAID_FAL",
  "MUSICNOW_DATA_DIR",
];
const savedEnvironment = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
let baseUrl;
let workerUrl;
let dataDirectory;
let worker;
let receivedPayload;
let receivedAuthorization;
let aceRetryRequests = [];
let aceRetryActive = 0;
let aceRetryMaxActive = 0;
let falPendingStatusChecks = 0;
let falCancelRequests = 0;

before(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "musicnow-test-"));
  process.env.MUSICNOW_DATA_DIR = dataDirectory;
  process.env.ACE_STEP_API_KEY = "test-only-engine-key";
  process.env.ACE_STEP_AUDIO_HOSTS = "audio.example";

  worker = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    receivedAuthorization = request.headers.authorization;
    if (request.url === "/ace-retry") {
      aceRetryActive += 1;
      aceRetryMaxActive = Math.max(aceRetryMaxActive, aceRetryActive);
      const prompt = JSON.parse(body).prompt;
      aceRetryRequests.push(prompt);
      if (prompt === "retry first" && aceRetryRequests.filter((item) => item === prompt).length === 1) {
        response.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1" });
        response.end(JSON.stringify({ error: "worker busy" }));
      } else {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({
          tracks: [{ title: "Retry test", mimeType: "audio/wav", audioBase64: Buffer.from("retry-audio").toString("base64") }],
        }));
      }
      aceRetryActive -= 1;
      return;
    }
    if (request.url === "/fal-pending") {
      const base = `http://${request.headers.host}`;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        request_id: "fal-pending-test",
        status_url: `${base}/fal-pending-status`,
        response_url: `${base}/fal-result`,
      }));
      return;
    }
    if (request.url === "/fal-pending-status") {
      falPendingStatusChecks += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        status: falPendingStatusChecks === 1 ? "IN_QUEUE" : "COMPLETED",
      }));
      return;
    }
    if (request.url === "/fal-cancel") {
      falCancelRequests += 1;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{}");
      return;
    }
    if (request.url === "/fal-status") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ status: "COMPLETED" }));
      return;
    }
    if (request.url === "/fal-result") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        tracks: [{
          title: "Fal test song",
          mimeType: "audio/mpeg",
          audioBase64: Buffer.from("fal-test-audio").toString("base64"),
        }],
        title: "Fal test song",
      }));
      return;
    }
    if (request.url === "/fal-queued") {
      const base = `http://${request.headers.host}`;
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({
        request_id: "fal-request-test",
        status_url: `${base}/fal-status`,
        response_url: `${base}/fal-result`,
      }));
      return;
    }
    if (request.url === "/chat") {
      receivedPayload = JSON.parse(body);
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: "[Verse]\nA bright new day\n\n[Chorus]\nWe find our way" } }] }));
      return;
    }
    receivedPayload = JSON.parse(body);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      tracks: [{
        title: "Test edit",
        mimeType: "audio/wav",
        audioBase64: Buffer.from("musicnow-test-audio").toString("base64"),
      }],
    }));
  });
  await new Promise((resolve) => worker.listen(0, "127.0.0.1", resolve));
  workerUrl = `http://127.0.0.1:${worker.address().port}/generate`;
  process.env.ACE_STEP_API_URL = workerUrl;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => worker.close(resolve));
  await fs.rm(dataDirectory, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnvironment[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnvironment[key];
  }
});

test("serves the studio and does not expose backend source files", async () => {
  const response = await fetch(baseUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(await response.text(), /ACE-Step 1\.5/);
  assert.equal((await fetch(`${baseUrl}/server.js`)).status, 404);
});

test("reports provider readiness and keeps paid Fal locked by default", async () => {
  const response = await fetch(`${baseUrl}/api/config`);
  const config = await response.json();
  assert.equal(config.music.primary, "ace-step");
  assert.equal(config.music.aceStep.ready, true);
  assert.equal(config.music.fal.enabled, false);
  assert.equal(config.queue.concurrency, 1);
  assert.equal(config.queue.paidFallbackAutomatic, false);
  assert.equal(config.songwriting.ready, false);
});

test("queues ACE-Step audio edits and persists returned audio", async () => {
  const source = Buffer.from("source-audio").toString("base64");
  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      provider: "ace-step",
      task: "vocal-removal",
      prompt: "Keep the accompaniment clean",
      sourceAudioBase64: source,
      sourceAudioType: "audio/wav",
    }),
  });
  assert.equal(response.status, 202);
  const queued = await response.json();
  assert.equal(queued.status, "queued");

  let completed;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await fetch(`${baseUrl}/api/jobs/${queued.id}`).then((result) => result.json());
    if (status.status === "completed" || status.status === "failed") {
      completed = status;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(completed?.status, "completed", completed?.message);
  assert.equal(receivedPayload.task, "vocal-removal");
  assert.equal(receivedPayload.sourceAudioBase64, source);
  const trackResponse = await fetch(`${baseUrl}${completed.result.tracks[0].audioUrl}`);
  assert.equal(trackResponse.headers.get("content-type"), "audio/wav");
  assert.equal(Buffer.from(await trackResponse.arrayBuffer()).toString(), "musicnow-test-audio");
  const acknowledgement = await fetch(`${baseUrl}/api/jobs/${queued.id}/ack`, { method: "POST" });
  assert.equal(acknowledgement.status, 200);
  const afterAcknowledgement = await fetch(`${baseUrl}/api/jobs/${queued.id}`).then((result) => result.json());
  assert.equal(afterAcknowledgement.outputsReleased, true);
  assert.equal((await fetch(`${baseUrl}${completed.result.tracks[0].audioUrl}`)).status, 404);
  const persisted = JSON.parse(await fs.readFile(path.join(dataDirectory, "jobs.json"), "utf8"));
  assert.equal(persisted.find((job) => job.id === queued.id).outputsReleased, true);
});

test("does not allow paid Fal or unconfigured songwriting to run implicitly", async () => {
  const falResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "fal", prompt: "Paid backup test" }),
  });
  assert.equal(falResponse.status, 503);
  assert.match((await falResponse.json()).error, /locked/);

  const lyricsResponse = await fetch(`${baseUrl}/api/lyrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "A hopeful piano song" }),
  });
  assert.equal(lyricsResponse.status, 503);
  assert.match((await lyricsResponse.json()).error, /LLM_API_URL and LLM_MODEL/);
});

test("uses a separate open-model endpoint for lyrics", async () => {
  process.env.LLM_API_URL = workerUrl.replace("/generate", "/chat");
  process.env.LLM_MODEL = "open-lyrics-test";
  const response = await fetch(`${baseUrl}/api/lyrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "A hopeful morning", style: "indie folk" }),
  });
  assert.equal(response.status, 200);
  assert.match((await response.json()).lyrics, /\[Chorus\]/);
  assert.equal(receivedPayload.model, "open-lyrics-test");
  assert.equal(receivedPayload.messages[0].role, "system");
  assert.equal(receivedAuthorization, undefined);
  delete process.env.LLM_API_URL;
  delete process.env.LLM_MODEL;
});

test("uses explicit opt-in and Fal's API-key authentication for paid backup jobs", async () => {
  process.env.FAL_API_URL = workerUrl.replace("/generate", "/fal-queued");
  process.env.FAL_API_KEY = "test-only-fal-key";
  process.env.ENABLE_PAID_FAL = "true";
  const config = await fetch(`${baseUrl}/api/config`).then((response) => response.json());
  assert.equal(config.music.fal.enabled, true);

  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "fal", prompt: "A paid backup test" }),
  });
  assert.equal(response.status, 202);
  const job = await response.json();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await fetch(`${baseUrl}/api/jobs/${job.id}`).then((result) => result.json());
    if (status.status === "completed" || status.status === "failed") {
      assert.equal(status.status, "completed", status.message);
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(receivedAuthorization, "Key test-only-fal-key");
  assert.equal(job.provider, "fal");
  delete process.env.FAL_API_URL;
  delete process.env.FAL_API_KEY;
  delete process.env.ENABLE_PAID_FAL;
});

test("retries transient ACE-Step failures without running more than one worker job", async () => {
  process.env.ACE_STEP_API_URL = workerUrl.replace("/generate", "/ace-retry");
  aceRetryRequests = [];
  aceRetryActive = 0;
  aceRetryMaxActive = 0;

  const enqueue = async (prompt) => fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "ace-step", prompt }),
  }).then((response) => response.json());
  const first = await enqueue("retry first");
  for (let attempt = 0; attempt < 100 && !aceRetryRequests.length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const second = await enqueue("queued second");

  const waitForTerminal = async (id) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const status = await fetch(`${baseUrl}/api/jobs/${id}`).then((response) => response.json());
      if (status.status === "completed" || status.status === "failed") return status;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
  };
  const [firstResult, secondResult] = await Promise.all([
    waitForTerminal(first.id),
    waitForTerminal(second.id),
  ]);
  assert.equal(firstResult?.status, "completed", firstResult?.message);
  assert.equal(firstResult.attempts, 2);
  assert.equal(secondResult?.status, "completed", secondResult?.message);
  assert.equal(aceRetryRequests.filter((prompt) => prompt === "retry first").length, 2);
  assert.equal(aceRetryRequests.filter((prompt) => prompt === "queued second").length, 1);
  assert.equal(aceRetryMaxActive, 1);
  process.env.ACE_STEP_API_URL = workerUrl;
});

test("polls Fal async jobs and refuses cancellation without a trusted remote cancel URL", async () => {
  process.env.FAL_API_URL = workerUrl.replace("/generate", "/fal-pending");
  process.env.FAL_API_KEY = "test-only-fal-key";
  process.env.ENABLE_PAID_FAL = "true";
  falPendingStatusChecks = 0;
  falCancelRequests = 0;

  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider: "fal", prompt: "Async paid job test" }),
  });
  assert.equal(response.status, 202);
  const job = await response.json();
  for (let attempt = 0; attempt < 100 && falPendingStatusChecks === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  const cancel = await fetch(`${baseUrl}/api/jobs/${job.id}/cancel`, { method: "POST" });
  assert.equal(cancel.status, 409);
  assert.match((await cancel.json()).error, /did not provide a remote cancel URL/i);
  const stillRunning = await fetch(`${baseUrl}/api/jobs/${job.id}`).then((result) => result.json());
  assert.equal(stillRunning.status, "running");

  let completed;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await fetch(`${baseUrl}/api/jobs/${job.id}`).then((result) => result.json());
    if (status.status === "completed" || status.status === "failed") {
      completed = status;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(completed?.status, "completed", completed?.message);
  assert.ok(falPendingStatusChecks >= 2);
  assert.equal(falCancelRequests, 0);
  delete process.env.FAL_API_URL;
  delete process.env.FAL_API_KEY;
  delete process.env.ENABLE_PAID_FAL;
});

test("only allows explicitly configured HTTPS audio hosts", () => {
  assert.equal(isAllowedAudioUrl("https://audio.example/song.mp3"), true);
  assert.equal(isAllowedAudioUrl("https://other.example/song.mp3"), false);
  assert.equal(isAllowedAudioUrl("http://audio.example/song.mp3"), false);
  assert.equal(isAllowedAudioUrl("https://127.0.0.1/song.mp3"), false);
});
