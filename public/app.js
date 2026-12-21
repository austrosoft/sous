// Sous kitchen board. Plain JS, no build step.

const $ = (id) => document.getElementById(id);
const KEY_STORE = "sous.key";
const EYE_STORE = "sous.eye";

let ws;
let state = null;
let clockSkew = 0; // serverNow - Date.now()
let reconnectDelay = 500;
let eye = null; // { stream, name, facing }
let editingTimer = null;

// ---------------------------------------------------------------------------
// Sign in

function takeKeyFromUrl() {
  // The key can be shared as https://host/#k=KEY (e.g. in a QR code). The
  // fragment never reaches the server; we store it and clean the URL.
  const m = /(?:^#|&)k=([^&]+)/.exec(location.hash);
  if (m) {
    localStorage.setItem(KEY_STORE, decodeURIComponent(m[1]));
    history.replaceState(null, "", location.pathname);
  }
}

function loginMessage(text, isError = true) {
  const el = $("login-error");
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.hidden = !text;
}

function key() {
  return localStorage.getItem(KEY_STORE);
}

function showScreen(id) {
  for (const s of ["login", "board", "eye"]) $(s).hidden = s !== id;
}

$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  localStorage.setItem(KEY_STORE, $("login-token").value.trim());
  loginMessage("Checking…", false);
  ws?.close();
  connect();
});

// ---------------------------------------------------------------------------
// Connection

