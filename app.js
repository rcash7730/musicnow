(() => {
  "use strict";

  const DB_NAME = "musicnow-local-library";
  const DB_VERSION = 1;
  const STORE = "songs";
  const COLLECTIONS_KEY = "musicnow-collections";
  const PALETTE = ["#667a43", "#705943", "#526d71", "#70515f", "#696044", "#53648a"];
  const audio = document.getElementById("audio-player");
  const state = {
    songs: [],
    currentId: null,
    currentUrl: null,
    collections: readCollections(),
    view: "create",
    sort: "newest",
    toastTimer: null,
  };

  function readCollections() {
    try {
      const data = JSON.parse(localStorage.getItem(COLLECTIONS_KEY) || "[]");
      return Array.isArray(data) ? data.filter((item) => typeof item.name === "string") : [];
    } catch {
      return [];
    }
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("This browser does not support local song storage."));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE)) {
          const store = database.createObjectStore(STORE, { keyPath: "id" });
          store.createIndex("createdAt", "createdAt");
          store.createIndex("favorite", "favorite");
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open local song storage."));
    });
  }

  async function storeSong(song) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, "readwrite");
      transaction.objectStore(STORE).put(song);
      transaction.oncomplete = () => { database.close(); resolve(song); };
      transaction.onerror = () => { database.close(); reject(transaction.error || new Error("Could not save this song.")); };
      transaction.onabort = () => { database.close(); reject(transaction.error || new Error("Song storage is full or unavailable.")); };
    });
  }

  async function removeSong(id) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, "readwrite");
      transaction.objectStore(STORE).delete(id);
      transaction.oncomplete = () => { database.close(); resolve(); };
      transaction.onerror = () => { database.close(); reject(transaction.error || new Error("Could not remove this song.")); };
    });
  }

  async function getSongs() {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = database.transaction(STORE, "readonly").objectStore(STORE).getAll();
      request.onsuccess = () => { database.close(); resolve(request.result); };
      request.onerror = () => { database.close(); reject(request.error || new Error("Could not load your library.")); };
    });
  }

  function makeId() {
    return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds)) return "0:00";
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[character]);
  }

  function randomColor(id) {
    let hash = 0;
    for (const character of String(id)) hash = (hash * 31 + character.charCodeAt(0)) | 0;
    return PALETTE[Math.abs(hash) % PALETTE.length];
  }

  function showToast(message, isError = false) {
    const toast = document.getElementById("toast");
    toast.textContent = message;
    toast.classList.toggle("error", isError);
    toast.classList.add("visible");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove("visible"), 3300);
  }

  function setStatus(message = "", isError = false) {
    const status = document.getElementById("generation-status");
    status.textContent = message;
    status.classList.toggle("error", isError);
  }

  function byNewest(songs) {
    return [...songs].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  async function refreshSongs() {
    try {
      state.songs = await getSongs();
      renderLibrary();
      renderRecent();
      document.getElementById("library-count").textContent = String(state.songs.length);
      renderCollections();
    } catch (error) {
      showToast(error.message, true);
    }
  }

  function renderRecent() {
    const container = document.getElementById("recent-list");
    const recent = byNewest(state.songs).slice(0, 3);
    if (!recent.length) {
      container.innerHTML = '<div class="recent-empty">Your creations will show up here.<br>Try making something new.</div>';
      return;
    }
    container.innerHTML = recent.map((song) => `
      <button class="recent-item" data-play="${escapeHtml(song.id)}">
        <span class="mini-art" style="background:linear-gradient(140deg,${randomColor(song.id)},#252b21 72%)">♫</span>
        <span class="recent-copy"><strong>${escapeHtml(song.title)}</strong><small>${escapeHtml(song.style || (song.source === "import" ? "Imported audio" : "Your creation"))}</small></span>
        <span class="icon-button" aria-hidden="true">▶</span>
      </button>`).join("");
  }

  function filteredSongs() {
    const query = document.getElementById("library-search").value.trim().toLowerCase();
    let result = state.songs;
    if (state.view === "favorites") result = result.filter((song) => song.favorite);
    const collection = state.collections.find((item) => item.id === state.view);
    if (collection) result = result.filter((song) => (song.collections || []).includes(collection.id));
    if (query) result = result.filter((song) => `${song.title} ${song.prompt || ""} ${song.style || ""}`.toLowerCase().includes(query));
    return state.sort === "oldest" ? [...result].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)) : byNewest(result);
  }

  function renderLibrary() {
    const favorites = state.view === "favorites";
    const selectedCollection = state.collections.find((item) => item.id === state.view);
    document.getElementById("library-title").textContent = favorites ? "Favorites" : selectedCollection?.name || "My library";
    document.getElementById("library-subtitle").textContent = favorites ? "Songs you want to come back to." : selectedCollection ? "Songs in this collection." : "A little world of your own making.";
    const tracks = filteredSongs();
    const container = document.getElementById("track-list");
    container.innerHTML = tracks.map((song) => `
      <article class="track-row ${state.currentId === song.id ? "is-playing" : ""}" data-id="${escapeHtml(song.id)}">
        <button class="track-art-small" data-play="${escapeHtml(song.id)}" aria-label="Play ${escapeHtml(song.title)}" style="background:linear-gradient(140deg,${randomColor(song.id)},#252b21 72%)">♫</button>
        <div class="track-main"><span class="track-name">${escapeHtml(song.title)}</span><span class="track-desc">${escapeHtml(song.prompt || (song.source === "import" ? "Imported audio" : "Created in your studio"))}</span></div>
        <span class="track-style">${escapeHtml(song.style || (song.source === "import" ? "Imported" : "—"))}</span>
        <span class="track-date">${escapeHtml(new Date(song.createdAt).toLocaleDateString(undefined, { month: "short", day: "numeric" }))}</span>
        <span class="track-duration">${escapeHtml(song.durationText || "—")}</span>
        <div class="track-actions">
          <button class="icon-button ${song.favorite ? "favorited" : ""}" data-favorite="${escapeHtml(song.id)}" aria-label="${song.favorite ? "Remove from" : "Add to"} favorites">${song.favorite ? "♥" : "♡"}</button>
        <button class="icon-button" data-organize="${escapeHtml(song.id)}" aria-label="Add ${escapeHtml(song.title)} to a collection">▦</button>
          <button class="icon-button" data-download="${escapeHtml(song.id)}" aria-label="Download ${escapeHtml(song.title)}">↓</button>
          <button class="icon-button" data-delete="${escapeHtml(song.id)}" aria-label="Delete ${escapeHtml(song.title)}">×</button>
        </div>
      </article>`).join("");
    const noSongs = tracks.length === 0;
    document.getElementById("empty-library").hidden = !noSongs;
    container.hidden = noSongs;
  }

  function renderCollections() {
    const container = document.getElementById("collection-list");
    container.innerHTML = state.collections.map((item) => `
      <button class="collection-item ${state.view === item.id ? "active" : ""}" data-view="${escapeHtml(item.id)}"><span>▦</span><span>${escapeHtml(item.name)}</span></button>`).join("");
  }

  async function playSong(song) {
    if (!song?.audioBlob) {
      showToast("This library item has no audio file to play.", true);
      return;
    }
    if (state.currentUrl) URL.revokeObjectURL(state.currentUrl);
    state.currentUrl = URL.createObjectURL(song.audioBlob);
    state.currentId = song.id;
    audio.src = state.currentUrl;
    audio.play().catch(() => showToast("Could not play this audio file.", true));
    document.getElementById("player-title").textContent = song.title;
    document.getElementById("player-subtitle").textContent = song.style || (song.source === "import" ? "Imported audio" : "Your creation");
    document.getElementById("player-art").style.background = `linear-gradient(140deg,${randomColor(song.id)},#252b21 72%)`;
    updatePlayerFavorite(song);
    renderLibrary();
  }

  function updatePlayerFavorite(song) {
    const button = document.getElementById("player-like");
    button.classList.toggle("active", Boolean(song?.favorite));
    button.textContent = song?.favorite ? "♥" : "♡";
    button.setAttribute("aria-label", song?.favorite ? "Remove from favorites" : "Add to favorites");
  }

  async function toggleFavorite(id) {
    const song = state.songs.find((item) => item.id === id);
    if (!song) return;
    song.favorite = !song.favorite;
    try {
      await storeSong(song);
      renderLibrary();
      renderRecent();
      if (state.currentId === id) updatePlayerFavorite(song);
    } catch (error) {
      song.favorite = !song.favorite;
      showToast(error.message, true);
    }
  }

  function downloadSong(song) {
    if (!song?.audioBlob) {
      showToast("This item does not have downloadable audio.", true);
      return;
    }
    const url = URL.createObjectURL(song.audioBlob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${song.title.replace(/[^\w -]/g, "").trim() || "musicnow-track"}.${song.fileExtension || "mp3"}`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function deleteSong(id) {
    const song = state.songs.find((item) => item.id === id);
    if (!song || !window.confirm(`Delete "${song.title}" from this device?`)) return;
    try {
      await removeSong(id);
      if (state.currentId === id) {
        audio.pause();
        audio.removeAttribute("src");
        state.currentId = null;
        if (state.currentUrl) URL.revokeObjectURL(state.currentUrl);
        state.currentUrl = null;
        document.getElementById("player-title").textContent = "Nothing playing yet";
        document.getElementById("player-subtitle").textContent = "Pick a song from your library";
      }
      await refreshSongs();
      showToast("Song removed from this device.");
    } catch (error) {
      showToast(error.message, true);
    }
  }

  function openOrganizeDialog(id) {
    const song = state.songs.find((item) => item.id === id);
    if (!song) return;
    if (!state.collections.length) {
      showToast("Create a collection first, then add songs to it.");
      return;
    }
    const choices = document.getElementById("organize-choices");
    choices.innerHTML = state.collections.map((collection) => `
      <label class="organize-choice"><input type="checkbox" value="${escapeHtml(collection.id)}" ${(song.collections || []).includes(collection.id) ? "checked" : ""}><span>${escapeHtml(collection.name)}</span></label>`).join("");
    document.getElementById("organize-form").dataset.songId = id;
    document.getElementById("organize-dialog").showModal();
  }

  async function importFiles(files) {
    const accepted = [...files].filter((file) => file.type.startsWith("audio/") || /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(file.name));
    if (!accepted.length) {
      showToast("Choose an audio file to import.", true);
      return;
    }
    for (const file of accepted) {
      try {
        const song = {
          id: makeId(),
          title: file.name.replace(/\.[^.]+$/, "") || "Imported track",
          style: "Imported audio",
          prompt: "",
          createdAt: new Date().toISOString(),
          source: "import",
          favorite: false,
          durationText: "",
          fileExtension: (file.name.split(".").pop() || "mp3").toLowerCase(),
          audioBlob: file,
        };
        await storeSong(song);
      } catch (error) {
        showToast(`Could not import ${file.name}: ${error.message}`, true);
        return;
      }
    }
    await refreshSongs();
    showToast(`${accepted.length} ${accepted.length === 1 ? "track" : "tracks"} saved on this device.`);
  }

  function audioFromResult(result) {
    const item = result.track || result.data || result;
    const audioUrl = item.audioUrl || item.audio_url || item.url || item.downloadUrl || item.download_url;
    const base64 = item.audioBase64 || item.audio_base64 || item.audio;
    if (typeof audioUrl === "string") return { audioUrl, mimeType: item.mimeType || item.mime_type || "audio/mpeg" };
    if (typeof base64 === "string") {
      const clean = base64.replace(/^data:audio\/[^;]+;base64,/, "");
      const binary = atob(clean);
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      return { blob: new Blob([bytes], { type: item.mimeType || item.mime_type || "audio/mpeg" }) };
    }
    return null;
  }

  async function fetchAudio(audioInfo) {
    if (audioInfo.blob) return audioInfo.blob;
    const response = await fetch(`/api/audio?url=${encodeURIComponent(audioInfo.audioUrl)}`);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Could not download generated audio.");
    }
    return response.blob();
  }

  async function generate() {
    const prompt = document.getElementById("song-prompt").value.trim();
    if (!prompt) {
      setStatus("Add a description before creating a song.", true);
      document.getElementById("song-prompt").focus();
      return;
    }
    const button = document.getElementById("generate-button");
    button.disabled = true;
    button.querySelector("span:nth-child(2)").textContent = "Creating...";
    setStatus("Sending your song idea to the configured provider…");
    try {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
          title: document.getElementById("song-title").value.trim(),
          style: document.getElementById("song-style").value.trim(),
          lyrics: document.getElementById("song-lyrics").value.trim(),
          instrumental: document.getElementById("instrumental").checked,
          versions: Number(document.getElementById("versions").value),
          model: document.getElementById("model").value,
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Song generation failed.");
      const entries = Array.isArray(result.tracks) ? result.tracks : [result];
      let saved = 0;
      for (const entry of entries) {
        const audioInfo = audioFromResult(entry);
        if (!audioInfo) continue;
        const audioBlob = await fetchAudio(audioInfo);
        const title = entry.title || document.getElementById("song-title").value.trim() || `Untitled ${saved + 1}`;
        await storeSong({
          id: makeId(),
          title,
          style: entry.style || document.getElementById("song-style").value.trim(),
          prompt,
          createdAt: new Date().toISOString(),
          source: "generated",
          favorite: false,
          durationText: "",
          fileExtension: audioBlob.type.includes("wav") ? "wav" : audioBlob.type.includes("ogg") ? "ogg" : "mp3",
          audioBlob,
        });
        saved += 1;
      }
      if (!saved) {
        const taskId = result.id || result.taskId || result.task_id;
        throw new Error(taskId
          ? `The provider accepted the request (task ${taskId}) but returned no audio. This app needs an adapter for its asynchronous task API.`
          : "The provider response did not contain audio. Expected tracks[] or audioUrl/audio_url/audioBase64.");
      }
      await refreshSongs();
      setStatus(`${saved} ${saved === 1 ? "song is" : "songs are"} saved in your local library.`);
      showToast(`${saved} ${saved === 1 ? "song" : "songs"} saved on this device.`);
      const newest = byNewest(state.songs)[0];
      if (newest) await playSong(newest);
    } catch (error) {
      setStatus(error.message, true);
    } finally {
      button.disabled = false;
      button.querySelector("span:nth-child(2)").textContent = "Create song";
    }
  }

  function navigate(view) {
    state.view = view;
    const library = view !== "create";
    document.getElementById("create-view").classList.toggle("active", !library);
    document.getElementById("library-view").classList.toggle("active", library);
    document.getElementById("page-title").textContent = view === "favorites" ? "Favorites" : state.collections.find((item) => item.id === view)?.name || (library ? "My library" : "Create");
    document.querySelectorAll(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
    document.querySelectorAll(".collection-item").forEach((item) => item.classList.toggle("active", item.dataset.view === view));
    document.getElementById("sidebar").classList.remove("open");
    if (library) renderLibrary();
  }

  function addStyle(style) {
    const input = document.getElementById("song-style");
    const styles = input.value.split(",").map((item) => item.trim()).filter(Boolean);
    if (!styles.some((item) => item.toLowerCase() === style.toLowerCase())) styles.push(style);
    input.value = styles.join(", ");
    document.querySelectorAll(".style-chip").forEach((chip) => {
      chip.classList.toggle("selected", styles.some((item) => item.toLowerCase() === chip.dataset.style.toLowerCase()));
    });
  }

  function saveCollections() {
    localStorage.setItem(COLLECTIONS_KEY, JSON.stringify(state.collections));
    renderCollections();
  }

  function setupEvents() {
    document.addEventListener("click", async (event) => {
      const viewButton = event.target.closest("[data-view]");
      if (viewButton) {
        navigate(viewButton.dataset.view);
        return;
      }
      const playButton = event.target.closest("[data-play]");
      if (playButton) {
        const song = state.songs.find((item) => item.id === playButton.dataset.play);
        if (song) await playSong(song);
        return;
      }
      const favoriteButton = event.target.closest("[data-favorite]");
      if (favoriteButton) { await toggleFavorite(favoriteButton.dataset.favorite); return; }
      const organizeButton = event.target.closest("[data-organize]");
      if (organizeButton) { openOrganizeDialog(organizeButton.dataset.organize); return; }
      const deleteButton = event.target.closest("[data-delete]");
      if (deleteButton) { await deleteSong(deleteButton.dataset.delete); return; }
      const downloadButton = event.target.closest("[data-download]");
      if (downloadButton) {
        downloadSong(state.songs.find((item) => item.id === downloadButton.dataset.download));
        return;
      }
      const styleChip = event.target.closest(".style-chip");
      if (styleChip) { addStyle(styleChip.dataset.style); return; }
      const sortButton = event.target.closest("[data-sort]");
      if (sortButton) {
        state.sort = state.sort === "newest" ? "oldest" : "newest";
        sortButton.dataset.sort = state.sort;
        sortButton.innerHTML = `${state.sort === "newest" ? "Recently added" : "Oldest first"} <span>⌄</span>`;
        renderLibrary();
      }
    });

    document.getElementById("new-song").addEventListener("click", () => {
      navigate("create");
      document.getElementById("song-prompt").focus();
    });
    document.getElementById("generate-button").addEventListener("click", generate);
    document.getElementById("prompt-count").textContent = "0 / 4000";
    document.getElementById("song-prompt").addEventListener("input", (event) => {
      document.getElementById("prompt-count").textContent = `${event.target.value.length} / 4000`;
    });
    document.getElementById("song-lyrics").addEventListener("input", (event) => {
      document.getElementById("lyrics-count").textContent = `${event.target.value.length} / 8000`;
    });
    document.getElementById("lyrics-toggle").addEventListener("click", (event) => {
      const button = event.currentTarget;
      const panel = document.getElementById("lyrics-panel");
      panel.hidden = !panel.hidden;
      button.setAttribute("aria-expanded", String(!panel.hidden));
      button.querySelector(".chevron").textContent = panel.hidden ? "⌄" : "⌃";
    });
    document.getElementById("surprise-button").addEventListener("click", () => {
      const ideas = [
        "A playful funk track for a rooftop party at sunset, with a lively bassline, bright brass, and an infectious groove.",
        "An intimate piano ballad about finding your way home, soft strings building into a hopeful chorus.",
        "A weightless electronic journey through a midnight city, pulsing synths, crisp drums, and a hint of nostalgia.",
        "A sunny acoustic folk song about a long summer road trip, warm harmonies, hand claps, and open-window energy.",
      ];
      document.getElementById("song-prompt").value = ideas[Math.floor(Math.random() * ideas.length)];
      document.getElementById("song-prompt").dispatchEvent(new Event("input"));
    });
    document.getElementById("prompt-tip").addEventListener("click", () => document.getElementById("surprise-button").click());
    document.getElementById("reset-options").addEventListener("click", () => {
      document.getElementById("song-title").value = "";
      document.getElementById("song-style").value = "";
      document.getElementById("song-lyrics").value = "";
      document.getElementById("instrumental").checked = false;
      document.getElementById("versions").value = "1";
      document.getElementById("model").value = "";
      document.querySelectorAll(".style-chip").forEach((chip) => chip.classList.remove("selected"));
      document.getElementById("lyrics-count").textContent = "0 / 8000";
    });
    document.getElementById("import-button").addEventListener("click", () => document.getElementById("audio-upload").click());
    document.getElementById("library-import").addEventListener("click", () => document.getElementById("audio-upload").click());
    document.getElementById("audio-upload").addEventListener("change", async (event) => {
      await importFiles(event.target.files);
      event.target.value = "";
    });
    document.getElementById("library-search").addEventListener("input", renderLibrary);
    document.getElementById("add-collection").addEventListener("click", () => {
      document.getElementById("collection-name").value = "";
      document.getElementById("collection-dialog").showModal();
      document.getElementById("collection-name").focus();
    });
    document.getElementById("collection-form").addEventListener("submit", async (event) => {
      if (event.submitter?.id !== "save-collection") return;
      event.preventDefault();
      const name = document.getElementById("collection-name").value.trim();
      if (!name) return;
      const collection = { id: makeId(), name };
      state.collections.push(collection);
      try {
        saveCollections();
        document.getElementById("collection-dialog").close();
        navigate(collection.id);
      } catch {
        state.collections.pop();
        showToast("Could not save this collection in browser storage.", true);
      }
    });
    document.getElementById("organize-form").addEventListener("submit", async (event) => {
      if (event.submitter?.id !== "save-organize") return;
      event.preventDefault();
      const song = state.songs.find((item) => item.id === event.currentTarget.dataset.songId);
      if (!song) return;
      song.collections = [...document.querySelectorAll("#organize-choices input:checked")].map((input) => input.value);
      try {
        await storeSong(song);
        document.getElementById("organize-dialog").close();
        await refreshSongs();
        showToast("Collections updated.");
      } catch (error) {
        showToast(error.message, true);
      }
    });
    document.getElementById("about-button").addEventListener("click", () => document.getElementById("about-dialog").showModal());
    document.getElementById("menu-button").addEventListener("click", () => document.getElementById("sidebar").classList.toggle("open"));
    document.getElementById("play-button").addEventListener("click", () => {
      if (!audio.src) {
        showToast("Choose a song from your library first.");
        return;
      }
      if (audio.paused) audio.play().catch(() => showToast("Could not play this audio.", true));
      else audio.pause();
    });
    document.getElementById("previous-button").addEventListener("click", () => moveTrack(-1));
    document.getElementById("next-button").addEventListener("click", () => moveTrack(1));
    document.getElementById("player-like").addEventListener("click", async () => {
      if (state.currentId) await toggleFavorite(state.currentId);
    });
    document.getElementById("download-button").addEventListener("click", () => downloadSong(state.songs.find((item) => item.id === state.currentId)));
    document.getElementById("seek-bar").addEventListener("input", (event) => {
      if (Number.isFinite(audio.duration)) audio.currentTime = (Number(event.target.value) / 100) * audio.duration;
    });
    document.getElementById("volume-bar").addEventListener("input", (event) => {
      audio.volume = Number(event.target.value);
      audio.muted = audio.volume === 0;
      document.getElementById("volume-button").textContent = audio.muted ? "◌" : "◖";
    });
    document.getElementById("volume-button").addEventListener("click", () => {
      audio.muted = !audio.muted;
      document.getElementById("volume-button").textContent = audio.muted ? "◌" : "◖";
    });
    audio.addEventListener("timeupdate", () => {
      document.getElementById("current-time").textContent = formatTime(audio.currentTime);
      document.getElementById("seek-bar").value = Number.isFinite(audio.duration) ? String((audio.currentTime / audio.duration) * 100) : "0";
    });
    audio.addEventListener("loadedmetadata", () => {
      document.getElementById("duration-time").textContent = formatTime(audio.duration);
      const song = state.songs.find((item) => item.id === state.currentId);
      if (song) {
        song.durationText = formatTime(audio.duration);
        storeSong(song).then(renderLibrary).catch((error) => showToast(error.message, true));
      }
    });
    audio.addEventListener("play", () => { document.getElementById("play-button").textContent = "Ⅱ"; document.getElementById("play-button").setAttribute("aria-label", "Pause"); });
    audio.addEventListener("pause", () => { document.getElementById("play-button").textContent = "▶"; document.getElementById("play-button").setAttribute("aria-label", "Play"); });
    audio.addEventListener("ended", () => moveTrack(1));
    document.addEventListener("keydown", (event) => {
      if (event.key.toLowerCase() === "n" && !event.target.matches("input,textarea,select") && !event.metaKey && !event.ctrlKey) {
        navigate("create");
        document.getElementById("song-prompt").focus();
      }
      if (event.code === "Space" && !event.target.matches("input,textarea,select,button")) {
        event.preventDefault();
        document.getElementById("play-button").click();
      }
    });
  }

  function moveTrack(direction) {
    const tracks = byNewest(state.songs);
    if (!tracks.length) return;
    const index = tracks.findIndex((song) => song.id === state.currentId);
    const next = tracks[(index + direction + tracks.length) % tracks.length];
    if (next) playSong(next);
  }

  document.addEventListener("DOMContentLoaded", async () => {
    audio.volume = 0.8;
    setupEvents();
    renderCollections();
    await refreshSongs();
  });
})();
