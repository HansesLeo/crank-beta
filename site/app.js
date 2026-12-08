import {
  connectTrainer, demoTrainer, setPower, REQUEST_CONTROL, START, STOP_OR_PAUSE, STOP, PAUSE, BLUETOOTH_UNAVAILABLE
} from "./trainer.js?v=5";
import { createVirtualShift } from "./virtual-shift.js?v=8";
import { createWorkoutEditor } from "./workout-editor.js?v=5";
import { MAX_TARGET_WATTS, readWorkoutFile, resolveWorkout, validFtp, validateWorkout } from "./workouts.js?v=5";

const $ = id => document.getElementById(id);
const ZONE_CEILINGS = [55, 75, 90, 105, 120];
const ZONES = [
  ["Recovery", "#2e5a45"], ["Endurance", "#3f7a5c"], ["Tempo", "#5aa57d"],
  ["Threshold", "#86cfa4"], ["VO₂max", "#c6f0d6"], ["Anaerobic", "#e8faef"]
];
const DISPLAY_WINDOW_MS = 3000;
const MAX_READING_AGE_MS = 3000;
const WORKOUT_STORAGE_PREFIX = "crank.workout.v1:";
const COACH_COLLECTION = "coach";
const samples = { power: [], cadence: [] };
const modeButtons = $("trainer-mode").querySelectorAll("button[data-mode]");
const zoneInputs = ZONE_CEILINGS.map((_, index) => {
  const label = document.createElement("label");
  label.textContent = `Z${index + 1} max`;
  const input = document.createElement("input");
  Object.assign(input, { type: "number", min: "0", step: "1", inputMode: "numeric" });
  label.append(input);
  $("zone-inputs").append(label);
  input.addEventListener("input", updateSetup);
  return input;
});

let collections = {};
const savedWorkouts = loadSavedWorkouts();
let imported = null;
let pendingImport = 0;
let editorOpener = null;
let plan = null;
let trainer = null;
let connecting = false;
let shiftState = { connected: false, demo: false, busy: false };
let ride = null;
let wakeLock = null;
let lastFtp = null;
let chartKey = "";
let chartedIntervals = null;

function usableFtp() {
  return validFtp($("ftp").valueAsNumber);
}

function zoneLimits(ftp) {
  return ZONE_CEILINGS.map(percent => Math.floor(ftp * percent / 100));
}

function resetZones() {
  const ftp = usableFtp();
  if (ftp) zoneLimits(ftp).forEach((watts, index) => { zoneInputs[index].value = watts; });
}

function readZones() {
  if (!usableFtp()) return null;
  const limits = zoneInputs.map(input => input.valueAsNumber);
  const valid = limits.every((value, index) =>
    Number.isSafeInteger(value) && value >= 0 && (index === 0 || value > limits[index - 1])
  );
  return valid ? limits : null;
}

function powerZone(watts, limits) {
  if (!limits) return null;
  const index = limits.findIndex(limit => watts <= limit);
  return index === -1 ? 6 : index + 1;
}

function describeZone(zone) {
  return zone ? `Z${zone} · ${ZONES[zone - 1][0]}` : "FTP not set";
}

function selectedWorkout() {
  if (imported) return imported;
  const saved = savedWorkouts.get($("saved-workout").value);
  if (saved) return saved;
  return collections[$("collection").value]?.find(item => item.name === $("preset").value) ?? null;
}

function loadSavedWorkouts() {
  const workouts = new Map();
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(WORKOUT_STORAGE_PREFIX)) continue;
      try {
        workouts.set(key.slice(WORKOUT_STORAGE_PREFIX.length), validateWorkout(JSON.parse(localStorage.getItem(key))));
      } catch {
        // An unreadable entry should not prevent the other workouts from loading.
      }
    }
  } catch {
    // Storage can be unavailable in a restricted browser session.
  }
  return workouts;
}