function connect() {
  if (!key()) {
    showScreen("login");
    return;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(key())}`);
  let opened = false;
  ws.onopen = () => {
    opened = true;
    reconnectDelay = 500;
    loginMessage("");
    $("status").classList.add("on");
    if (eye) ws.send(JSON.stringify({ type: "becomeEye", name: eye.name }));
  };
  ws.onmessage = (ev) => handle(JSON.parse(ev.data));
  ws.onclose = (ev) => {
    $("status").classList.remove("on");
    if (ev.code === 4029) {
      showScreen("login");
      loginMessage("Too many wrong keys. Wait 15 minutes and try again.");
      return;
    }
    if (ev.code === 4001) {
      localStorage.removeItem(KEY_STORE);
      loginMessage("That key didn't work. Check SOUS_TOKEN.");
      stopEye(false);
      showScreen("login");
      return;
    }
    $("eye-status").textContent = "Reconnecting…";
    if (!opened && !state) {
      // Never got in: say so instead of leaving the sign-in screen silent.
      showScreen("login");
      loginMessage("Can't reach Sous right now. Retrying…");
    }
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
  };
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  else toast("Not connected");
}

function act(action, args = {}) {
  send({ type: "action", action, ...args });
}

function handle(msg) {
  switch (msg.type) {
    case "state": {
      const prev = state;
      state = msg.board;
      state.cameras = msg.cameras;
      clockSkew = msg.serverNow - Date.now();
      if (!eye) showScreen("board");
      render();
      if (!prev || msg.board.version !== prev.version) chefReact(prev, state);
      break;
    }
    case "capture":
      captureFrame(msg.reqId);
      break;
    case "eye":
      if (eye) {
        eye.name = msg.name;
        localStorage.setItem(EYE_STORE, JSON.stringify({ name: msg.name, facing: eye.facing }));
        $("eye-name").textContent = msg.name;
        $("eye-status").textContent = "Ready";
      }
      break;
    case "error":
      toast(msg.message);
      break;
  }
}

// ---------------------------------------------------------------------------
// Board rendering

const SECTION_NAME = { prep: "Mise en place", cook: "Cook" };

function orderedSteps() {
  if (!state) return [];
  return [...state.steps.filter((s) => s.section === "prep"), ...state.steps.filter((s) => s.section === "cook")];
}

function render() {
  if (!state) return;
  const steps = orderedSteps();
  const remaining = steps.filter((s) => !s.done);
  const current = remaining[0];

  $("recipe-title").textContent = state.title ?? "";
  if (current) {
    const inSection = steps.filter((s) => s.section === current.section);
    const pos = inSection.filter((s) => s.done).length + 1;
    $("progress").textContent = `${SECTION_NAME[current.section]} ${pos}/${inSection.length}`;
  } else {
    $("progress").textContent = steps.length ? `${steps.length}/${steps.length} done` : "";
  }

  const card = $("current");
  card.classList.toggle("empty", !steps.length);
  card.classList.toggle("finished", steps.length > 0 && !current);
  if (current) {
    $("current-section").textContent = SECTION_NAME[current.section];
    $("current-text").textContent = current.text;
    $("current-detail").textContent = current.detail ?? "";
  } else if (steps.length) {
    $("current-section").textContent = "All done";
    $("current-text").textContent = "Time to eat 🍽";
    $("current-detail").textContent = "";
  } else {
    $("current-section").textContent = "";
    $("current-text").textContent = "No recipe yet. Ask Claude to put one on the board.";
    const cams = state.cameras?.length ? `Eyes connected: ${state.cameras.join(", ")}` : "";
    $("current-detail").textContent = cams;
  }

  const next = $("next");
  next.replaceChildren(
    ...remaining.slice(1, 5).map((s) => {
      const li = document.createElement("li");
      li.dataset.id = s.id;
      if (s.section !== current?.section) {
        const sec = document.createElement("span");
        sec.className = "n-section";
        sec.textContent = `Then: ${SECTION_NAME[s.section]}`;
        li.append(sec);
      }
      const t = document.createElement("span");
      t.className = "n-text";
      t.textContent = s.text;
      li.append(t);
      if (s.detail) {
        const d = document.createElement("span");
        d.className = "n-detail";
        d.textContent = s.detail;
        li.append(d);
      }
      return li;
    }),
  );

  $("done-btn").disabled = !current;
  $("done-btn").dataset.step = current?.id ?? "";
  $("undo-btn").disabled = !steps.some((s) => s.done);

  fitCurrent();
  if (!$("steps-sheet").hidden) renderStepsList();
  renderTimers();
}

// Long steps shrink until they fit the card, so nothing needs scrolling.
function fitCurrent() {
  const card = $("current");
  const text = $("current-text");
  const detail = $("current-detail");
  text.style.fontSize = "";
  detail.style.fontSize = "";
  let scale = 1;
  const base = parseFloat(getComputedStyle(text).fontSize);
  const baseDetail = parseFloat(getComputedStyle(detail).fontSize);
  while (card.scrollHeight > card.clientHeight + 1 && scale > 0.4) {
    scale -= 0.05;
    text.style.fontSize = `${base * scale}px`;
    detail.style.fontSize = `${Math.max(16, baseDetail * scale)}px`;
  }
}

window.addEventListener("resize", fitCurrent);
// Timers appearing or the chef's bubble growing also change the card's room.
new ResizeObserver(() => fitCurrent()).observe($("current"));

function renderStepsList() {
  const steps = orderedSteps();
  const current = steps.find((s) => !s.done);
  const list = $("steps-list");
  list.replaceChildren();
  if (!steps.length) {
    list.textContent = "No steps yet.";
    return;
  }
  for (const section of ["prep", "cook"]) {
    const group = steps.filter((s) => s.section === section);
    if (!group.length) continue;
    const h = document.createElement("h3");
    h.textContent = SECTION_NAME[section];
    list.append(h);
    for (const s of group) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `step-row${s.done ? " done" : ""}${s === current ? " current" : ""}`;
      const box = document.createElement("span");
      box.className = "box";
      box.textContent = s.done ? "✓" : "";
      const body = document.createElement("span");
      const t = document.createElement("span");
      t.className = "s-text";
      t.textContent = s.text;
      body.append(t);
      if (s.detail) {
        const d = document.createElement("span");
        d.className = "s-detail";
        d.textContent = s.detail;
        body.append(d);
      }
      row.append(box, body);
      row.addEventListener("click", () => act(s.done ? "reopen" : "done", { step: s.id }));
      list.append(row);
    }
  }
}

// ---------------------------------------------------------------------------
// Timers

function fmt(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${r}` : `${m}:${r}`;
}

function serverNow() {
  return Date.now() + clockSkew;
}

