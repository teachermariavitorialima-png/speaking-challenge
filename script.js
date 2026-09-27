/* ===========================================================
   English Speaking Practice — Application Logic
   Architecture (kept intentionally modular so future features —
   recording, AI feedback, dashboards, auth, sync — can be added
   without rewriting existing modules):

     Storage   -> localStorage read/write helpers
     Sound     -> notification tones (WebAudio, no external files)
     Timer     -> timestamp-based countdown engine (rAF rendering)
     Topics    -> loads topics.json (with offline fallback) + query
     Screens   -> screen switching / step indicator
     App       -> wires everything together, owns session state
   =========================================================== */

"use strict";

/* ---------------------------------------------------------
   Storage
--------------------------------------------------------- */
const Storage = {
  THEME_KEY: "esp_theme",
  SETTINGS_KEY: "esp_settings",

  getTheme() {
    return localStorage.getItem(this.THEME_KEY);
  },
  setTheme(theme) {
    localStorage.setItem(this.THEME_KEY, theme);
  },
  getSettings() {
    try {
      const raw = localStorage.getItem(this.SETTINGS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  },
  setSettings(settings) {
    localStorage.setItem(this.SETTINGS_KEY, JSON.stringify(settings));
  }
};

/* ---------------------------------------------------------
   Sound — short generated tones, no external audio files
--------------------------------------------------------- */
const Sound = {
  ctx: null,

  getContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    // iOS Safari suspends the context until a user gesture resumes it.
    if (this.ctx.state === "suspended") {
      this.ctx.resume();
    }
    return this.ctx;
  },

  /** Plays a short two-tone chime. `variant` changes pitch so the
   *  end of preparation and the end of speaking sound distinct. */
  playChime(variant) {
    try {
      const ctx = this.getContext();
      const now = ctx.currentTime;
      const frequencies = variant === "speaking" ? [660, 880] : [523, 659];

      frequencies.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const start = now + i * 0.18;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.3, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.35);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.4);
      });
    } catch (e) {
      // Audio isn't critical to app function — fail silently.
      console.warn("Sound unavailable:", e);
    }
  },

  /** Unlocks the AudioContext on the first user tap (iOS requirement). */
  unlock() {
    try {
      this.getContext();
    } catch (e) {
      /* no-op */
    }
  }
};

/* ---------------------------------------------------------
   Recorder — thin wrapper around getUserMedia/MediaRecorder.
   Records entirely in-browser; nothing is ever sent anywhere.
   The resulting Blob only lives in memory for the current
   session and is discarded when a new session starts.
--------------------------------------------------------- */
const Recorder = {
  stream: null,
  mediaRecorder: null,
  chunks: [],
  blob: null,
  blobUrl: null,
  mimeType: "",
  active: false,

  isSupported() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== "undefined");
  },

  /** Picks the first MIME type this browser actually supports; never assumes one format works everywhere. */
  getSupportedMimeType() {
    if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg", "audio/mp4"];
    return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
  },

  /** Requests the microphone and starts recording. Throws if permission is denied or recording can't start. */
  async start() {
    this.discard();
    if (!this.isSupported()) throw new Error("unsupported");

    this.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    this.mimeType = this.getSupportedMimeType();
    const options = this.mimeType ? { mimeType: this.mimeType } : undefined;

    this.mediaRecorder = new MediaRecorder(this.stream, options);
    this.chunks = [];

    this.mediaRecorder.addEventListener("dataavailable", (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    });
    this.mediaRecorder.addEventListener("error", (e) => {
      console.warn("Recording error:", e);
    });

    this.mediaRecorder.start();
    this.active = true;
  },

  pause() {
    if (this.active && this.mediaRecorder && this.mediaRecorder.state === "recording" && typeof this.mediaRecorder.pause === "function") {
      try { this.mediaRecorder.pause(); } catch (e) { /* not critical */ }
    }
  },

  resume() {
    if (this.active && this.mediaRecorder && this.mediaRecorder.state === "paused" && typeof this.mediaRecorder.resume === "function") {
      try { this.mediaRecorder.resume(); } catch (e) { /* not critical */ }
    }
  },

  /** Stops recording, releases the microphone, and resolves with the finished recording (or null if there is none). */
  stop() {
    return new Promise((resolve) => {
      if (!this.active || !this.mediaRecorder) {
        resolve(null);
        return;
      }
      const recorder = this.mediaRecorder;
      recorder.addEventListener("stop", () => {
        this._releaseStream();
        if (!this.chunks.length) {
          resolve(null);
          return;
        }
        const blobType = this.mimeType || "audio/webm";
        const blob = new Blob(this.chunks, { type: blobType });
        this.chunks = [];
        if (!blob.size) {
          resolve(null);
          return;
        }
        this.blob = blob;
        this.blobUrl = URL.createObjectURL(blob);
        resolve({ blob: this.blob, blobUrl: this.blobUrl, mimeType: blobType });
      }, { once: true });

      try {
        if (recorder.state !== "inactive") recorder.stop();
        else resolve(null);
      } catch (e) {
        resolve(null);
      }
      this.active = false;
    });
  },

  _releaseStream() {
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
  },

  /** Discards any in-progress or previously finished recording and frees the microphone. Called at the start of every new session. */
  discard() {
    if (this.mediaRecorder && this.active) {
      try { this.mediaRecorder.stop(); } catch (e) { /* no-op */ }
    }
    this._releaseStream();
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
    }
    this.blobUrl = null;
    this.blob = null;
    this.chunks = [];
    this.mediaRecorder = null;
    this.active = false;
  }
};