function populateSavedWorkouts() {
  const options = [...savedWorkouts].sort((a, b) => a[1].name.localeCompare(b[1].name));
  const prompt = options.length ? "Select a saved workout" : "No saved workouts yet";
  $("saved-workout").replaceChildren(new Option(prompt, ""), ...options.map(([id, workout]) => new Option(workout.name, id)));
  $("saved-workout").disabled = !options.length;
}

function populatePresets() {
  const options = collections[$("collection").value] || [];
  const prompt = $("collection").value === COACH_COLLECTION && !options.length
    ? "No approved workouts yet" : "Select a workout";
  $("preset").replaceChildren(new Option(prompt, ""), ...options.map(item => new Option(item.name)));
}

function describeWorkout(workout) {
  const duration = workout.intervals.reduce((total, interval) => total + interval.seconds, 0);
  const powers = workout.intervals.map(interval => interval.watts ?? interval.percent);
  const unit = workout.relative ? "% FTP" : "W";
  const targets = workout.mixedUnits ? "Watts and % FTP" : `${Math.min(...powers)}–${Math.max(...powers)} ${unit}`;
  return `${workout.name} · ${formatTime(duration)} · ${targets}`;
}

function exceedsTrainerPower(workout) {
  return workout?.intervals.some(interval => interval.watts > MAX_TARGET_WATTS);
}

function updateTrainerControls() {
  const mode = $("virtual-shift").hidden ? "workouts" : "shift";
  const activeTrainer = mode === "shift" ? shiftState : trainer;
  const busy = connecting || shiftState.busy;
  $("connect").textContent = activeTrainer?.connected && !activeTrainer.demo ? "Disconnect" : "Connect trainer";
  $("connect").disabled = busy;
  $("demo").disabled = busy || Boolean(activeTrainer?.demo);
  for (const button of modeButtons) {
    const active = button.dataset.mode === mode;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("secondary", !active);
    button.disabled = busy;
  }
}

function updateSetup() {
  const ftp = usableFtp();
  if (ftp !== lastFtp) {
    lastFtp = ftp;
    resetZones();
  }
  const limits = readZones();
  $("zone-settings").hidden = !ftp;
  $("zone-hint").textContent = limits ? `Z6 starts at ${limits.at(-1) + 1} W` : "Enter increasing whole-watt ceilings.";
  const invalidFtp = ($("ftp").value !== "" || $("ftp").validity.badInput) && !ftp;
  $("ftp").setAttribute("aria-invalid", String(invalidFtp));
  plan = resolveWorkout(selectedWorkout(), ftp);
  const exceedsTarget = exceedsTrainerPower(plan);
  let summary = plan ? describeWorkout(plan) : "Choose a workout to preview.";
  if (plan?.relative) summary += " · Enter FTP to start.";
  if (invalidFtp) summary = "Enter a positive whole number for FTP.";
  if (exceedsTarget) summary = "FTP is too high for this workout’s target watts.";
  $("plan-summary").textContent = summary;
  if (!ride && $("workout-editor").hidden) {
    $("empty-chart").textContent = "Select, create, or import a workout to preview the intervals.";
    drawTimeline(plan, limits);
  }
  $("edit-workout").disabled = !plan;
  $("edit-workout").textContent = $("saved-workout").value ? "Edit workout" : "Edit a copy";
  updateTrainerControls();
  $("start").disabled = connecting || !trainer?.connected || !plan || plan.relative ||
    invalidFtp || Boolean(ftp && !limits) || Boolean(exceedsTarget);
}

function formatTime(seconds) {
  const rounded = Math.max(0, Math.ceil(seconds));
  return `${String(Math.floor(rounded / 60)).padStart(2, "0")}:${String(rounded % 60).padStart(2, "0")}`;
}

