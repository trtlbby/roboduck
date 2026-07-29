// The frontend is plain HTML/CSS/JS with no bundler, so bare module
// specifiers like "@tauri-apps/api/window" cannot be resolved by the
// webview. `withGlobalTauri: true` in tauri.conf.json exposes the same
// API on window.__TAURI__ instead. Relative imports ("./prefs.js") are
// fine - those the webview resolves on its own.
const { getCurrentWindow } = window.__TAURI__.window;
const { listen } = window.__TAURI__.event;
const { invoke } = window.__TAURI__.core;

import {
  readMicConsent,
  writeMicConsent,
  MIC_CONSENT_GRANTED,
  MIC_CONSENT_DECLINED,
} from "./prefs.js";

// ---------------------------------------------------------------------
// Robo Duck state machine
//
//   idle    -- random ambient loop, no mic involvement
//   active  -- VAD detected sound
//   hmm     -- 5s of silence after active
//   idle    -- +5s more silence from hmm (10s total)
//   excited -- feed gesture (Ctrl+right-click), then back to idle
//   muted   -- you said "not now" to the mic; duck is here but not
//              listening. Click it to be asked again.
//   denied  -- the mic is broken or blocked by Windows; click the duck
//              or right-click the tray to retry
//   hi      -- greeting, played on every summon
//
// No transcription, no recording, no storage: only a live volume level
// read from the mic to drive VAD. Audio never leaves the process.
// ---------------------------------------------------------------------

const SILENCE_TO_HMM_MS = 5000;
const HMM_TO_IDLE_MS = 5000;
const AUTO_HIDE_AFTER_FEED_MS = 10000;
const VAD_VOLUME_THRESHOLD = 0.05; // tune during Phase 2 (flagged as P1 in PRD)
const VAD_POLL_MS = 100;

const HINT_BUBBLE_MS = 4000;
const FEED_BUBBLE_MS = 2500;
const FAREWELL_BUBBLE_MS = 2000;
// Must match the bug-drop animation duration in style.css.
const BUG_DROP_MS = 700;

// --- Sprites -----------------------------------------------------------
// design/duck-animate.gif is the reference for the wave: 18 frames at
// 100ms. The GIF itself is not used - stepping the PNGs lets the wave
// play once on summon and stop, rather than looping forever with no way
// to end it.
const DUCK_IDLE_SRC = "duck.png";
const DUCK_LISTENING_SRC = "duck-listening.png";
const DUCK_CRYING_SRC = "duck-crying.png";
const WAVE_FRAME_MS = 100;
const WAVE_FRAME_COUNT = 18;
const WAVE_DURATION_MS = WAVE_FRAME_MS * WAVE_FRAME_COUNT;

const GREETING_LINE = "hi, any bug encountered?";

// What to say when getUserMedia rejects. Keyed by DOMException.name, so
// "Windows is blocking me" and "there is no mic plugged in" stop looking
// like the same problem to the user.
const MIC_ERROR_LINES = {
  NotAllowedError: "windows won't let me hear you",
  NotFoundError: "i can't find a microphone",
  OverconstrainedError: "i can't find a microphone",
  default: "something went wrong with my ears",
};

const stageEl = document.getElementById("stage");
const duckEl = document.getElementById("duck");
const duckArtEl = document.querySelector(".duck-art");
const bubbleEl = document.getElementById("bubble");
const bugEl = document.getElementById("bug");
const consentEl = document.getElementById("consent");
const consentYesEl = document.getElementById("consent-yes");
const consentNoEl = document.getElementById("consent-no");
const micHelpEl = document.getElementById("mic-help");

const waveFrames = [];
for (let i = 1; i <= WAVE_FRAME_COUNT; i++) waveFrames.push(`duck-wave${i}.png`);

// Preload, so the first wave does not stutter while frames are fetched.
for (const src of [
  ...waveFrames,
  DUCK_IDLE_SRC,
  DUCK_LISTENING_SRC,
  DUCK_CRYING_SRC,
]) {
  const preload = new Image();
  preload.src = src;
}
const appWindow = getCurrentWindow();

let state = "idle";
let silenceTimer = null;
let audioCtx = null;
let analyser = null;
let vadInterval = null;
let mediaStream = null;