function ringingTimers() {
  if (!state) return [];
  const now = serverNow();
  return state.timers.filter((t) => t.endsAt <= now && !t.dismissed);
}

function renderTimers() {
  if (!state) return;
  const now = serverNow();
  const wrap = $("timers");
  const timers = state.timers.filter((t) => !(t.dismissed && t.endsAt <= now)).sort((a, b) => a.endsAt - b.endsAt);
  // Reuse buttons so taps aren't lost when the countdown redraws.
  const existing = new Map([...wrap.children].map((el) => [el.dataset.id, el]));
  const keep = new Set();
  for (const t of timers) {
    let el = existing.get(t.id);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.className = "timer";
      el.dataset.id = t.id;
      el.innerHTML = '<span class="t-label"></span><span class="t-left"></span><span class="t-bar"></span>';
      el.addEventListener("click", () => onTimerTap(el.dataset.id));
    }
    const left = (t.endsAt - now) / 1000;
    const ringing = left <= 0;
    el.classList.toggle("ringing", ringing);
    el.classList.toggle("soon", !ringing && left <= 60);
    el.querySelector(".t-label").textContent = ringing ? `${t.label} · tap to stop` : t.label;
    el.querySelector(".t-left").textContent = ringing ? "DONE" : fmt(left);
    const frac = t.durationSec > 0 ? Math.min(1, Math.max(0, left / t.durationSec)) : 0;
    el.querySelector(".t-bar").style.transform = `scaleX(${frac})`;
    // Keep sorted order, but only move a tile when needed: re-inserting it
    // would restart its entrance animation on every tick.
    const want = wrap.children[keep.size];
    if (want !== el) wrap.insertBefore(el, want ?? null);
    keep.add(t.id);
  }
  for (const [id, el] of existing) if (!keep.has(id)) el.remove();
  updateAlarm();
  chefWatchAlarms();
}

function onTimerTap(id) {
  const t = state?.timers.find((x) => x.id === id);
  if (!t) return;
  if (t.endsAt <= serverNow()) {
    act("dismissTimer", { timer: id });
    return;
  }
  editingTimer = id;
  $("timer-edit-title").textContent = t.label;
  openSheet("timer-edit");
}

setInterval(renderTimers, 250);

// ---- Alarm sound (Web Audio; needs one tap to unlock on iOS) ----

let audio;
let alarmLoop;

function unlockAudio() {
  if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
  if (audio.state === "suspended") audio.resume();
  if (audio.state !== "suspended") $("sound-hint").hidden = true;
}

function beep(at, freq) {
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = "square";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.0001, at);
  gain.gain.exponentialRampToValueAtTime(0.5, at + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.18);
  osc.connect(gain).connect(audio.destination);
  osc.start(at);
  osc.stop(at + 0.2);
}

function chime() {
  if (!audio || audio.state !== "running") return;
  const t = audio.currentTime;
  [0, 0.25, 0.5].forEach((d) => beep(t + d, 1320));
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
}

function updateAlarm() {
  const ringing = ringingTimers().length > 0 && !eye;
  if (ringing && !alarmLoop) {
    chime();
    alarmLoop = setInterval(chime, 1500);
  } else if (!ringing && alarmLoop) {
    clearInterval(alarmLoop);
    alarmLoop = null;
  }
}

document.addEventListener("pointerdown", unlockAudio, { capture: true });
$("sound-hint").hidden = false;


// ---------------------------------------------------------------------------
// The sous chef: an animated character that reacts to what happens on the
// board and "writes" new steps in, so the board feels like someone is with you.

const MOODS = ["idle", "happy", "writing", "alarm"];
let moodTimer;
let typeTimer;
let quietTimer;
let ringingSeen = new Set();

function setMood(mood, ms = 0) {
  const chef = $("chef");
  for (const m of MOODS) chef.classList.toggle(m, m === mood);
  clearTimeout(moodTimer);
  if (ms) moodTimer = setTimeout(() => setMood(ringingTimers().length ? "alarm" : "idle"), ms);
}