function drawTimeline(workout, limits, active = -1, position = null, targets = null) {
  $("chart").hidden = !workout;
  $("empty-chart").hidden = Boolean(workout);
  if (!workout) {
    $("legend").replaceChildren();
    chartKey = "";
    return;
  }
  const intervals = workout.intervals;
  const total = intervals.reduce((sum, interval) => sum + interval.seconds, 0);
  const powers = targets || intervals.map(interval => interval.watts ?? interval.percent);
  if (workout.relative) limits = workout.mixedUnits ? null : zoneLimits(100);
  const key = JSON.stringify([workout.name, intervals, powers, limits, active, workout.relative]);
  if (key !== chartKey) {
    if (intervals !== chartedIntervals) {
      $("interval-detail").textContent = "Select an interval for details.";
      chartedIntervals = intervals;
    }
    chartKey = key;
    $("legend").replaceChildren(...(limits ? ZONES.map(([, color], index) => {
      const key = document.createElement("span");
      key.className = "zone-key";
      const dot = document.createElement("i");
      dot.style.backgroundColor = color;
      key.append(dot, `Z${index + 1}`);
      return key;
    }) : []));
    const peak = Math.max(1, ...powers);
    $("blocks").replaceChildren(...intervals.map((interval, index) => {
      const target = powers[index];
      const unit = interval.watts === null ? "% FTP" : "W";
      const zone = powerZone(target, limits);
      let description = `Interval ${index + 1} · ${formatTime(interval.seconds)} · ${target} ${unit}`;
      if (interval.cadence !== null) description += ` · ${interval.cadence} rpm`;
      const block = document.createElement("button");
      block.type = "button";
      block.className = `block${index === active ? " current" : index < active ? " past" : ""}`;
      block.style.flexGrow = interval.seconds;
      block.style.height = workout.mixedUnits ? "65%" : `${Math.max(18, target / peak * 100)}%`;
      block.style.backgroundColor = zone ? ZONES[zone - 1][1] : "#587a68";
      block.title = description;
      block.setAttribute("aria-label", description);
      block.addEventListener("click", () => { $("interval-detail").textContent = description; });
      return block;
    }));
    $("axis").replaceChildren(...[0, .25, .5, .75, 1].map(fraction => {
      const tick = document.createElement("span");
      tick.textContent = `${formatTime(total * fraction).replace(/^0(?=\d:)/, "")}${fraction === 1 ? " min" : ""}`;
      return tick;
    }));
  }
  $("playhead").hidden = position === null;
  if (position !== null) $("playhead").style.left = `clamp(0px, ${position / total * 100}%, calc(100% - 3px))`;
}

function onSample(data) {
  const now = performance.now();
  const activeRide = ride?.running && !ride.paused && !ride.pauseRequested && !ride.stopRequested ? ride : null;
  if (ride?.running) recordRideTime(ride, now);
  for (const field of Object.keys(samples)) {
    if (Number.isFinite(data[field])) {
      const sample = { time: now, value: data[field] };
      samples[field].push(sample);
      if (activeRide) activeRide.stats.metrics[field].latest = sample;
    }
    trimSamples(field, now);
  }
  if (ride?.running) renderLiveMetrics(ride);
}

function recordRideTime(state, now) {
  const { stats, limits } = state;
  if (stats.until === null) return;
  const end = Math.min(now, stats.until);
  for (const [field, metric] of Object.entries(stats.metrics)) {
    if (!metric.latest) continue;
    const { value, time } = metric.latest;
    // Hold each raw reading until the next packet or until the reading goes stale.
    const seconds = Math.max(0, Math.min(end, time + MAX_READING_AGE_MS) - stats.since) / 1000;
    metric.seconds += seconds;
    metric.weightedTotal += value * seconds;
    if (field === "power" && limits) stats.zoneSeconds[powerZone(value, limits) - 1] += seconds;
  }
  stats.since = end;
}

function trimSamples(field, now) {
  const values = samples[field];
  const cutoff = now - DISPLAY_WINDOW_MS;
  while (values[0]?.time <= cutoff) values.shift();
}

function liveValue(field) {
  trimSamples(field, performance.now());
  const values = samples[field];
  return values.length ? values.reduce((sum, sample) => sum + sample.value, 0) / values.length : null;
}