let waveTimer = null;
let bubbleTimer = null;

// DOMException.name from the last getUserMedia failure. Decides whether
// the "open mic settings" button is worth offering - it only helps when
// Windows is the thing saying no.
let micErrorName = null;

function stopWave() {
  if (waveTimer) clearInterval(waveTimer);
  waveTimer = null;
}

function playWave() {
  stopWave();
  let frame = 0;
  duckArtEl.src = waveFrames[0];
  waveTimer = setInterval(() => {
    frame += 1;
    if (frame >= WAVE_FRAME_COUNT) {
      stopWave();
      applySprite();
      return;
    }
    duckArtEl.src = waveFrames[frame];
  }, WAVE_FRAME_MS);
}

function applySprite() {
  // The wave owns the sprite while it is running.
  if (waveTimer) return;

  if (state === "active") {
    duckArtEl.src = DUCK_LISTENING_SRC;
  } else if (state === "denied" || state === "muted") {
    duckArtEl.src = DUCK_CRYING_SRC;
  } else {
    duckArtEl.src = DUCK_IDLE_SRC;
  }
}

function setState(next) {
  state = next;
  duckEl.dataset.state = next;
  if (next !== "hi") stopWave();
  applySprite();

  // Offering "open mic settings" for a missing microphone would just send
  // the user somewhere that cannot help them.
  micHelpEl.classList.toggle(
    "hidden",
    !(next === "denied" && micErrorName === "NotAllowedError")
  );
}

function showBubble(text, durationMs) {
  clearBubbleTimer();
  bubbleEl.textContent = text;
  bubbleEl.classList.remove("hidden");
  if (durationMs) {
    bubbleTimer = setTimeout(() => hideBubble(), durationMs);
  }
}

function hideBubble() {
  clearBubbleTimer();
  bubbleEl.classList.add("hidden");
}

function clearBubbleTimer() {
  // Without this, a second bubble inherits the first one's countdown and
  // vanishes early.
  if (bubbleTimer) clearTimeout(bubbleTimer);
  bubbleTimer = null;
}

function clearSilenceTimer() {
  if (silenceTimer) {
    clearTimeout(silenceTimer);
    silenceTimer = null;
  }
}

// --- VAD-driven transitions -------------------------------------------

function onSoundDetected() {
  if (state === "denied" || state === "muted") return;
  if (state === "excited" || state === "hi") return;

  clearSilenceTimer();
  if (state !== "active") setState("active");

  // (Re)start the countdown to "hmm". Any new sound resets it.
  silenceTimer = setTimeout(onSilenceAfterActive, SILENCE_TO_HMM_MS);
}

function onSilenceAfterActive() {
  if (state !== "active") return;
  setState("hmm");
  playSoftHmm();

  // If silence continues for another SILENCE_TO_HMM_MS (10s total),
  // drop back to idle.
  silenceTimer = setTimeout(() => {
    if (state === "hmm") setState("idle");
  }, HMM_TO_IDLE_MS);
}

// Loaded once and cloned per playback, so a farewell quack landing on top
// of a still-playing excited one layers instead of cutting it off.
const quackClip = new Audio("quack.mp3");
quackClip.preload = "auto";

function playQuack(volume) {
  const clip = quackClip.cloneNode();
  clip.volume = volume;
  // The autoplay policy rejects playback with no recent user gesture. The
  // farewell quack fires on a timer, so treat a rejection as "stay quiet"
  // rather than letting it surface as an unhandled rejection.
  clip.play().catch(() => {});
}

function playSoftHmm() {
  // Placeholder: still needs its own soft "hmm" clip - the quack is the
  // wrong sound for a duck that is only thinking.
  console.log('[duck] "hmm~"');
}

function playExcitedQuack() {
  playQuack(1);
}

function playFarewellQuack() {
  // Same clip, softer: the duck is seeing you off, not celebrating.
  playQuack(0.6);
}

// --- Voice Activity Detection (volume-threshold only, no STT) ----------

