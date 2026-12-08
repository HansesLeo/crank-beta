import { encodeWorkoutFile, scaleWorkoutToFtp, validFtp, validateWorkout } from "./workouts.js?v=5";

export function createWorkoutEditor({ onPreview, onSave, onClose }) {
  const form = document.getElementById("editor-form");
  const list = document.getElementById("editor-intervals");
  const template = document.getElementById("editor-interval");
  const name = document.getElementById("editor-name");
  const ftp = document.getElementById("editor-ftp");
  const status = document.getElementById("editor-status");
  let savedId = null;

  function addRow(values, after = null, percent = undefined) {
    const row = template.content.firstElementChild.cloneNode(true);
    for (const [field, value] of Object.entries(values)) {
      row.elements.namedItem(field).value = value ?? "";
    }
    if (percent !== undefined) row.dataset.percent = percent;
    if (after) after.after(row);
    else list.append(row);
    return row;
  }

  function showExistingTargets() {
    const enteredFtp = validFtp(ftp.valueAsNumber);
    for (const row of list.querySelectorAll("[data-percent]")) {
      const percent = Number(row.dataset.percent);
      const target = row.elements.namedItem("target");
      target.value = enteredFtp ? Math.round(enteredFtp * percent / 100) : "";
      target.placeholder = enteredFtp ? "" : `${percent}% FTP`;
    }
  }

  function updateRowNumbers() {
    [...list.children].forEach((row, index) => {
      const number = index + 1;
      row.querySelector("legend").textContent = `Interval ${number}`;
      row.querySelector('[data-action="up"]').disabled = !row.previousElementSibling;
      row.querySelector('[data-action="down"]').disabled = !row.nextElementSibling;
      row.querySelector('[data-action="remove"]').disabled = list.children.length === 1;
      for (const button of row.querySelectorAll("[data-action]")) {
        button.setAttribute("aria-label", `${button.textContent} interval ${number}`);
      }
    });
  }

  function readDraft(preview = false) {
    const enteredFtp = validFtp(ftp.valueAsNumber);
    if ((!enteredFtp && ftp.value !== "") || ftp.validity.badInput) {
      throw new Error("Enter FTP as a positive whole number, or leave it empty.");
    }
    const intervals = [...list.children].map((row, index) => {
      const { minutes, seconds, target, cadence } = row.elements;
      const readNumber = (input, fallback) =>
        input.value === "" && !input.validity.badInput ? fallback : input.valueAsNumber;
      const min = readNumber(minutes, 0);
      const sec = readNumber(seconds, 0);
      if (!Number.isSafeInteger(min) || min < 0 || !Number.isFinite(sec) || sec < 0 || sec >= 60) {
        throw new Error(`Interval ${index + 1} needs whole minutes and seconds below 60.`);
      }
      const percent = row.dataset.percent;
      if (percent !== undefined && !enteredFtp && !preview) {
        throw new Error(`Enter FTP or type new target watts for interval ${index + 1}.`);
      }
      return {
        seconds: min * 60 + sec,
        target: percent === undefined ? target.valueAsNumber : Number(percent),
        unit: percent === undefined ? "watts" : "percent_ftp",
        cadence: readNumber(cadence, null)
      };
    });
    const title = name.value.trim() || (preview ? "Untitled workout" : "");
    return { workout: validateWorkout({ name: title, intervals }), ftp: enteredFtp };
  }

  function refreshPreview() {
    try {
      const draft = readDraft(true);
      status.textContent = onPreview(draft.workout, draft.ftp);
    } catch (error) {
      onPreview(null, null);
      status.textContent = error.message;
    }
  }

  function open(workout, id, currentFtp) {
    savedId = id;
    document.getElementById("editor-title").textContent = id ? "Edit workout" :
      workout ? "Edit a copy" : "Create workout";
    name.value = workout ? workout.name + (id ? "" : " (copy)") : "";
    ftp.value = currentFtp;
    list.replaceChildren();
    if (workout) {
      for (const interval of workout.intervals) {
        const minutes = Math.floor(interval.seconds / 60);
        const { target, unit, cadence } = interval;
        const percent = unit === "percent_ftp" ? target : undefined;
        addRow({ target, cadence, minutes, seconds: interval.seconds - minutes * 60 }, null, percent);
      }
    } else {
      addRow({ minutes: 5, seconds: 0 });
    }
    showExistingTargets();
    updateRowNumbers();
    refreshPreview();
    name.focus();
  }

  form.addEventListener("input", event => {
    if (event.target === ftp) showExistingTargets();
    if (event.target.name === "target") {
      delete event.target.closest("fieldset").dataset.percent;
      event.target.placeholder = "";
    }
    refreshPreview();
  });
  document.getElementById("editor-add").addEventListener("click", () => {
    const row = addRow({ minutes: 5, seconds: 0 });
    updateRowNumbers();
    refreshPreview();
    row.elements.namedItem("minutes").focus();
  });
  list.addEventListener("click", event => {
    const button = event.target.closest("[data-action]");
    if (!button || button.disabled) return;
    const row = button.closest("fieldset");
    let focus = button;
    switch (button.dataset.action) {
      case "up":
        row.previousElementSibling.before(row);
        break;
      case "down":
        row.nextElementSibling.after(row);
        break;
      case "duplicate": {
        const values = Object.fromEntries([...row.elements].filter(field => field.name)
          .map(field => [field.name, field.value]));
        focus = addRow(values, row, row.dataset.percent).elements.namedItem("minutes");
        showExistingTargets();
        break;
      }
      case "remove":
        focus = (row.nextElementSibling || row.previousElementSibling).elements.namedItem("minutes");
        row.remove();
        break;
    }
    updateRowNumbers();
    refreshPreview();
    (focus.disabled ? row.elements.namedItem("minutes") : focus).focus();
  });

  form.addEventListener("submit", event => {
    event.preventDefault();
    try {
      const draft = readDraft();
      onSave(scaleWorkoutToFtp(draft.workout, draft.ftp), savedId, draft.ftp);
    } catch (error) {
      status.textContent = error.message;
    }
  });
  document.getElementById("editor-export").addEventListener("click", () => {
    try {
      const { workout, ftp: referenceFtp } = readDraft();
      const file = encodeWorkoutFile(scaleWorkoutToFtp(workout, referenceFtp));
      const url = URL.createObjectURL(new Blob([file], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `${workout.name}.crank.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = "Workout file ready to share.";
    } catch (error) {
      status.textContent = error.message;
    }
  });
  document.getElementById("editor-close").addEventListener("click", onClose);
  return { open };
}