function disconnect() {
  const oldTrainer = trainer;
  trainer = null;
  oldTrainer?.disconnect();
  samples.power.length = samples.cadence.length = 0;
}

async function connect() {
  if (trainer?.connected && !trainer.demo) {
    disconnect();
    $("connection-status").textContent = "Trainer disconnected.";
    updateSetup();
    return;
  }
  disconnect();
  connecting = true;
  $("connection-status").textContent = "Select your trainer in Chrome’s Bluetooth picker.";
  updateSetup();
  try {
    trainer = await connectTrainer(onSample, disconnected => {
      if (trainer !== disconnected) return;
      trainer = null;
      samples.power.length = samples.cadence.length = 0;
      $("connection-status").textContent = "Trainer disconnected.";
      if (!ride) updateSetup();
    });
    $("connection-status").textContent = `Connected to ${trainer.name}.`;
  } catch (error) {
    $("connection-status").textContent = error.name === "NotFoundError" ?
      "No trainer selected. Wake your trainer and try again." : error.message;
  } finally {
    connecting = false;
    updateSetup();
  }
}

function clampPower(watts) {
  return Math.max(0, Math.min(MAX_TARGET_WATTS, watts));
}

function showMetric(field, value, target) {
  const power = field === "power";
  $(power ? "watts" : "rpm").textContent = value === null ? "–" : Math.round(value);
  $(power ? "target-watts" : "target-rpm").textContent = target === null ? "" : `/${target}`;
  if (!power) $("cadence-track").hidden = target === null;
  const badge = $(`${field}-delta`);
  const bar = $(`${field}-bar`);
  badge.hidden = value === null || target === null;
  if (badge.hidden) {
    bar.style.width = "0";
    return;
  }
  const delta = Math.round(value - target);
  const warning = Math.abs(value - target) > target * .05;
  badge.textContent = `${delta === 0 ? "±" : delta > 0 ? "+" : "−"}${Math.abs(delta)} ${power ? "W" : "rpm"}`;
  badge.classList.toggle("warn", warning);
  bar.style.backgroundColor = warning ? "var(--amber)" : "var(--mint)";
  bar.style.width = `${target ? Math.max(0, Math.min(1, value / target)) * 100 : 0}%`;
}

function renderLiveMetrics(state) {
  const interval = state.workout.intervals[state.index];
  showMetric("power", liveValue("power"), clampPower(interval.watts + state.offset));
  showMetric("cadence", liveValue("cadence"), interval.cadence);
}

function renderRide(state) {
  const { workout, limits, index, remaining, elapsed, paused, offset } = state;
  const current = workout.intervals[index];
  const remainingPlan = workout.intervals.slice(index + 1);
  const target = clampPower(current.watts + offset);
  const zone = powerZone(target, limits);
  const totalRemaining = remaining + remainingPlan.reduce((sum, interval) => sum + interval.seconds, 0);
  const position = workout.intervals.slice(0, index + 1).reduce((sum, interval) => sum + interval.seconds, 0) - remaining;
  const next = remainingPlan[0];
  $("zone").textContent = describeZone(zone);
  $("interval").textContent = `Interval ${index + 1} of ${workout.intervals.length}`;
  $("countdown").textContent = formatTime(remaining);
  $("elapsed").textContent = formatTime(Math.floor(elapsed));
  $("remaining").textContent = formatTime(totalRemaining);
  $("interval-bar").style.width = `${(1 - remaining / current.seconds) * 100}%`;
  $("interval-bar").style.backgroundColor = zone ? ZONES[zone - 1][1] : "var(--mint)";
  $("next").textContent = next ? `Up next · ${clampPower(next.watts + (state.carry ? offset : 0))} W · ${formatTime(next.seconds)}` : "";
  $("pause").textContent = paused ? (state.started ? "Resume" : "Start") : "Pause";
  renderLiveMetrics(state);
  drawTimeline(workout, limits, index, position, workout.intervals.map((interval, step) =>
    state.riddenTargets[step] ?? clampPower(interval.watts + (step === index || state.carry ? offset : 0))
  ));
}