/* ---------------------------------------------------------
   ReflectionQuestions — exactly 5 CEFR-adapted self-reflection
   questions per level group (4 rated 1–5, 1 open response).
   Language and focus scale with the session's CEFR level.
--------------------------------------------------------- */
const ReflectionQuestions = {
  bank: {
    A1_A2: [
      { type: "scale", text: "How easy was it for you to keep speaking without stopping?" },
      { type: "scale", text: "Could you explain your main idea clearly?" },
      { type: "scale", text: "How clear was your pronunciation?" },
      { type: "scale", text: "Was your speaking speed comfortable for you?" },
      { type: "open", text: "What is one thing you would like to improve next time?" }
    ],
    B1_B2: [
      { type: "scale", text: "How smoothly did your ideas come together?" },
      { type: "scale", text: "How well did you manage hesitations and pauses?" },
      { type: "scale", text: "How clearly did you connect your ideas?" },
      { type: "scale", text: "How clear was your pronunciation?" },
      { type: "open", text: "What is one thing you would like to improve next time?" }
    ],
    C1_C2: [
      { type: "scale", text: "How natural and fluent did you sound?" },
      { type: "scale", text: "How effectively did you connect and develop your ideas?" },
      { type: "scale", text: "How natural did your connected speech sound?" },
      { type: "scale", text: "How clear and precise was your pronunciation?" },
      { type: "open", text: "What specific aspect of your delivery would you refine most next time, and why?" }
    ]
  },

  getForLevel(level) {
    if (level === "A1" || level === "A2") return this.bank.A1_A2;
    if (level === "B1" || level === "B2") return this.bank.B1_B2;
    return this.bank.C1_C2;
  }
};

/* ---------------------------------------------------------
   Timer — timestamp based so it never drifts, survives tab
   backgrounding, and stays correct across screen rotation.
--------------------------------------------------------- */
class Timer {
  /**
   * @param {number} totalSeconds
   * @param {(remaining:number, total:number) => void} onTick
   * @param {() => void} onComplete
   */
  constructor(totalSeconds, onTick, onComplete) {
    this.totalSeconds = totalSeconds;
    this.onTick = onTick;
    this.onComplete = onComplete;

    this.endTime = null;      // timestamp when timer should hit 0
    this.remainingAtPause = totalSeconds;
    this.running = false;
    this.rafId = null;
    this.completed = false;
  }

  start() {
    this.completed = false;
    this.remainingAtPause = this.totalSeconds;
    this._beginFrom(this.totalSeconds);
  }

  _beginFrom(seconds) {
    this.endTime = Date.now() + seconds * 1000;
    this.running = true;
    this._tickLoop();
  }

