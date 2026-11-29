import { connectTrainer, demoTrainer, setPower, REQUEST_CONTROL, START, STOP_OR_PAUSE, STOP, PAUSE } from "./trainer.js";

const $ = id => document.getElementById(id);
const ZONE_CEILINGS = [55, 75, 90, 105, 120];
const ZONES = [
  ["Recovery", "#2e5a45"], ["Endurance", "#3f7a5c"], ["Tempo", "#5aa57d"],
  ["Threshold", "#86cfa4"], ["VO₂max", "#c6f0d6"], ["Anaerobic", "#e8faef"]
];
const DISPLAY_WINDOW_MS = 3000;
const MAX_READING_AGE_MS = 3000;
const samples = { power: [], cadence: [] };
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
let imported = null;
let plan = null;
let trainer = null;
let connecting = false;
let ride = null;
let wakeLock = null;
let lastFtp = null;
let chartKey = "";
let chartedIntervals = null;

function usableFtp() {
  const value = $("ftp").valueAsNumber;
  return Number.isSafeInteger(value) && value > 0 && value <= 32767 ? value : null;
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

function setupPlan() {
  if (imported) return imported;
  const preset = collections[$("collection").value]?.find(item => item.name === $("preset").value);
  if (!preset) return null;
  const ftp = usableFtp();
  return {
    name: preset.name,
    relative: !ftp,
    intervals: preset.steps.map(([minutes, percent]) => ({
      seconds: minutes * 60,
      watts: ftp ? Math.round(ftp * percent / 100) : percent,
      cadence: null
    }))
  };
}

function populatePresets() {
  const options = collections[$("collection").value] || [];
  $("preset").replaceChildren(new Option("Select a workout", ""), ...options.map(item => new Option(item.name)));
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
  plan = setupPlan();
  const exceedsTarget = plan?.intervals.some(interval => interval.watts > 32767);
  let summary = "Choose a workout to preview.";
  if (plan) {
    const duration = plan.intervals.reduce((total, interval) => total + interval.seconds, 0);
    const powers = plan.intervals.map(interval => interval.watts);
    summary = `${plan.name} · ${formatTime(duration)} · ${Math.min(...powers)}–${Math.max(...powers)} ${plan.relative ? "% FTP" : "W"}`;
    if (plan.relative) summary += " · Enter FTP to start.";
  }
  if (invalidFtp) summary = "Enter a positive whole number for FTP.";
  if (exceedsTarget) summary = "FTP is too high for this workout’s target watts.";
  $("plan-summary").textContent = summary;
  if (!ride) drawTimeline(plan, plan?.relative ? zoneLimits(100) : limits);
  $("connect").textContent = trainer?.connected && !trainer.demo ? "Disconnect" : "Connect trainer";
  $("connect").disabled = connecting;
  $("demo").disabled = connecting || Boolean(trainer?.demo);
  $("start").disabled = connecting || !trainer?.connected || !plan || plan.relative ||
    invalidFtp || Boolean(ftp && !limits) || Boolean(exceedsTarget);
}

function readCsv(text, name) {
  // The supported columns contain only numbers and fixed header names.
  const rows = text.trim().split(/\r\n|\r|\n/).filter(line => line.trim());
  const fields = row => row.split(",").map(cell => cell.trim().replace(/^"([^"]*)"$/, "$1").trim());
  const headers = fields(rows.shift() || "");
  const duration = headers.indexOf("duration_minutes");
  const power = headers.indexOf("target_watts");
  const cadenceColumn = headers.indexOf("target_cadence");
  if (duration < 0 || power < 0 || headers.length !== (cadenceColumn < 0 ? 2 : 3)) {
    throw new Error("CSV needs duration_minutes and target_watts, with optional target_cadence.");
  }
  const intervals = rows.map((row, index) => {
    const cells = fields(row);
    const seconds = Number(cells[duration]) * 60;
    const watts = Number(cells[power]);
    const cadence = cells[cadenceColumn] ? Number(cells[cadenceColumn]) : null;
    if (cells.length !== headers.length || !Number.isFinite(seconds) || seconds <= 0 ||
        !/^\+?\d+$/.test(cells[power]) || watts < 0 || watts > 32767 ||
        (cadence !== null && (!Number.isSafeInteger(cadence) || cadence <= 0))) {
      throw new Error(`Invalid duration, watts, or cadence on data row ${index + 1}.`);
    }
    return { seconds, watts, cadence };
  });
  if (!intervals.length) throw new Error("CSV needs at least one interval.");
  if (!Number.isFinite(intervals.reduce((sum, interval) => sum + interval.seconds, 0))) {
    throw new Error("The workout duration is too large.");
  }
  return { name, relative: false, intervals };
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
  const powers = targets || intervals.map(interval => interval.watts);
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
      const watts = powers[index];
      const zone = powerZone(watts, limits);
      const description = `Interval ${index + 1} · ${formatTime(interval.seconds)} · ${watts} ${workout.relative ? "% FTP" : "W"}`;
      const block = document.createElement("button");
      block.type = "button";
      block.className = `block${index === active ? " current" : index < active ? " past" : ""}`;
      block.style.flexGrow = interval.seconds;
      block.style.height = `${Math.max(18, watts / peak * 100)}%`;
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
  return Math.max(0, Math.min(32767, watts));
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
  if (ride || $("start").disabled || !trainer?.connected || !plan || plan.relative) return;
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

$("connect").addEventListener("click", connect);
$("demo").addEventListener("click", () => {
  disconnect();
  trainer = demoTrainer(onSample);
  $("connection-status").textContent = "Demo trainer connected. Power and cadence are simulated.";
  updateSetup();
});
$("collection").addEventListener("change", () => {
  imported = null;
  populatePresets();
  updateSetup();
});
$("preset").addEventListener("change", () => { imported = null; updateSetup(); });
$("ftp").addEventListener("input", updateSetup);
$("reset-zones").addEventListener("click", () => { resetZones(); updateSetup(); });
$("csv").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    imported = readCsv(await file.text(), file.name);
    $("preset").value = "";
    updateSetup();
  } catch (error) {
    $("plan-summary").textContent = error.message;
  } finally {
    event.target.value = "";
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
window.addEventListener("pagehide", disconnect);

updateSetup();
fetch(new URL("./library.json", import.meta.url))
  .then(response => {
    if (!response.ok) throw new Error("Workout library could not be loaded.");
    return response.json();
  })
  .then(library => {
    collections = library;
    $("collection").replaceChildren(...Object.keys(collections).map(
      duration => new Option(`${duration} min`, duration)
    ));
    populatePresets();
    updateSetup();
  })
  .catch(error => { $("plan-summary").textContent = error.message; });