/** Type text into an element character by character. */
function typeInto(el, text, cps = 40, done) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    el.textContent = text;
    done?.();
    return () => {};
  }
  let i = 0;
  el.textContent = "";
  el.classList.add("typing");
  const timer = setInterval(() => {
    i += 1;
    el.textContent = text.slice(0, i);
    if (i >= text.length) {
      clearInterval(timer);
      el.classList.remove("typing");
      done?.();
    }
  }, 1000 / cps);
  return () => {
    clearInterval(timer);
    el.classList.remove("typing");
    el.textContent = text;
  };
}

let stopBubbleTyping = () => {};
function say(text, { mood = "idle", ms = 2600, alarm = false } = {}) {
  const bubble = $("bubble");
  bubble.hidden = false;
  bubble.classList.toggle("alarm", alarm);
  bubble.classList.remove("quiet");
  // Restart the pop animation.
  bubble.style.animation = "none";
  void bubble.offsetWidth;
  bubble.style.animation = "";
  stopBubbleTyping();
  $("chef").classList.add("talking");
  stopBubbleTyping = typeInto($("bubble-text"), text, 45, () => $("chef").classList.remove("talking"));
  setMood(mood, mood === "alarm" ? 0 : ms);
  clearTimeout(quietTimer);
  if (!alarm) quietTimer = setTimeout(() => bubble.classList.add("quiet"), 15000);
}

const PRAISE = ["Nice one!", "Lovely.", "Done and dusted.", "Looking good.", "Great work.", "Ticked off."];
const pick = (xs) => xs[Math.floor(Math.random() * xs.length)];

function typeCurrent() {
  const el = $("current-text");
  const text = el.textContent;
  clearTimeout(typeTimer);
  typeInto(el, text, 35);
}

function chefReact(prev, next) {
  const steps = orderedSteps();
  const current = steps.find((s) => !s.done);
  const card = $("current");

  if (!prev) {
    if (next.note && Date.now() - next.note.at < 120_000) say(next.note.text);
    else if (!steps.length) say("Hi! Ask Claude for a recipe and I'll write it up here.");
    else if (current) say(`Welcome back. We're on: ${current.text}`);
    else say("All done. Enjoy your meal!", { mood: "happy" });
    for (const t of ringingTimers()) ringingSeen.add(t.id);
    return;
  }

  const before = new Map(prev.steps.map((s) => [s.id, s]));
  const after = new Map(next.steps.map((s) => [s.id, s]));
  const added = steps.filter((s) => !before.has(s.id));
  const removed = prev.steps.filter((s) => !after.has(s.id));
  const ticked = steps.filter((s) => s.done && before.get(s.id) && !before.get(s.id).done);
  const reopened = steps.filter((s) => !s.done && before.get(s.id)?.done);
  const edited = steps.filter((s) => {
    const b = before.get(s.id);
    return b && (b.text !== s.text || b.detail !== s.detail);
  });
  const newTimers = next.timers.filter((t) => !prev.timers.some((p) => p.id === t.id));
  const newNote = next.note && next.note.at !== prev.note?.at;
  const prevCurrent = prev.steps.find((s) => s.id === prevCurrentId(prev));

  // A whole new recipe.
  if (steps.length && added.length === steps.length) {
    say(`Let's make ${next.title ?? "this"}! ${steps.length} steps, mise en place first.`, { mood: "writing", ms: 3000 });
    animateCurrent(true);
    markNew(added);
    return;
  }
  if (!steps.length && prev.steps.length) {
    say("Board's clear. What are we cooking next?");
    return;
  }

  if (ticked.length) {
    const leftOver = steps.filter((s) => !s.done).length;
    if (prevCurrent && ticked.some((s) => s.id === prevCurrent.id)) {
      card.classList.remove("ticked", "enter");
      void card.offsetWidth;
      card.classList.add("ticked", "enter");
      setTimeout(() => card.classList.remove("ticked", "enter"), 1200);
    }
    if (!current) say("That's everything. Enjoy your meal! 🍽", { mood: "happy", ms: 4000 });
    else if (leftOver <= 2) say(`${pick(PRAISE)} Nearly there, ${leftOver} to go.`, { mood: "happy" });
    else say(`${pick(PRAISE)} Next up: ${current.text}`, { mood: "happy" });
  } else if (reopened.length) {
    say(`No problem, back to: ${reopened[0].text}`);
    animateCurrent(false);
  } else if (added.length) {
    say(added.length === 1 ? `Added a step: ${added[0].text}` : `Added ${added.length} steps.`, { mood: "writing", ms: 2800 });
    if (added.some((s) => s.id === current?.id)) animateCurrent(true);
    markNew(added);
  } else if (removed.length) {
    say(`Took off: ${removed[0].text}`, { mood: "writing" });
  } else if (edited.length) {
    say(`Updated: ${edited[0].text}`, { mood: "writing" });
    if (edited.some((s) => s.id === current?.id)) animateCurrent(true);
  }

  if (newTimers.length) {
    const t = newTimers[0];
    say(`Timer on: ${t.label}, ${fmt(t.durationSec)}. I'll shout when it's done.`);
  }
  if (newNote) say(next.note.text, { ms: 3000 });
}

