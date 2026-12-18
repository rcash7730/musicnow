const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const { server, isAllowedAudioUrl } = require("./server");

const originalApiUrl = process.env.MUSIC_API_URL;
const originalApiKey = process.env.MUSIC_API_KEY;
const originalAudioHosts = process.env.MUSIC_AUDIO_HOSTS;
let baseUrl;

before(async () => {
  delete process.env.MUSIC_API_URL;
  delete process.env.MUSIC_API_KEY;
  delete process.env.MUSIC_AUDIO_HOSTS;
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (originalApiUrl === undefined) delete process.env.MUSIC_API_URL;
  else process.env.MUSIC_API_URL = originalApiUrl;
  if (originalApiKey === undefined) delete process.env.MUSIC_API_KEY;
  else process.env.MUSIC_API_KEY = originalApiKey;
  if (originalAudioHosts === undefined) delete process.env.MUSIC_AUDIO_HOSTS;
  else process.env.MUSIC_AUDIO_HOSTS = originalAudioHosts;
});

test("serves the studio webpage", async () => {
  const response = await fetch(baseUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(await response.text(), /Make something/);
});

test("reports missing generation configuration without pretending to generate", async () => {
  const response = await fetch(`${baseUrl}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "A hopeful piano song" }),
  });
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /MUSIC_API_URL and MUSIC_API_KEY/);
});

test("rejects audio hosts that have not been explicitly allowed", () => {
  process.env.MUSIC_AUDIO_HOSTS = "audio.example";
  assert.equal(isAllowedAudioUrl("https://audio.example/song.mp3"), true);
  assert.equal(isAllowedAudioUrl("https://other.example/song.mp3"), false);
  assert.equal(isAllowedAudioUrl("http://audio.example/song.mp3"), false);
  assert.equal(isAllowedAudioUrl("https://127.0.0.1/song.mp3"), false);
});