  _tickLoop() {
    cancelAnimationFrame(this.rafId);
    const frame = () => {
      if (!this.running) return;
      const remainingMs = this.endTime - Date.now();
      const remainingSeconds = Math.max(0, Math.ceil(remainingMs / 1000));

      this.onTick(remainingSeconds, this.totalSeconds);

      if (remainingMs <= 0) {
        this.running = false;
        this.completed = true;
        this.onComplete();
        return;
      }
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  pause() {
    if (!this.running) return;
    this.remainingAtPause = Math.max(0, Math.ceil((this.endTime - Date.now()) / 1000));
    this.running = false;
    cancelAnimationFrame(this.rafId);
  }

  resume() {
    if (this.running || this.completed) return;
    this._beginFrom(this.remainingAtPause);
  }

  restart() {
    cancelAnimationFrame(this.rafId);
    this.start();
  }

  /** Immediately finishes the timer (used by Skip / Finish Early). */
  skip() {
    cancelAnimationFrame(this.rafId);
    this.running = false;
    this.completed = true;
    this.onTick(0, this.totalSeconds);
    this.onComplete();
  }

  stop() {
    cancelAnimationFrame(this.rafId);
    this.running = false;
  }

  isPaused() {
    return !this.running && !this.completed;
  }
}

/* ---------------------------------------------------------
   Topics — loads topics.json; falls back to an embedded copy
   so the app still works when opened directly as a local file
   (file:// pages can't fetch() JSON in every browser/CORS setup).
--------------------------------------------------------- */
const Topics = {
  data: null,

  async load() {
    if (this.data) return this.data;
    try {
      const res = await fetch("topics.json");
      if (!res.ok) throw new Error("Bad response");
      this.data = await res.json();
    } catch (e) {
      console.warn("topics.json fetch failed, using embedded fallback:", e);
      this.data = window.TOPICS_FALLBACK;
    }
    return this.data;
  },

  /** Returns the set of category names that have at least one prompt for this level. */
  getCategoriesForLevel(level) {
    return new Set(this.data.filter((t) => t.level === level).map((t) => t.category));
  },

  /** Returns a random topic matching level (+ category, unless "Random"). */
  getRandom(level, category) {
    const pool = this.data.filter((t) => {
      const levelMatch = t.level === level;
      const categoryMatch = category === "Random" || t.category === category;
      return levelMatch && categoryMatch;
    });
    const source = pool.length ? pool : this.data.filter((t) => t.level === level);
    return source[Math.floor(Math.random() * source.length)];
  }
};

/* ---------------------------------------------------------
   Screens
--------------------------------------------------------- */
const Screens = {
  order: ["home", "settings", "topic", "speaking", "final"],

  show(name) {
    document.querySelectorAll(".screen").forEach((el) => {
      el.classList.toggle("active", el.dataset.screen === name);
    });
    document.querySelectorAll(".step-dot").forEach((dot) => {
      const idx = this.order.indexOf(dot.dataset.step);
      const activeIdx = this.order.indexOf(name);
      dot.classList.toggle("is-active", dot.dataset.step === name);
      dot.classList.toggle("is-done", idx < activeIdx);
    });
    window.scrollTo({ top: 0, behavior: "instant" in window ? "instant" : "auto" });
  }
};

/* ---------------------------------------------------------
   App
--------------------------------------------------------- */
const App = {
  settings: {
    level: null,
    category: null,
    prepTime: null,
    speakTime: null
  },
  currentTopic: null,
  prepTimer: null,
  speakTimer: null,

  // Recording feature state (added)
  isRecordingSession: false,
  recordingResult: null, // { blob, blobUrl, mimeType } | null

  el: {},

  async init() {
    this.cacheElements();
    this.initTheme();
    this.restoreSettings();
    this.bindEvents();
    await Topics.load();
    if (this.settings.level) this.updateAvailableCategories(this.settings.level);
    Screens.show("home");
  },

  cacheElements() {
    this.el.themeToggle = document.getElementById("themeToggle");
    this.el.startBtn = document.getElementById("startBtn");
    this.el.generateBtn = document.getElementById("generateBtn");
    this.el.formHint = document.getElementById("formHint");

    this.el.levelGroup = document.getElementById("levelGroup");
    this.el.categoryGroup = document.getElementById("categoryGroup");
    this.el.prepGroup = document.getElementById("prepGroup");
    this.el.speakGroup = document.getElementById("speakGroup");

    this.el.topicLevel = document.getElementById("topicLevel");
    this.el.topicCategory = document.getElementById("topicCategory");
    this.el.topicPrompt = document.getElementById("topicPrompt");
    this.el.topicVocab = document.getElementById("topicVocab");
    this.el.topicStarters = document.getElementById("topicStarters");
    this.el.topicQuestions = document.getElementById("topicQuestions");

    this.el.prepReadout = document.getElementById("prepReadout");
    this.el.prepRingProgress = document.getElementById("prepRingProgress");
    this.el.prepPauseBtn = document.getElementById("prepPauseBtn");
    this.el.prepRestartBtn = document.getElementById("prepRestartBtn");
    this.el.prepSkipBtn = document.getElementById("prepSkipBtn");

    this.el.speakingPrompt = document.getElementById("speakingPrompt");
    this.el.speakReadout = document.getElementById("speakReadout");
    this.el.speakRingProgress = document.getElementById("speakRingProgress");
    this.el.speakPauseBtn = document.getElementById("speakPauseBtn");
    this.el.speakFinishBtn = document.getElementById("speakFinishBtn");

    this.el.finalSummary = document.getElementById("finalSummary");
    this.el.practiceAgainBtn = document.getElementById("practiceAgainBtn");
    this.el.newTopicBtn = document.getElementById("newTopicBtn");
    this.el.backHomeBtn = document.getElementById("backHomeBtn");

    // Recording feature (added; does not replace any existing element)
    this.el.recordingIndicator = document.getElementById("recordingIndicator");
    this.el.recordPromptOverlay = document.getElementById("recordPromptOverlay");
    this.el.recordYesBtn = document.getElementById("recordYesBtn");
    this.el.recordNoBtn = document.getElementById("recordNoBtn");
    this.el.recordHint = document.getElementById("recordHint");

    this.el.reflectionCard = document.getElementById("reflectionCard");
    this.el.reflectionAudio = document.getElementById("reflectionAudio");
    this.el.recordingPlayer = document.getElementById("recordingPlayer");
    this.el.audioPlayBtn = document.getElementById("audioPlayBtn");
    this.el.audioProgress = document.getElementById("audioProgress");
    this.el.audioTime = document.getElementById("audioTime");
    this.el.downloadRecordingBtn = document.getElementById("downloadRecordingBtn");
    this.el.reflectionQuestionsList = document.getElementById("reflectionQuestionsList");
  },

  /* ---------------- Theme ---------------- */
  initTheme() {
    const saved = Storage.getTheme();
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    const theme = saved || (prefersDark ? "dark" : "light");
    this.applyTheme(theme);
  },

  applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    this.el.themeToggle.querySelector(".theme-icon").textContent = theme === "dark" ? "☀" : "☾";
    Storage.setTheme(theme);
  },

  toggleTheme() {
    const current = document.documentElement.getAttribute("data-theme") || "light";
    this.applyTheme(current === "dark" ? "light" : "dark");
  },

  /* ---------------- Settings form ---------------- */
  restoreSettings() {
    const saved = Storage.getSettings();
    if (saved) {
      this.settings = saved;
      this.selectChip(this.el.levelGroup, saved.level);
      this.selectChip(this.el.categoryGroup, saved.category);
      this.selectChip(this.el.prepGroup, String(saved.prepTime));
      this.selectChip(this.el.speakGroup, String(saved.speakTime));
    }
  },

  /** Disables category chips that have no prompts for the given level,
   *  so the Generate Topic button can never produce a mismatched category. */
  updateAvailableCategories(level) {
    if (!level) return;
    const available = Topics.getCategoriesForLevel(level);
    this.el.categoryGroup.querySelectorAll(".chip").forEach((chip) => {
      const value = chip.dataset.value;
      const isAvailable = value === "Random" || available.has(value);
      chip.disabled = !isAvailable;
      chip.classList.toggle("is-disabled", !isAvailable);
      if (!isAvailable && chip.classList.contains("is-selected")) {
        chip.classList.remove("is-selected");
      }
    });
  },

  selectChip(group, value) {
    if (!group || value == null) return;
    group.querySelectorAll(".chip").forEach((chip) => {
      chip.classList.toggle("is-selected", chip.dataset.value === value);
    });
  },

  readSelectedChip(group) {
    const el = group.querySelector(".chip.is-selected");
    return el ? el.dataset.value : null;
  },

  validateSettingsForm() {
    this.settings.level = this.readSelectedChip(this.el.levelGroup);
    this.settings.category = this.readSelectedChip(this.el.categoryGroup);
    this.settings.prepTime = Number(this.readSelectedChip(this.el.prepGroup));
    this.settings.speakTime = Number(this.readSelectedChip(this.el.speakGroup));

    const missing = [];
    if (!this.settings.level) missing.push("a level");
    if (!this.settings.category) missing.push("a category");
    if (!this.settings.prepTime) missing.push("a preparation time");
    if (!this.settings.speakTime) missing.push("a speaking time");

    if (missing.length) {
      this.el.formHint.textContent = `Please choose ${missing.join(", ")}.`;
      return false;
    }
    this.el.formHint.textContent = "";
    Storage.setSettings(this.settings);
    return true;
  },

  /* ---------------- Topic generation ---------------- */
  generateTopic() {
    this.currentTopic = Topics.getRandom(this.settings.level, this.settings.category);
    this.renderTopic();
    Screens.show("topic");
    this.startPrepPhase();
  },

  renderTopic() {
    const t = this.currentTopic;
    this.el.topicLevel.textContent = t.level;
    this.el.topicCategory.textContent = t.category;
    this.el.topicPrompt.textContent = t.prompt;
    this.el.speakingPrompt.textContent = t.prompt;

    this.el.topicVocab.innerHTML = t.vocabulary.map((w) => `<li>${this.escape(w)}</li>`).join("");
    this.el.topicStarters.innerHTML = t.sentenceStarters.map((s) => `<li>${this.escape(s)}</li>`).join("");
    this.el.topicQuestions.innerHTML = t.guidingQuestions.map((q) => `<li>${this.escape(q)}</li>`).join("");
  },

  escape(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  },

  /* ---------------- Preparation phase ---------------- */
  startPrepPhase() {
    if (this.prepTimer) this.prepTimer.stop();
    this.el.prepPauseBtn.textContent = "Pause";

    // A new preparation phase means a new session: any recording from a
    // previous attempt is discarded and the microphone is released.
    this.discardRecording();
    this.el.reflectionCard.hidden = true;

    this.prepTimer = new Timer(
      this.settings.prepTime,
      (remaining, total) => this.updateRing(this.el.prepRingProgress, this.el.prepReadout, remaining, total),
      () => {
        Sound.playChime("prep");
        this.showRecordPrompt();
      }
    );
    this.prepTimer.start();
  },

  /* ---------------- Recording prompt (shown when prep time ends) ---------------- */
  showRecordPrompt() {
    this.el.recordYesBtn.disabled = false;
    this.el.recordNoBtn.disabled = false;
    this.el.recordHint.textContent = "";
    this.el.recordPromptOverlay.hidden = false;
    this.el.recordYesBtn.focus();
  },

  hideRecordPrompt() {
    this.el.recordPromptOverlay.hidden = true;
  },

  delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },

  async handleRecordChoice(wantsRecording) {
    if (!wantsRecording) {
      this.hideRecordPrompt();
      this.startSpeakingPhase(false);
      return;
    }

    this.el.recordYesBtn.disabled = true;
    this.el.recordNoBtn.disabled = true;

    if (!Recorder.isSupported()) {
      this.el.recordHint.textContent = "Recording isn't supported on this device. Continuing without recording.";
      await this.delay(1400);
      this.hideRecordPrompt();
      this.startSpeakingPhase(false);
      return;
    }

    this.el.recordHint.textContent = "Requesting microphone access…";
    try {
      await Recorder.start();
      this.hideRecordPrompt();
      this.startSpeakingPhase(true);
    } catch (e) {
      this.el.recordHint.textContent = "Microphone access wasn't granted. Continuing without recording.";
      await this.delay(1400);
      this.hideRecordPrompt();
      this.startSpeakingPhase(false);
    }
  },

  /* ---------------- Speaking phase ---------------- */
  startSpeakingPhase(isRecording) {
    Screens.show("speaking");
    this.el.speakPauseBtn.textContent = "Pause";

    this.isRecordingSession = !!isRecording;
    this.el.recordingIndicator.hidden = !this.isRecordingSession;

    if (this.speakTimer) this.speakTimer.stop();
    this.speakTimer = new Timer(
      this.settings.speakTime,
      (remaining, total) => this.updateRing(this.el.speakRingProgress, this.el.speakReadout, remaining, total, true),
      () => {
        Sound.playChime("speaking");
        this.finishSpeakingPhase();
      }
    );
    this.speakTimer.start();
  },

  /** Stops any active recording (if the timer just ended or Finish Early was pressed), then shows the final/reflection screen. */
  async finishSpeakingPhase() {
    this.el.recordingIndicator.hidden = true;
    this.recordingResult = this.isRecordingSession ? await Recorder.stop() : null;
    this.showFinal();
  },

  /* ---------------- Final screen ---------------- */
  showFinal() {
    const t = this.currentTopic;
    this.el.finalSummary.textContent = `You practiced a ${t.level} ${t.category} topic. Well done!`;
    this.setupReflection(t.level);
    Screens.show("final");
  },

  /* ---------------- Recording playback + guided self-reflection ---------------- */
  setupReflection(level) {
    const hasRecording = !!(this.recordingResult && this.recordingResult.blobUrl);
    this.el.reflectionAudio.hidden = !hasRecording;
    if (hasRecording) {
      this.el.recordingPlayer.src = this.recordingResult.blobUrl;
    } else {
      this.el.recordingPlayer.removeAttribute("src");
    }
    this.resetAudioPlayerUI();
    this.renderReflectionQuestions(level);
    this.el.reflectionCard.hidden = false;
  },