function prevCurrentId(board) {
  const ordered = [...board.steps.filter((s) => s.section === "prep"), ...board.steps.filter((s) => s.section === "cook")];
  return ordered.find((s) => !s.done)?.id;
}

function animateCurrent(type) {
  const card = $("current");
  card.classList.remove("enter");
  void card.offsetWidth;
  card.classList.add("enter");
  setTimeout(() => card.classList.remove("enter"), 600);
  if (type) typeCurrent();
}

function markNew(added) {
  const ids = new Set(added.map((s) => s.id));
  for (const li of $("next").children) {
    if (!ids.has(li.dataset.id)) continue;
    li.classList.add("new");
    const t = li.querySelector(".n-text");
    if (t) typeInto(t, t.textContent, 40);
    setTimeout(() => li.classList.remove("new"), 2300);
  }
}

function chefWatchAlarms() {
  const ringing = ringingTimers();
  const fresh = ringing.filter((t) => !ringingSeen.has(t.id));
  for (const t of fresh) ringingSeen.add(t.id);
  ringingSeen = new Set([...ringingSeen].filter((id) => ringing.some((t) => t.id === id)));
  if (fresh.length) {
    say(`${fresh[0].label} is done! Tap the timer to stop it.`, { mood: "alarm", alarm: true });
  } else if (!ringing.length && $("chef").classList.contains("alarm")) {
    setMood("idle");
    $("bubble").classList.remove("alarm");
    $("bubble").classList.add("quiet");
  }
}

// ---------------------------------------------------------------------------
// Sheets

function openSheet(id) {
  for (const s of document.querySelectorAll(".sheet")) s.hidden = s.id !== id;
  $("sheet-backdrop").hidden = false;
  if (id === "steps-sheet") renderStepsList();
  if (id === "eye-sheet") {
    const cams = state?.cameras ?? [];
    $("eye-cams").textContent = cams.length ? `Already connected: ${cams.join(", ")}` : "";
  }
}

function closeSheets() {
  for (const s of document.querySelectorAll(".sheet")) s.hidden = true;
  $("sheet-backdrop").hidden = true;
  editingTimer = null;
}

$("sheet-backdrop").addEventListener("click", closeSheets);
for (const b of document.querySelectorAll("[data-close]")) b.addEventListener("click", closeSheets);

$("done-btn").addEventListener("click", (e) => {
  const step = e.currentTarget.dataset.step;
  if (step) act("done", { step });
});
$("undo-btn").addEventListener("click", () => act("undo"));
$("all-btn").addEventListener("click", () => openSheet("steps-sheet"));
$("timer-btn").addEventListener("click", () => {
  $("timer-label").value = "";
  $("timer-min").value = "";
  openSheet("timer-sheet");
});
$("eye-btn").addEventListener("click", () => openSheet("eye-sheet"));

function startTimer(minutes) {
  const seconds = Math.round(minutes * 60);
  if (!(seconds >= 1)) return;
  const label = $("timer-label").value.trim() || `${minutes} min`;
  act("addTimer", { label, seconds });
  closeSheets();
}