function showRideSummary(state) {
  const { elapsed, limits, stats } = state;
  for (const [field, metric] of Object.entries(stats.metrics)) {
    $(`average-${field}`).textContent = metric.seconds ? Math.round(metric.weightedTotal / metric.seconds) : "—";
  }
  $("summary-title").textContent = elapsed > 0 ? "What a Crank this was!" : "Workout complete";
  $("summary-message").textContent = elapsed > 0
    ? `Recover and see you for the next Crank! Active time was ${formatTime(Math.round(elapsed))}.`
    : "There was no active riding time to summarize.";

  const showZones = Boolean(limits && stats.metrics.power.seconds);
  $("summary-zone-chart").hidden = !showZones;
  $("summary-zone-note").textContent = !limits ? "Set FTP before a workout to see your time in each zone." :
    !showZones ? "No measured power was recorded for this workout." : "Based on measured power during active riding time.";
  if (showZones) renderZoneSummary(stats, elapsed);
  $("ride-live").hidden = $("timeline").hidden = true;
  $("ride-summary").hidden = false;
  window.scrollTo(0, 0);
  $("summary-title").focus({ preventScroll: true });
}

function renderZoneSummary(stats, elapsed) {
  const zones = ZONES.map(([name, color], index) => ({
    name: `Z${index + 1} ${name}`, color, seconds: stats.zoneSeconds[index]
  }));
  const missing = Math.max(0, elapsed - stats.metrics.power.seconds);
  if (missing > 0.001) zones.push({ name: "No power reading", color: "#70837a", seconds: missing });
  const total = zones.reduce((sum, zone) => sum + zone.seconds, 0);
  const slices = [];
  let covered = 0;
  $("summary-zones").replaceChildren(...zones.map(({ name, color, seconds }) => {
    const share = seconds / total * 100;
    if (share > 0) {
      slices.push(`${color} ${covered}% ${Math.min(100, covered + share)}%`);
      covered += share;
    }
    const row = document.createElement("li");
    const label = document.createElement("span");
    label.className = "zone-key";
    const swatch = document.createElement("i");
    swatch.style.backgroundColor = color;
    label.append(swatch, name);
    const duration = document.createElement("span");
    duration.textContent = formatTime(Math.round(seconds));
    const percentage = document.createElement("span");
    percentage.className = "zone-share";
    percentage.textContent = `${share.toFixed(1)}%`;
    row.append(label, duration, percentage);
    return row;
  }));
  $("zone-pie").style.backgroundImage = `conic-gradient(${slices.join(", ")})`;
}

async function keepScreenAwake() {
  if (ride?.running && document.visibilityState === "visible" && !wakeLock) {
    const currentRide = ride;
    const lock = await navigator.wakeLock?.request("screen").catch(() => null);
    if (ride !== currentRide || !ride.running) {
      await lock?.release().catch(() => {});
      return;
    }
    wakeLock = lock;
    lock?.addEventListener("release", () => { if (wakeLock === lock) wakeLock = null; });
  }
}

function waitForRideTick(state, delay) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, delay);
    function finish() {
      clearTimeout(timer);
      state.wake = null;
      resolve();
    }
    state.wake = finish;
  });
}

async function applyTarget(connection, watts) {
  const startedAt = performance.now();
  const pending = setTimeout(() => { $("ride-status").textContent = `Applying ${watts} W…`; }, 250);
  try {
    await setPower(connection, watts);
    const elapsed = Math.round(performance.now() - startedAt);
    $("target-watts").title = `Trainer confirmed ${watts} W in ${elapsed} ms.`;
  } finally {
    clearTimeout(pending);
  }
}