async function startListening() {
  // Summoning an already-listening duck must not stack a second VAD loop.
  if (vadInterval) return true;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      // Automatic gain control normalizes a quiet room *up*, which fights
      // a fixed volume threshold - the duck ends up "hearing" its own
      // room tone. The other two filters cost CPU for a signal we only
      // reduce to a single RMS number anyway.
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
  } catch (err) {
    micErrorName = err?.name ?? "default";
    console.warn("[duck] microphone unavailable:", micErrorName, err);
    setState("denied");
    showBubble(
      MIC_ERROR_LINES[micErrorName] ?? MIC_ERROR_LINES.default,
      HINT_BUBBLE_MS
    );
    return false;
  }

  micErrorName = null;

  // 16 kHz is plenty for an RMS reading and a third of the samples to
  // chew through. Not every device accepts a forced rate, so fall back
  // rather than losing the mic over a performance tweak.
  try {
    audioCtx = new AudioContext({ sampleRate: 16000, latencyHint: "playback" });
  } catch {
    audioCtx = new AudioContext();
  }

  // The boot sequence runs with no prior user gesture, so the autoplay
  // policy starts the context suspended - the analyser would read pure
  // silence and VAD would never fire.
  if (audioCtx.state === "suspended") await audioCtx.resume();

  const source = audioCtx.createMediaStreamSource(mediaStream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);

  const buffer = new Uint8Array(analyser.frequencyBinCount);

  vadInterval = setInterval(() => {
    analyser.getByteTimeDomainData(buffer);
    // Root-mean-square of the waveform, normalized to ~0-1.
    let sumSquares = 0;
    for (let i = 0; i < buffer.length; i++) {
      const normalized = (buffer[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    const rms = Math.sqrt(sumSquares / buffer.length);

    if (rms > VAD_VOLUME_THRESHOLD) {
      onSoundDetected();
    }
  }, VAD_POLL_MS);

  return true;
}

function stopListening() {
  if (vadInterval) clearInterval(vadInterval);
  if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
  if (audioCtx && audioCtx.state !== "closed") {
    // close() is async and rejects if the context is already closing.
    audioCtx.close().catch(() => {});
  }
  vadInterval = null;
  mediaStream = null;
  analyser = null;
  audioCtx = null;

  // Drop every in-flight timer, otherwise a duck hidden mid-sequence wakes
  // up next time still running the last summon's countdowns.
  clearSilenceTimer();
  clearFeedTimers();
  stopWave();
  hideBubble();

  // "denied" and "muted" describe the mic, not the animation, so releasing
  // the stream must not quietly promote the duck back to idle.
  if (state !== "denied" && state !== "muted") setState("idle");
}

async function retryMicPermission() {
  if (state !== "denied") return;
  const granted = await startListening();
  if (granted) {
    // Play the greeting here too: a user whose mic failed on first launch
    // never reached the boot-time greeting, so this is their only chance
    // to see the feed-gesture hint.
    await playGreetingThenIdle();
  }
}

// --- Microphone consent -------------------------------------------------
// The duck asks for itself. WebView2's prompt renders inside this hidden
// 220x220 undecorated window and Windows shows no prompt for desktop apps
// at all, so without this card the mic would simply open unannounced -
// which is both rude and exactly what gets an app reported as spyware.

function openConsentCard() {
  hideBubble();
  // Shrinks the duck and clears room for the card (see style.css).
  stageEl.classList.add("asking");
  consentEl.classList.remove("hidden");
}

function closeConsentCard() {
  stageEl.classList.remove("asking");
  consentEl.classList.add("hidden");
}

consentYesEl.addEventListener("click", async () => {
  closeConsentCard();
  writeMicConsent(MIC_CONSENT_GRANTED);
  const granted = await startListening();
  if (!granted) return; // startListening() already set the "denied" state
  await playGreetingThenIdle();
});

consentNoEl.addEventListener("click", () => {
  closeConsentCard();
  writeMicConsent(MIC_CONSENT_DECLINED);
  setState("muted");
  showBubble("no worries - tap me if you change your mind", HINT_BUBBLE_MS);
});

micHelpEl.addEventListener("click", () => {
  invoke("open_mic_settings").catch((err) => {
    console.warn("[duck] could not open mic settings:", err);
  });
});

// --- Feed gesture: Ctrl + right-click anywhere above the duck ----------

document.addEventListener("contextmenu", (e) => {
  if (e.ctrlKey) {
    e.preventDefault();
    feed();
  }
});

let feedLandTimer = null;
let feedResetTimer = null;
let farewellTimer = null;
let autoHideTimer = null;

function clearFeedTimers() {
  for (const timer of [
    feedLandTimer,
    feedResetTimer,
    farewellTimer,
    autoHideTimer,
  ]) {
    if (timer) clearTimeout(timer);
  }
  feedLandTimer = feedResetTimer = farewellTimer = autoHideTimer = null;
}

function dropBug() {
  bugEl.classList.remove("dropping");
  // Force a reflow so the animation restarts when the duck is fed again
  // before the previous drop has finished.
  void bugEl.offsetWidth;
  bugEl.classList.add("dropping");
}

function feed() {
  clearSilenceTimer();
  // Feeding again restarts the whole sequence rather than stacking a
  // second farewell and a second auto-hide on top of the first.
  clearFeedTimers();
  dropBug();

  // The duck reacts when the bug actually lands, not the instant the
  // gesture fires - celebrating before catching it looks wrong.
  feedLandTimer = setTimeout(() => {
    setState("excited");
    playExcitedQuack();
    showBubble("good bug, thanks! till next bug", FEED_BUBBLE_MS);

    feedResetTimer = setTimeout(() => {
      if (state === "excited") setState("idle");
    }, FEED_BUBBLE_MS);
  }, BUG_DROP_MS);

  // Auto-hide 10s after the feed event, with a farewell line.
  farewellTimer = setTimeout(() => {
    playFarewellQuack();
    showBubble("call me back if u need me", FAREWELL_BUBBLE_MS);

    autoHideTimer = setTimeout(async () => {
      hideBubble();
      // Hiding from the frontend bypasses the backend's hide_duck(), so
      // release the mic here rather than waiting for a "duck-hidden".
      stopListening();
      await appWindow.hide();
    }, FAREWELL_BUBBLE_MS);
  }, AUTO_HIDE_AFTER_FEED_MS);
}

// --- Clicking the duck: retry a broken mic, or reopen the consent card ---

duckEl.addEventListener("click", () => {
  if (state === "denied") retryMicPermission();
  else if (state === "muted") openConsentCard();
});

// --- Same, triggered from tray right-click (see src-tauri/src/main.rs) --

listen("retry-mic-permission", () => {
  if (state === "muted") openConsentCard();
  else retryMicPermission();
});

// --- Greeting ------------------------------------------------------------
// Plays on every summon: the duck waves, quacks, then asks what you are
// stuck on. The feed hint is separate and only shown once per run.

let hintShown = false;

async function playGreetingThenIdle() {
  setState("hi");
  playWave();
  playQuack(0.85);

  await new Promise((r) => setTimeout(r, WAVE_DURATION_MS));

  // Drop back to idle before the dialogue rather than after it, so the VAD
  // can pick up speech while the bubble is still on screen - the duck is
  // here to listen, and talking over the user would defeat the point.
  setState("idle");
  showBubble(GREETING_LINE, HINT_BUBBLE_MS);

  if (!hintShown) {
    hintShown = true;
    setTimeout(() => {
      showBubble("ctrl + right-click to feed me a bug", HINT_BUBBLE_MS);
    }, HINT_BUBBLE_MS);
  }
}

// --- Summon / dismiss lifecycle -------------------------------------------
// The mic is opened when the duck is summoned, not at boot. The window
// starts hidden, so asking at startup would put the consent card behind an
// invisible window - and an app holding the mic open from login while
// showing nothing is the kind of thing people uninstall.

async function onSummoned() {
  const consent = readMicConsent();

  if (consent === MIC_CONSENT_DECLINED) {
    // Asked and answered. Re-prompting on every summon would be nagging;
    // clicking the duck or right-clicking the tray reopens the card.
    setState("muted");
    return;
  }

  if (consent !== MIC_CONSENT_GRANTED) {
    // Nothing touches getUserMedia before there is an answer - that is
    // the entire point of the card.
    openConsentCard();
    return;
  }

  const granted = await startListening();
  if (!granted) return; // startListening() already set the "denied" state

  await playGreetingThenIdle();
}

listen("duck-shown", onSummoned);
listen("duck-hidden", () => {
  // A card left open would still be sitting there on the next summon,
  // half a conversation out of date.
  closeConsentCard();
  stopListening();
});