  renderReflectionQuestions(level) {
    const questions = ReflectionQuestions.getForLevel(level);
    this.el.reflectionQuestionsList.innerHTML = questions.map((q, i) => {
      if (q.type === "scale") {
        const options = [1, 2, 3, 4, 5]
          .map((n) => `<button type="button" class="chip rating-chip" data-value="${n}" aria-label="${n}">${n}</button>`)
          .join("");
        return `<div class="reflection-question">
          <p class="reflection-question-text">${this.escape(q.text)}</p>
          <div class="rating-scale" role="radiogroup" aria-label="${this.escape(q.text)}">${options}</div>
        </div>`;
      }
      return `<div class="reflection-question">
        <p class="reflection-question-text">${this.escape(q.text)}</p>
        <textarea class="reflection-textarea" rows="3" aria-label="${this.escape(q.text)}"></textarea>
      </div>`;
    }).join("");

    this.el.reflectionQuestionsList.querySelectorAll(".rating-scale").forEach((group) => {
      group.addEventListener("click", (e) => {
        const btn = e.target.closest(".rating-chip");
        if (!btn) return;
        group.querySelectorAll(".rating-chip").forEach((b) => b.classList.remove("is-selected"));
        btn.classList.add("is-selected");
      });
    });
  },

  resetAudioPlayerUI() {
    this.el.audioPlayBtn.textContent = "▶";
    this.el.audioPlayBtn.setAttribute("aria-label", "Play recording");
    this.el.audioProgress.value = "0";
    this.el.audioTime.textContent = "0:00 / 0:00";
  },

  formatTime(seconds) {
    if (!isFinite(seconds) || seconds < 0) seconds = 0;
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  },

  updateAudioProgressUI() {
    const audio = this.el.recordingPlayer;
    const duration = isFinite(audio.duration) ? audio.duration : 0;
    const current = audio.currentTime || 0;
    this.el.audioProgress.value = duration > 0 ? String((current / duration) * 100) : "0";
    this.el.audioTime.textContent = `${this.formatTime(current)} / ${this.formatTime(duration)}`;
  },