async function runRide(state, connection) {
  let controlled = false;
  let completed = false;
  let result = "";
  try {
    for (let index = 0; index < state.workout.intervals.length && !state.stopRequested; index++) {
      state.index = index;
      if (index && !state.carry) state.offset = 0;
      const interval = state.workout.intervals[index];
      state.remaining = interval.seconds;
      renderRide(state);
      let sentPower = null;
      while (state.remaining > 0 && !state.stopRequested) {
        if (!connection.connected) throw new Error("The trainer disconnected.");
        if (state.pauseRequested !== state.paused) {
          const pause = state.pauseRequested;
          if (!pause && !controlled) {
            await connection.command(REQUEST_CONTROL);
            controlled = true;
            if (state.stopRequested || state.pauseRequested) continue;
          }
          await connection.command(pause ? STOP_OR_PAUSE : START, pause ? [PAUSE] : []);
          state.paused = pause;
          if (pause) {
            for (const metric of Object.values(state.stats.metrics)) metric.latest = null;
          } else {
            state.started = true;
          }
          sentPower = null;
          if (state.stopRequested || state.pauseRequested !== state.paused) continue;
        }
        if (state.skipRequested) {
          state.skipRequested = false;
          break;
        }
        const target = clampPower(interval.watts + state.offset);
        if (!state.paused && target !== sentPower && !state.stopRequested) {
          await applyTarget(connection, target);
          sentPower = target;
          state.riddenTargets[index] = target;
        }
        if (state.stopRequested) break;
        $("ride-status").textContent = !state.started ? "Ready to start." :
          state.paused ? "Paused." : connection.demo ? "Demo mode" : "";
        renderRide(state);
        if (state.skipRequested || state.pauseRequested !== state.paused ||
            (!state.paused && sentPower !== clampPower(interval.watts + state.offset))) continue;
        const tick = performance.now();
        const duration = Math.min(100, state.remaining * 1000);
        if (!state.paused) {
          state.stats.since = tick;
          state.stats.until = tick + state.remaining * 1000;
        }
        await waitForRideTick(state, state.paused ? 100 : duration);
        if (!state.paused) {
          const now = performance.now();
          recordRideTime(state, now);
          state.stats.until = null;
          const seconds = Math.min(state.remaining, (now - tick) / 1000);
          state.remaining -= seconds;
          state.elapsed += seconds;
        }
      }
    }
    completed = !state.stopRequested;
    if (completed) state.remaining = 0;
    result = completed ? "Workout complete." : "Workout stopped.";
  } catch (error) {
    result = error.message;
  } finally {
    if (controlled && connection.connected) {
      try {
        await connection.command(STOP_OR_PAUSE, [STOP]);
      } catch (error) {
        completed = false;
        result = `Could not confirm that the trainer stopped: ${error.message}`;
        disconnect();
      }
    }
    state.running = false;
    if ($("end-dialog").open) $("end-dialog").close();
    await wakeLock?.release().catch(() => {});
    wakeLock = null;
    renderRide(state);
    $("ride-status").textContent = result;
    $("ride-controls").hidden = true;
    $("plus").disabled = $("minus").disabled = true;
    $("back").hidden = false;
    if (completed) showRideSummary(state);
  }
}

function startWorkout() {
  if (ride || !$("virtual-shift").hidden || !$("workout-editor").hidden ||
      $("start").disabled || !trainer?.connected || !plan || plan.relative) return;
  ride = {
    workout: plan, limits: readZones(), carry: $("carry").checked, index: 0,
    remaining: plan.intervals[0].seconds, elapsed: 0, offset: 0, riddenTargets: [],
    stats: {
      since: 0, until: null, zoneSeconds: ZONES.map(() => 0),
      metrics: {
        power: { latest: null, seconds: 0, weightedTotal: 0 },
        cadence: { latest: null, seconds: 0, weightedTotal: 0 }
      }
    },
    started: false, paused: true, pauseRequested: true,
    skipRequested: false, stopRequested: false, running: true
  };
  $("setup").hidden = true;
  $("session").hidden = false;
  $("ride-live").append($("timeline"));
  $("ride-summary").hidden = true;
  $("ride-live").hidden = false;
  $("ride-name").textContent = plan.name;
  $("ride-name").title = plan.name;
  $("ride-controls").hidden = false;
  $("plus").disabled = $("minus").disabled = false;
  $("back").hidden = true;
  $("ride-status").textContent = "Ready to start.";
  $("target-watts").title = "";
  window.scrollTo(0, 0);
  renderRide(ride);
  void keepScreenAwake();
  void runRide(ride, trainer);
}