for (const b of document.querySelectorAll("[data-min]")) {
  b.addEventListener("click", () => startTimer(Number(b.dataset.min)));
}
$("timer-custom").addEventListener("submit", (e) => {
  e.preventDefault();
  startTimer(Number($("timer-min").value));
});
for (const b of document.querySelectorAll("[data-adj]")) {
  b.addEventListener("click", () => {
    if (editingTimer) act("adjustTimer", { timer: editingTimer, seconds: Number(b.dataset.adj) });
  });
}
$("timer-cancel").addEventListener("click", () => {
  if (editingTimer) act("cancelTimer", { timer: editingTimer });
  closeSheets();
});

// ---------------------------------------------------------------------------
// Eye mode: this device becomes a camera Claude can look through.

let wakeLock;

async function keepAwake() {
  try {
    wakeLock = await navigator.wakeLock?.request("screen");
  } catch {
    // Not supported or denied; the user may need to turn off auto-lock.
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && eye) keepAwake();
});

async function startEye(name, facing = "environment") {
  closeSheets();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1440 } },
      audio: false,
    });
  } catch (err) {
    toast(`Camera unavailable: ${err.message || err.name}`);
    localStorage.removeItem(EYE_STORE);
    return;
  }
  eye?.stream.getTracks().forEach((t) => t.stop());
  eye = { stream, name, facing };
  const video = $("eye-video");
  video.srcObject = stream;
  await video.play().catch(() => {});
  $("eye-name").textContent = name || "Connecting…";
  $("eye-status").textContent = "Connecting…";
  showScreen("eye");
  updateAlarm();
  keepAwake();
  localStorage.setItem(EYE_STORE, JSON.stringify({ name, facing }));
  // If the socket isn't open yet, onopen registers the eye.
  if (ws?.readyState === WebSocket.OPEN) send({ type: "becomeEye", name });
}

function stopEye(notify = true) {
  if (!eye) return;
  eye.stream.getTracks().forEach((t) => t.stop());
  eye = null;
  localStorage.removeItem(EYE_STORE);
  wakeLock?.release?.();
  if (notify) send({ type: "stopEye" });
  showScreen("board");
  render();
}

function captureFrame(reqId) {
  const video = $("eye-video");
  if (!eye || !video.videoWidth) {
    send({ type: "frame", reqId, error: "camera not ready" });
    return;
  }
  // Claude sees up to ~1568px on the long edge; larger only costs bandwidth.
  const scale = Math.min(1, 1568 / Math.max(video.videoWidth, video.videoHeight));
  const w = Math.round(video.videoWidth * scale);
  const h = Math.round(video.videoHeight * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.getContext("2d").drawImage(video, 0, 0, w, h);
  const data = canvas.toDataURL("image/jpeg", 0.85);
  send({ type: "frame", reqId, data, width: w, height: h });
  const flash = $("eye-flash");
  flash.classList.add("on");
  $("eye-status").textContent = `Claude looked at ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  setTimeout(() => flash.classList.remove("on"), 400);
}

$("eye-form").addEventListener("submit", (e) => {
  e.preventDefault();
  unlockAudio();
  startEye($("eye-name-input").value.trim());
});
$("eye-stop").addEventListener("click", () => stopEye());
$("eye-flip").addEventListener("click", () => {
  if (eye) startEye(eye.name, eye.facing === "environment" ? "user" : "environment");
});
$("eye-rename").addEventListener("click", () => {
  const name = prompt("Name this eye", eye?.name ?? "");
  if (name?.trim()) send({ type: "renameEye", name: name.trim() });
});

// ---------------------------------------------------------------------------

let toastTimer;
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3500);
}

takeKeyFromUrl();
connect();
const savedEye = localStorage.getItem(EYE_STORE);
if (savedEye && key()) {
  // Resume as an eye after a reload.
  try {
    const { name, facing } = JSON.parse(savedEye);
    startEye(name, facing);
  } catch {
    localStorage.removeItem(EYE_STORE);
  }
}
