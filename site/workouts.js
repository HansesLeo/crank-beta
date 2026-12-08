export const MAX_TARGET_WATTS = 32767;
const FILE_FORMAT = "crank-workout";
const FILE_VERSION = 1;

export function validFtp(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_TARGET_WATTS ? value : null;
}

export function validateWorkout(workout) {
  if (typeof workout?.name !== "string" || !workout.name.trim()) {
    throw new Error("Enter a name for the workout.");
  }
  if (!Array.isArray(workout.intervals) || !workout.intervals.length) {
    throw new Error("Add at least one interval.");
  }
  const intervals = workout.intervals.map((interval, index) => {
    const { seconds, target, unit, cadence = null } = interval ?? {};
    const label = `Interval ${index + 1}`;
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error(`${label} needs a duration greater than zero.`);
    }
    if (!Number.isFinite(target) || target < 0 || (unit !== "watts" && unit !== "percent_ftp")) {
      throw new Error(`${label} needs a power target in watts or % FTP.`);
    }
    if (unit === "watts" && (!Number.isInteger(target) || target > MAX_TARGET_WATTS)) {
      throw new Error(`${label} needs a whole-watt target from 0 to ${MAX_TARGET_WATTS}.`);
    }
    if (unit === "percent_ftp" && target > MAX_TARGET_WATTS * 100) {
      throw new Error(`${label} has a % FTP target above the trainer limit.`);
    }
    if (cadence !== null && (!Number.isSafeInteger(cadence) || cadence <= 0)) {
      throw new Error(`${label} needs a positive whole-number cadence or an empty cadence field.`);
    }
    return { seconds, target, unit, cadence };
  });
  if (!Number.isFinite(intervals.reduce((total, interval) => total + interval.seconds, 0))) {
    throw new Error("The workout duration is too large.");
  }
  return { name: workout.name.trim(), intervals };
}

export function resolveWorkout(workout, ftp) {
  if (!workout) return null;
  const intervals = workout.intervals.map(({ seconds, target, unit, cadence }) => ({
    seconds,
    watts: unit === "watts" ? target : ftp ? Math.round(ftp * target / 100) : null,
    percent: unit === "percent_ftp" ? target : null,
    cadence
  }));
  const relative = intervals.some(interval => interval.watts === null);
  const mixedUnits = relative && intervals.some(interval => interval.watts !== null);
  return { name: workout.name, intervals, relative, mixedUnits };
}

export function readWorkoutFile(text, filename, mimeType) {
  if (filename.toLowerCase().endsWith(".csv") || mimeType === "text/csv") return readCsv(text, filename);
  let parsed;
  try {
    parsed = JSON.parse(text.trim());
  } catch {
    throw new Error("Import a Crank workout (.json) or a workout CSV.");
  }
  if (parsed?.format !== FILE_FORMAT || parsed.version !== FILE_VERSION) {
    throw new Error("This Crank workout file format or version is unsupported.");
  }
  return validateWorkout(parsed);
}

export function encodeWorkoutFile(workout) {
  return JSON.stringify({ format: FILE_FORMAT, version: FILE_VERSION, ...validateWorkout(workout) }, null, 2);
}

export function scaleWorkoutToFtp(workout, ftp) {
  if (!workout.intervals.some(interval => interval.unit === "watts")) return workout;
  if (!ftp) throw new Error("Enter the reference FTP to save watt targets as % FTP.");
  const intervals = workout.intervals.map(interval => {
    if (interval.unit === "percent_ftp") return interval;
    const target = Number((interval.target * 100 / ftp).toFixed(4));
    return { ...interval, target, unit: "percent_ftp" };
  });
  return { ...workout, intervals };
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
    if (cells.length !== headers.length || !/^\+?\d+$/.test(cells[power])) {
      throw new Error(`Invalid power target or columns on CSV row ${index + 1}.`);
    }
    return {
      seconds: Number(cells[duration]) * 60,
      target: Number(cells[power]),
      unit: "watts",
      cadence: cells[cadenceColumn] ? Number(cells[cadenceColumn]) : null
    };
  });
  return validateWorkout({ name, intervals });
}