function adjustPower(delta) {
  if (!ride?.running || ride.stopRequested) return;
  const base = ride.workout.intervals[ride.index].watts;
  ride.offset = clampPower(clampPower(base + ride.offset) + delta) - base;
  renderRide(ride);
  ride.wake?.();
}

function openEditor(button, workout = null, id = null) {
  pendingImport++;
  editorOpener = button;
  $("setup").hidden = true;
  $("workout-editor").hidden = false;
  window.scrollTo(0, 0);
  editor.open(workout, id, $("ftp").value);
}

function closeEditor() {
  $("workout-editor").hidden = true;
  $("setup").hidden = false;
  updateSetup();
  editorOpener?.focus();
}

function saveEditedWorkout(workout, savedId, ftp) {
  const id = savedId || crypto.randomUUID();
  let saved = true;
  try {
    localStorage.setItem(WORKOUT_STORAGE_PREFIX + id, JSON.stringify(workout));
  } catch {
    saved = false;
  }
  savedWorkouts.set(id, workout);
  populateSavedWorkouts();
  imported = null;
  $("preset").value = "";
  $("saved-workout").value = id;
  $("ftp").value = ftp ?? "";
  closeEditor();
  if (!saved) $("plan-summary").textContent += " · Browser storage is unavailable. Download a copy to keep it.";
}

const editor = createWorkoutEditor({
  onPreview(workout, ftp) {
    const preview = resolveWorkout(workout, ftp);
    const limits = ftp === usableFtp() ? readZones() : ftp ? zoneLimits(ftp) : null;
    $("empty-chart").textContent = "Enter an interval duration and target to see the preview.";
    drawTimeline(preview, limits);
    if (!preview) return "";
    let details = describeWorkout(preview);
    if (preview.relative) details += " · Enter FTP to preview the targets in watts.";
    if (exceedsTrainerPower(preview)) details += " · A target is above the trainer limit at this FTP.";
    return details;
  },
  onSave: saveEditedWorkout,
  onClose: closeEditor
});

const virtualShift = createVirtualShift(state => {
  shiftState = state;
  updateTrainerControls();
});

$("trainer-mode").addEventListener("click", async event => {
  const button = event.target.closest("button[data-mode]");
  if (!button || button.disabled || button.getAttribute("aria-pressed") === "true") return;
  const shifting = button.dataset.mode === "shift";
  if (shifting) {
    disconnect();
    $("connection-status").textContent = navigator.bluetooth?.requestDevice
      ? "Wake your trainer by pedaling, then connect." : BLUETOOTH_UNAVAILABLE;
    virtualShift.show();
  } else {
    await virtualShift.close();
  }
  $("connection-status").hidden = $("planned-erg").hidden = $("workout-panel").hidden = $("timeline").hidden = shifting;
  $("virtual-shift").hidden = !shifting;
  updateSetup();
  window.scrollTo(0, 0);
});

