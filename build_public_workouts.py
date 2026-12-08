"""Build the public workout catalog from files approved by the repository owner."""

import json
import math
import sys
from pathlib import Path

APPROVED_WORKOUTS = Path(__file__).resolve().parent / "approved-workouts"
MAX_FTP_PERCENT = 32767 * 100
MAX_SAFE_INTEGER = 2**53 - 1


def validate_approved_workout(workout):
    if not isinstance(workout, dict) or workout.get("format") != "crank-workout":
        raise ValueError("use a Crank workout downloaded from the builder")
    version = workout.get("version")
    if type(version) not in (int, float) or version != 1:
        raise ValueError("use a Crank workout downloaded from the builder")
    name = workout.get("name")
    intervals = workout.get("intervals")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("enter a workout name")
    if not isinstance(intervals, list) or not intervals:
        raise ValueError("add at least one interval")

    approved_intervals = []
    for index, interval in enumerate(intervals, 1):
        label = f"interval {index}"
        if not isinstance(interval, dict) or interval.get("unit") != "percent_ftp":
            raise ValueError(f"{label} needs a % FTP target. Open it in Crank and export it with a reference FTP.")
        duration = interval.get("seconds")
        target = interval.get("target")
        cadence = interval.get("cadence")
        if type(duration) not in (int, float) or not math.isfinite(duration) or duration <= 0:
            raise ValueError(f"{label} needs a positive duration")
        if type(target) not in (int, float) or not 0 <= target <= MAX_FTP_PERCENT:
            raise ValueError(f"{label} has an invalid % FTP target")
        if cadence is not None and (
            type(cadence) not in (int, float) or not 1 <= cadence <= MAX_SAFE_INTEGER or int(cadence) != cadence
        ):
            raise ValueError(f"{label} needs a positive whole-number cadence")
        approved_intervals.append({"seconds": duration, "target": target, "unit": "percent_ftp", "cadence": cadence})

    if not math.isfinite(sum(interval["seconds"] for interval in approved_intervals)):
        raise ValueError("the workout duration is too large")
    return {"name": name.strip(), "intervals": approved_intervals}


def public_workouts_json(folder=APPROVED_WORKOUTS):
    workouts = []
    names = set()
    for file in sorted(folder.glob("*.json")):
        try:
            workout = validate_approved_workout(json.loads(file.read_text(encoding="utf-8-sig")))
            name = workout["name"].casefold()
            if name in names:
                raise ValueError("a workout with this name is already in this folder")
        except (OSError, ValueError, OverflowError) as error:
            raise ValueError(f"{file.name}: {error}") from error
        names.add(name)
        workouts.append(workout)
    workouts.sort(key=lambda workout: workout["name"].casefold())
    return json.dumps(workouts, ensure_ascii=True).encode("utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python build_public_workouts.py OUTPUT_PATH")
    try:
        Path(sys.argv[1]).write_bytes(public_workouts_json())
    except (OSError, ValueError) as error:
        raise SystemExit(str(error))