  downloadRecording() {
    if (!this.recordingResult || !this.recordingResult.blob) return;
    const ext = this.getExtensionForMime(this.recordingResult.mimeType);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const a = document.createElement("a");
    a.href = this.recordingResult.blobUrl;
    a.download = `speaking-practice-${stamp}.${ext}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  },

  getExtensionForMime(mimeType) {
    if (!mimeType) return "webm";
    if (mimeType.includes("mp4")) return "m4a";
    if (mimeType.includes("ogg")) return "ogg";
    return "webm";
  },

  /** Revokes the current recording's Blob URL and releases the microphone. Called at the start of every new session. */
  discardRecording() {
    if (this.recordingResult && this.recordingResult.blobUrl) {
      URL.revokeObjectURL(this.recordingResult.blobUrl);
    }
    this.recordingResult = null;
    this.isRecordingSession = false;
    if (this.el.recordingPlayer) {
      this.el.recordingPlayer.pause();
      this.el.recordingPlayer.removeAttribute("src");
      this.el.recordingPlayer.load();
    }
    Recorder.discard();
  },

  /* ---------------- Timer rendering ---------------- */
  updateRing(ringEl, readoutEl, remaining, total, isSpeaking) {
    const circumference = 2 * Math.PI * 88;
    const fraction = total > 0 ? remaining / total : 0;
    ringEl.style.strokeDashoffset = String(circumference * (1 - fraction));

    const minutes = String(Math.floor(remaining / 60)).padStart(2, "0");
    const seconds = String(remaining % 60).padStart(2, "0");
    readoutEl.textContent = `${minutes}:${seconds}`;

    const critical = remaining <= 10 && remaining > 0;
    ringEl.classList.toggle("is-critical", critical);
    if (isSpeaking) {
      // no-op hook kept for future features (e.g. haptic cues)
    }
  },

  /* ---------------- Event wiring ---------------- */
  bindEvents() {
    this.el.themeToggle.addEventListener("click", () => this.toggleTheme());

    this.el.startBtn.addEventListener("click", () => {
      Sound.unlock();
      Screens.show("settings");
    });

    this.bindChipGroup(this.el.levelGroup);
    this.el.levelGroup.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (chip) this.updateAvailableCategories(chip.dataset.value);
    });
    this.bindChipGroup(this.el.categoryGroup);
    this.bindChipGroup(this.el.prepGroup);
    this.bindChipGroup(this.el.speakGroup);

    this.el.generateBtn.addEventListener("click", () => {
      if (this.validateSettingsForm()) this.generateTopic();
    });

    // Preparation controls
    this.el.prepPauseBtn.addEventListener("click", () => {
      if (this.prepTimer.isPaused()) {
        this.prepTimer.resume();
        this.el.prepPauseBtn.textContent = "Pause";
      } else {
        this.prepTimer.pause();
        this.el.prepPauseBtn.textContent = "Resume";
      }
    });
    this.el.prepRestartBtn.addEventListener("click", () => {
      this.prepTimer.restart();
      this.el.prepPauseBtn.textContent = "Pause";
    });
    this.el.prepSkipBtn.addEventListener("click", () => this.prepTimer.skip());

    // Speaking controls
    this.el.speakPauseBtn.addEventListener("click", () => {
      if (this.speakTimer.isPaused()) {
        this.speakTimer.resume();
        this.el.speakPauseBtn.textContent = "Pause";
        Recorder.resume();
      } else {
        this.speakTimer.pause();
        this.el.speakPauseBtn.textContent = "Resume";
        Recorder.pause();
      }
    });
    this.el.speakFinishBtn.addEventListener("click", () => this.speakTimer.skip());

    // Recording prompt (shown when Preparation Time reaches zero)
    this.el.recordYesBtn.addEventListener("click", () => this.handleRecordChoice(true));
    this.el.recordNoBtn.addEventListener("click", () => this.handleRecordChoice(false));

    // Recording playback controls
    this.el.audioPlayBtn.addEventListener("click", () => {
      const audio = this.el.recordingPlayer;
      if (audio.paused) audio.play();
      else audio.pause();
    });
    this.el.recordingPlayer.addEventListener("play", () => {
      this.el.audioPlayBtn.textContent = "⏸";
      this.el.audioPlayBtn.setAttribute("aria-label", "Pause recording");
    });
    this.el.recordingPlayer.addEventListener("pause", () => {
      this.el.audioPlayBtn.textContent = "▶";
      this.el.audioPlayBtn.setAttribute("aria-label", "Play recording");
    });
    this.el.recordingPlayer.addEventListener("ended", () => this.resetAudioPlayerUI());
    this.el.recordingPlayer.addEventListener("timeupdate", () => this.updateAudioProgressUI());
    this.el.recordingPlayer.addEventListener("loadedmetadata", () => this.updateAudioProgressUI());
    this.el.audioProgress.addEventListener("input", () => {
      const audio = this.el.recordingPlayer;
      if (!isFinite(audio.duration) || audio.duration <= 0) return;
      audio.currentTime = (this.el.audioProgress.value / 100) * audio.duration;
    });
    this.el.downloadRecordingBtn.addEventListener("click", () => this.downloadRecording());

    // Final screen
    this.el.practiceAgainBtn.addEventListener("click", () => {
      Screens.show("topic");
      this.startPrepPhase();
    });
    this.el.newTopicBtn.addEventListener("click", () => this.generateTopic());
    this.el.backHomeBtn.addEventListener("click", () => {
      if (this.prepTimer) this.prepTimer.stop();
      if (this.speakTimer) this.speakTimer.stop();
      this.discardRecording();
      this.el.reflectionCard.hidden = true;
      Screens.show("home");
    });
  },

  bindChipGroup(group) {
    group.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      group.querySelectorAll(".chip").forEach((c) => c.classList.remove("is-selected"));
      chip.classList.add("is-selected");
    });
  }
};

document.addEventListener("DOMContentLoaded", () => App.init());

// Safety net: release the microphone if the page is reloaded or closed
// while a recording is in progress. No recording is ever persisted.
window.addEventListener("beforeunload", () => Recorder.discard());

/* ===========================================================
   Embedded fallback copy of topics.json.
   Used only if fetch("topics.json") fails — e.g. when the file
   is opened directly (file://) in a browser that blocks local
   fetch requests. Keep this in sync with topics.json.
   =========================================================== */
window.TOPICS_FALLBACK = [
  { "id": 1, "level": "A1", "category": "Daily Life", "prompt": "Describe your typical morning routine.", "vocabulary": ["wake up", "get dressed", "breakfast", "brush teeth", "leave home", "usually", "every day"], "sentenceStarters": ["Every morning, I...", "First, I... then I...", "I usually wake up at..."], "guidingQuestions": ["What time do you wake up?", "What do you eat for breakfast?", "How do you get to school or work?"] },
  { "id": 2, "level": "A1", "category": "Food", "prompt": "Talk about your favorite meal.", "vocabulary": ["delicious", "recipe", "ingredients", "spicy", "sweet", "homemade", "restaurant"], "sentenceStarters": ["My favorite meal is...", "I like it because...", "It usually has..."], "guidingQuestions": ["What is your favorite meal?", "When do you eat it?", "Who cooks it for you?"] },
  { "id": 3, "level": "A1", "category": "Travel", "prompt": "Describe a place you would like to visit.", "vocabulary": ["beach", "mountain", "city", "ticket", "passport", "suitcase", "map"], "sentenceStarters": ["I would like to visit...", "I want to go there because...", "In this place, you can..."], "guidingQuestions": ["Where do you want to go?", "Why do you want to go there?", "Who would you travel with?"] },
  { "id": 4, "level": "A1", "category": "Culture", "prompt": "Talk about a festival or celebration in your country.", "vocabulary": ["festival", "celebrate", "tradition", "family", "food", "music", "dance"], "sentenceStarters": ["In my country, we celebrate...", "During the festival, people...", "My favorite part is..."], "guidingQuestions": ["What is the festival called?", "When does it happen?", "What do people do?"] },
  { "id": 5, "level": "A1", "category": "Technology", "prompt": "Describe a device you use every day.", "vocabulary": ["phone", "computer", "screen", "charger", "app", "internet", "button"], "sentenceStarters": ["I use my... every day.", "I use it to...", "It is useful because..."], "guidingQuestions": ["What device do you use most?", "What do you use it for?", "Could you live without it?"] },
  { "id": 6, "level": "A2", "category": "Daily Life", "prompt": "Describe your weekend activities.", "vocabulary": ["relax", "chores", "hang out", "sleep in", "go shopping", "free time", "housework"], "sentenceStarters": ["On weekends, I usually...", "Sometimes I also...", "My favorite weekend activity is..."], "guidingQuestions": ["What do you do on Saturdays?", "Do you spend time with friends or family?", "How is your weekend different from weekdays?"] },
  { "id": 7, "level": "A2", "category": "Travel", "prompt": "Talk about a trip you took with your family.", "vocabulary": ["journey", "luggage", "hotel", "sightseeing", "souvenir", "arrived", "departed"], "sentenceStarters": ["Last year, my family and I went to...", "During the trip, we...", "The best moment was when..."], "guidingQuestions": ["Where did you go?", "How did you travel there?", "What did you enjoy most?"] },
  { "id": 8, "level": "A2", "category": "Movies", "prompt": "Describe your favorite film and why you like it.", "vocabulary": ["character", "plot", "actor", "scene", "genre", "soundtrack", "ending"], "sentenceStarters": ["My favorite film is...", "It is about...", "I like it because..."], "guidingQuestions": ["What kind of film is it?", "Who is your favorite character?", "Would you recommend it to a friend?"] },
  { "id": 9, "level": "A2", "category": "Food", "prompt": "Talk about how to cook a simple dish you know.", "vocabulary": ["chop", "boil", "fry", "mix", "oven", "pan", "portion"], "sentenceStarters": ["First, you need to...", "After that, you...", "Finally, you..."], "guidingQuestions": ["What dish can you cook?", "What ingredients do you need?", "How long does it take to cook?"] },
  { "id": 10, "level": "A2", "category": "Technology", "prompt": "Describe how you use your phone during the day.", "vocabulary": ["notification", "message", "social media", "browse", "download", "battery", "camera"], "sentenceStarters": ["In the morning, I use my phone to...", "During the day, I...", "At night, I..."], "guidingQuestions": ["What apps do you use most?", "How many hours a day do you use your phone?", "Do you think you use it too much?"] },
  { "id": 11, "level": "B1", "category": "Culture", "prompt": "Describe a tradition in your country and explain its importance.", "vocabulary": ["heritage", "generation", "custom", "symbolize", "pass down", "value", "ritual"], "sentenceStarters": ["One important tradition in my country is...", "This tradition is significant because...", "It has changed over time in that..."], "guidingQuestions": ["How did this tradition start?", "Who usually takes part in it?", "Do young people still follow it today?"] },
  { "id": 12, "level": "B1", "category": "Books", "prompt": "Talk about a book that influenced you.", "vocabulary": ["author", "chapter", "message", "inspire", "perspective", "fiction", "non-fiction"], "sentenceStarters": ["A book that had a big impact on me is...", "It taught me that...", "Since reading it, I..."], "guidingQuestions": ["What is the book about?", "Why did it affect you so much?", "Would you recommend it? Why?"] },
  { "id": 13, "level": "B1", "category": "Travel", "prompt": "Describe an experience of adapting to a new place.", "vocabulary": ["adjust", "culture shock", "unfamiliar", "routine", "homesick", "settle in", "environment"], "sentenceStarters": ["When I moved to..., I found it difficult to...", "At first, I struggled with...", "Over time, I managed to..."], "guidingQuestions": ["What was the hardest part of adapting?", "What helped you feel more comfortable?", "What advice would you give someone in the same situation?"] },
  { "id": 14, "level": "B1", "category": "Technology", "prompt": "Discuss how social media affects the way people communicate.", "vocabulary": ["interact", "connection", "in-person", "platform", "influence", "isolate", "share"], "sentenceStarters": ["Social media has changed communication because...", "On one hand, it allows people to...", "On the other hand, it can..."], "guidingQuestions": ["How has social media changed how you talk to friends?", "What are the benefits and drawbacks?", "Do you think it brings people closer or further apart?"] },
  { "id": 15, "level": "B1", "category": "Daily Life", "prompt": "Talk about a change you would like to make in your daily routine and why.", "vocabulary": ["habit", "improve", "productive", "balance", "discipline", "goal", "motivation"], "sentenceStarters": ["One thing I would like to change is...", "I want to change this because...", "To make this change, I would need to..."], "guidingQuestions": ["What part of your routine isn't working well?", "Why do you want to change it?", "What steps could you take?"] },
  { "id": 16, "level": "B2", "category": "Business", "prompt": "Discuss the advantages and disadvantages of working from home.", "vocabulary": ["productivity", "flexibility", "isolation", "commute", "work-life balance", "collaboration", "self-discipline"], "sentenceStarters": ["One major advantage of working from home is...", "However, a significant drawback is...", "Overall, I believe that..."], "guidingQuestions": ["How does remote work affect productivity?", "What challenges do remote workers face?", "Is remote work suitable for every job?"] },
  { "id": 17, "level": "B2", "category": "Science", "prompt": "Talk about a scientific discovery that has impacted your life.", "vocabulary": ["breakthrough", "innovation", "research", "impact", "advancement", "application", "significant"], "sentenceStarters": ["A discovery that has shaped my life is...", "It has affected my life by...", "Without this discovery, life would be..."], "guidingQuestions": ["What was the discovery and when did it happen?", "How has it changed daily life for people in general?", "Do you think its impact will grow in the future?"] },
  { "id": 18, "level": "B2", "category": "Movies", "prompt": "Discuss how films can influence public opinion on social issues.", "vocabulary": ["portrayal", "awareness", "narrative", "stereotype", "persuade", "representation", "controversy"], "sentenceStarters": ["Films can shape public opinion by...", "For example, a film that addressed a social issue is...", "This kind of influence can be problematic because..."], "guidingQuestions": ["Can you think of a film that changed how people saw an issue?", "Do filmmakers have a responsibility to be accurate?", "Is this influence always positive?"] },
  { "id": 19, "level": "B2", "category": "Culture", "prompt": "Compare traditional and modern approaches to celebrating important life events in your culture.", "vocabulary": ["ceremony", "customary", "evolve", "generation gap", "authenticity", "adapt", "convention"], "sentenceStarters": ["Traditionally, life events like... were celebrated by...", "Nowadays, however, people tend to...", "This shift reflects..."], "guidingQuestions": ["What has changed in how these events are celebrated?", "What has been lost or gained in this shift?", "Do you prefer the traditional or modern approach?"] },
  { "id": 20, "level": "B2", "category": "Technology", "prompt": "Discuss the impact of artificial intelligence on employment.", "vocabulary": ["automation", "displacement", "efficiency", "reskilling", "workforce", "adapt", "obsolete"], "sentenceStarters": ["Artificial intelligence is transforming employment by...", "One concern many people have is...", "To prepare for this change, workers should..."], "guidingQuestions": ["Which jobs are most at risk from automation?", "What new opportunities might AI create?", "How should governments and companies respond?"] },
  { "id": 21, "level": "C1", "category": "Business", "prompt": "Analyze the challenges companies face when expanding into international markets.", "vocabulary": ["localization", "regulatory", "competitive landscape", "cultural nuance", "market entry", "logistics", "viability"], "sentenceStarters": ["When entering a foreign market, companies often struggle with...", "A key challenge that is frequently underestimated is...", "To mitigate these risks, businesses typically..."], "guidingQuestions": ["What cultural or regulatory barriers can complicate expansion?", "How do successful companies adapt their strategy abroad?", "What role does local partnership play in reducing risk?"] },
  { "id": 22, "level": "C1", "category": "Science", "prompt": "Discuss the ethical implications of genetic engineering.", "vocabulary": ["gene editing", "bioethics", "unintended consequence", "regulation", "hereditary", "manipulate", "controversial"], "sentenceStarters": ["Genetic engineering raises ethical concerns because...", "Proponents argue that it could..., while critics point out...", "A particularly contentious issue is..."], "guidingQuestions": ["Where should the line be drawn in genetic modification?", "Who should regulate this technology, and how?", "How do you weigh potential benefits against risks?"] },
  { "id": 23, "level": "C1", "category": "Books", "prompt": "Evaluate the role literature plays in shaping social attitudes.", "vocabulary": ["discourse", "societal norm", "provoke", "canon", "subversive", "empathy", "zeitgeist"], "sentenceStarters": ["Literature has historically shaped social attitudes by...", "A notable example of this influence is...", "Some would argue, however, that literature merely reflects rather than..."], "guidingQuestions": ["Can you give an example of a book that changed how people thought?", "Does literature lead social change or follow it?", "How does censorship affect literature's social role?"] },
  { "id": 24, "level": "C1", "category": "Culture", "prompt": "Discuss how globalization affects the preservation of local cultural identity.", "vocabulary": ["homogenization", "hybridity", "erosion", "assimilate", "indigenous", "resilience", "interconnected"], "sentenceStarters": ["Globalization has put pressure on local identity by...", "At the same time, some communities have responded by...", "This tension raises the question of whether..."], "guidingQuestions": ["In what ways does globalization threaten local traditions?", "Can cultures adapt to global influence without losing their identity?", "What strategies help preserve cultural heritage today?"] },
  { "id": 25, "level": "C1", "category": "Technology", "prompt": "Assess the long-term societal consequences of automation replacing human labor.", "vocabulary": ["displacement", "socioeconomic", "redistribution", "obsolescence", "upskilling", "structural change", "inequality"], "sentenceStarters": ["In the long term, automation could lead to...", "A less obvious consequence involves...", "Policymakers may need to consider..."], "guidingQuestions": ["How might automation reshape social structures over decades?", "What responsibilities do governments have in managing this transition?", "Could automation ultimately improve quality of life despite job losses?"] },
  { "id": 26, "level": "C2", "category": "Business", "prompt": "Critically evaluate whether economic growth should remain the primary measure of a nation's success.", "vocabulary": ["metric", "well-being index", "sustainability", "paradigm", "externality", "prosperity", "trade-off"], "sentenceStarters": ["The assumption that growth equates to success has been challenged on the grounds that...", "A compelling counterargument holds that...", "Ultimately, the debate hinges on..."], "guidingQuestions": ["What alternative measures of national success have been proposed, and how credible are they?", "Can economic growth and environmental sustainability be reconciled?", "What would a post-growth model of success look like in practice?"] },
  { "id": 27, "level": "C2", "category": "Science", "prompt": "Discuss to what extent scientific progress should be guided by ethical considerations rather than pure innovation.", "vocabulary": ["epistemology", "precautionary principle", "moral hazard", "unfettered", "oversight", "dual-use", "accountability"], "sentenceStarters": ["The tension between innovation and ethics becomes most apparent when...", "One could argue that unrestrained scientific pursuit risks...", "Yet an overly cautious approach might equally result in..."], "guidingQuestions": ["Should ethical committees have the power to halt scientific research?", "How do we balance the pace of innovation against unforeseen risks?", "Is it possible to legislate ethics without stifling discovery?"] },
  { "id": 28, "level": "C2", "category": "Books", "prompt": "Argue for or against the idea that literature has lost its power to influence societal change in the digital age.", "vocabulary": ["saturation", "attention economy", "canonical", "ephemeral", "discourse fragmentation", "cultural capital", "resonance"], "sentenceStarters": ["It could be contended that literature's influence has waned because...", "Conversely, one might argue that literature has simply shifted its mode of impact, as evidenced by...", "Weighing both perspectives, it seems that..."], "guidingQuestions": ["Has digital media diluted literature's capacity to provoke reflection?", "Can literature still compete with the immediacy of social media discourse?", "What new literary forms might carry comparable cultural weight today?"] },
  { "id": 29, "level": "C2", "category": "Culture", "prompt": "Examine the tension between cultural preservation and the forces of globalization in an increasingly interconnected world.", "vocabulary": ["cultural sovereignty", "syncretism", "commodification", "authenticity discourse", "transnational", "vernacular", "hegemony"], "sentenceStarters": ["The friction between preservation and integration manifests most clearly in...", "Some scholars contend that globalization inevitably leads to..., whereas others maintain that...", "A more nuanced position might acknowledge that..."], "guidingQuestions": ["Is cultural hybridity a form of enrichment or dilution?", "Who has the authority to define what counts as 'authentic' culture?", "Can global economic integration coexist with genuine cultural autonomy?"] },
  { "id": 30, "level": "C2", "category": "Technology", "prompt": "Debate whether the pursuit of technological advancement inherently conflicts with the preservation of human autonomy.", "vocabulary": ["algorithmic determinism", "agency", "surveillance capitalism", "dependency", "technological determinism", "emancipatory", "coercive"], "sentenceStarters": ["A case can be made that technological systems increasingly erode autonomy by...", "Others would counter that technology, properly governed, can enhance human agency through...", "The crux of the disagreement lies in..."], "guidingQuestions": ["Do recommendation algorithms undermine genuine free choice?", "Can regulation preserve autonomy without stifling technological benefit?", "What would meaningful human oversight of powerful technology require?"] }
];