$("connect").addEventListener("click", () => {
  if ($("virtual-shift").hidden) void connect();
  else void virtualShift.connect();
});
$("demo").addEventListener("click", () => {
  if (!$("virtual-shift").hidden) {
    void virtualShift.startDemo();
    return;
  }
  disconnect();
  trainer = demoTrainer(onSample);
  $("connection-status").textContent = "Demo trainer connected. Power and cadence are simulated.";
  updateSetup();
});
$("collection").addEventListener("change", () => {
  pendingImport++;
  imported = null;
  $("saved-workout").value = "";
  populatePresets();
  updateSetup();
});
$("preset").addEventListener("change", () => {
  pendingImport++;
  imported = null;
  $("saved-workout").value = "";
  updateSetup();
});
$("saved-workout").addEventListener("change", () => {
  pendingImport++;
  imported = null;
  $("preset").value = "";
  updateSetup();
});
$("create-workout").addEventListener("click", event => openEditor(event.currentTarget));
$("edit-workout").addEventListener("click", event => {
  const workout = selectedWorkout();
  if (workout) openEditor(event.currentTarget, workout, $("saved-workout").value || null);
});
$("ftp").addEventListener("input", updateSetup);
$("reset-zones").addEventListener("click", () => { resetZones(); updateSetup(); });
$("import-workout").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  event.target.value = "";
  const request = ++pendingImport;
  try {
    const workout = readWorkoutFile(await file.text(), file.name, file.type);
    if (request !== pendingImport || ride) return;
    imported = workout;
    $("preset").value = "";
    $("saved-workout").value = "";
    updateSetup();
  } catch (error) {
    if (request === pendingImport && !ride) $("plan-summary").textContent = error.message;
  }
});
$("start").addEventListener("click", startWorkout);
$("pause").addEventListener("click", () => {
  if (ride?.running && !ride.stopRequested) {
    ride.pauseRequested = !ride.pauseRequested;
    ride.wake?.();
  }
});
$("skip").addEventListener("click", () => {
  if (ride?.running && !ride.stopRequested) {
    ride.skipRequested = true;
    ride.wake?.();
  }
});
$("stop").addEventListener("click", () => $("end-dialog").showModal());
$("end-dialog").addEventListener("close", event => {
  if (ride?.running && event.target.returnValue === "end") {
    ride.stopRequested = true;
    ride.wake?.();
    $("ride-status").textContent = "Stopping ERG…";
  }
  event.target.returnValue = "";
});
$("plus").addEventListener("click", () => adjustPower(5));
$("minus").addEventListener("click", () => adjustPower(-5));
$("back").addEventListener("click", () => {
  ride = null;
  $("session").hidden = true;
  $("setup").hidden = false;
  $("setup").parentElement.append($("timeline"));
  $("timeline").hidden = false;
  updateSetup();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden && ride?.running && !trainer?.demo) {
    ride.pauseRequested = true;
    ride.wake?.();
  }
  if (!document.hidden) void keepScreenAwake();
});
window.addEventListener("pagehide", () => {
  disconnect();
  virtualShift.disconnect();
});

async function loadCatalogFile(filename) {
  const response = await fetch(new URL(filename, import.meta.url), { cache: "no-cache" });
  if (!response.ok) throw new Error("Workout library could not be loaded.");
  return response.json();
}

async function loadLibrary() {
  try {
    const [library, approved] = await Promise.all([
      loadCatalogFile("./library.json"),
      loadCatalogFile("./public-workouts.json").then(workouts => workouts.map(validateWorkout)).catch(() => [])
    ]);
    collections = Object.fromEntries(Object.entries(library).map(([duration, presets]) => [
      duration, presets.map(({ name, steps }) => ({
        name,
        intervals: steps.map(([minutes, target]) => ({ seconds: minutes * 60, target, unit: "percent_ftp", cadence: null }))
      }))
    ]));
    collections[COACH_COLLECTION] = approved;
    $("collection").replaceChildren(...Object.keys(collections).map(duration =>
      new Option(duration === COACH_COLLECTION ? "Coach workouts" : `${duration} min`, duration)
    ));
    populatePresets();
    updateSetup();
  } catch (error) {
    $("plan-summary").textContent = error.message;
  }
}

populateSavedWorkouts();
updateSetup();
if (!navigator.bluetooth?.requestDevice) $("connection-status").textContent = BLUETOOTH_UNAVAILABLE;
void loadLibrary();
