"""Benchmark settings: every choice the Harbor benchmark makes, read from data.

A benchmark settings file names its benchmark kind (`benchmark`; without one, swe-rebench). The kind's shipped
data file holds the defaults (`harbor-benchmark.json` for swe-rebench, `livecodebench.json` for livecodebench), and
the settings file overrides any of their top-level values; a relative path resolves against the file that names it.
A kind whose defaults file is not shipped yet is accepted only from a settings file that names every value. The run
plan records the values used and the hash of each file they came from. `runs` is read only by the Pi commands,
through the `setups` phase: where they create runs. `cutoffs` (training cutoffs by provider/id) is read only by the
review phase.
"""
from datetime import date
import hashlib
import json
from pathlib import Path
import re

HERE = Path(__file__).resolve().parent
# Each benchmark kind's shipped defaults; a settings file names its kind and overrides any value.
DEFAULTS = {"swe-rebench": HERE / "harbor-benchmark.json", "livecodebench": HERE / "livecodebench.json"}
PATHS = ("release", "releaseInventory", "cohort", "runs")
# Paths that may also be null.
OPTIONAL_PATHS = ("references",)
COMMON = ("benchmark", *PATHS, "tasks", "attempts", "parallel", "taskTimeLimits", "setupHosts", "prices", "cutoffs",
          "setups")
# The settings only one kind reads. LiveCodeBench: `images` names the task image (agents and sample checks run in it)
# and the verifier image; `references` is null or a file mapping task IDs to reference programs for the oracle
# control; `sampleCheckTimeoutMs` limits each sample check.
KIND_KEYS = {"swe-rebench": (), "livecodebench": ("images", "references", "sampleCheckTimeoutMs")}
# Settings that do not change what a run executes (where runs are created, training cutoffs), so a run plan does not record them.
UNRECORDED = ("runs", "cutoffs")
PRICE_PARTS = ("input", "output", "cacheRead", "cacheWrite")
HOST = re.compile(r"(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*")
MODEL = re.compile(r"[^/\s]+/\S+")
DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
SETUP_ID = re.compile(r"[a-z0-9](?:[a-z0-9-]|_(?!_)){0,79}")


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def _read(path):
    data = Path(path).read_bytes()
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return value, sha256(data)


def _positive(value, name):
    if type(value) is not int or value < 1:
        raise ValueError(f"Benchmark setting {name} must be a positive integer")
    return value


def _path(value, base, name):
    if not isinstance(value, str) or not value:
        raise ValueError(f"Benchmark setting {name} must be a path")
    path = Path(value).expanduser()
    return str(path if path.is_absolute() else (base / path).resolve())


def _setup_entry(entry, base):
    if not isinstance(entry, dict):
        raise ValueError("Each setup must be an object")
    entry = dict(entry)
    for key in ("settings", "settingsFolder"):
        if key in entry:
            entry[key] = _path(entry[key], base, f"setups.{key}")
    return entry


def _apply(settings, raw, base, keys):
    unknown = sorted(set(raw) - set(keys))
    if unknown:
        raise ValueError(f"Unknown benchmark setting {unknown[0]}")
    for key, value in raw.items():
        if key in PATHS:
            settings[key] = _path(value, base, key)
        elif key in OPTIONAL_PATHS:
            settings[key] = None if value is None else _path(value, base, key)
        elif key == "setups":
            if not isinstance(value, list) or not value:
                raise ValueError("Benchmark setting setups must be a nonempty list")
            settings[key] = [_setup_entry(entry, base) for entry in value]
        else:
            settings[key] = value


def _validate(settings):
    _positive(settings["attempts"], "attempts")
    _positive(settings["parallel"], "parallel")
    tasks = settings["tasks"]
    if tasks is not None and (not isinstance(tasks, list) or not tasks or not all(isinstance(t, str) and t for t in tasks)
                              or len(set(tasks)) != len(tasks)):
        raise ValueError("Benchmark setting tasks must be null (every cohort task) or a list of distinct task IDs")
    if type(settings["taskTimeLimits"]) is not bool:
        raise ValueError("Benchmark setting taskTimeLimits must be true or false")
    hosts = settings["setupHosts"]
    if not isinstance(hosts, list) or not all(isinstance(h, str) and HOST.fullmatch(h) for h in hosts):
        raise ValueError("Benchmark setting setupHosts must be a list of host names")
    prices = settings["prices"]
    if not isinstance(prices, dict):
        raise ValueError("Benchmark setting prices must map provider/id to a price")
    for model, price in prices.items():
        if not MODEL.fullmatch(model):
            raise ValueError(f"Price key {model!r} must have the form provider/id")
        if not isinstance(price, dict) or set(price) != set(PRICE_PARTS):
            raise ValueError(f"Price for {model} must give USD per million tokens for {', '.join(PRICE_PARTS)}")
        if not all(type(price[p]) in (int, float) and price[p] >= 0 for p in PRICE_PARTS):
            raise ValueError(f"Each price for {model} must be a nonnegative number")
    cutoffs = settings["cutoffs"]
    if not isinstance(cutoffs, dict):
        raise ValueError("Benchmark setting cutoffs must map provider/id to a training cutoff date")
    for model, day in cutoffs.items():
        if not MODEL.fullmatch(model):
            raise ValueError(f"Cutoff key {model!r} must have the form provider/id")
        if not _is_day(day):
            raise ValueError(f"The {model} cutoff must be a YYYY-MM-DD date")
    images = settings.get("images")
    if "images" in settings and (not isinstance(images, dict) or set(images) != {"task", "verifier"} or not all(
            isinstance(image, str) and image and not re.search(r"\s", image) for image in images.values())):
        raise ValueError("Benchmark setting images must name the task image and the verifier image")
    if "sampleCheckTimeoutMs" in settings:
        _positive(settings["sampleCheckTimeoutMs"], "sampleCheckTimeoutMs")


def _is_day(value):
    if not isinstance(value, str) or not DAY.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def load_settings(path=None):
    """The defaults of the benchmark kind `path` names, overridden by `path` when given. Each run records the result."""
    raw = digest = None
    if path is not None:
        path = Path(path).resolve()
        raw, digest = _read(path)
    kind = (raw or {}).get("benchmark", "swe-rebench")
    if not isinstance(kind, str) or kind not in DEFAULTS:
        raise ValueError(f"Benchmark setting benchmark must be one of {', '.join(DEFAULTS)}")
    keys = COMMON + KIND_KEYS[kind]
    defaults = DEFAULTS[kind]
    settings, sources = {}, {"defaults": None, "defaultsSha256": None}
    if defaults.is_file():
        default_raw, default_digest = _read(defaults)
        _apply(settings, default_raw, defaults.parent, keys)
        sources = {"defaults": str(defaults), "defaultsSha256": default_digest, "file": str(defaults), "sha256": default_digest}
    if path is not None:
        _apply(settings, raw, path.parent, keys)
        sources.update(file=str(path), sha256=digest)
    missing = [key for key in keys if key not in settings]
    if missing:
        raise ValueError(f"The benchmark settings omit {missing[0]}")
    _validate(settings)
    return {**settings, **sources}


def _decision_model(config, path):
    """The decision mode and provider/id model a Chungus settings file uses, or (None, None)."""
    research = config.get("research") or {}
    decision = research.get("decision") or {} if isinstance(research, dict) else {}
    if not isinstance(decision, dict) or decision.get("mode") not in ("native-classifier", "chat-json"):
        return None, None
    model = decision.get("model")
    if not isinstance(model, dict) or not isinstance(model.get("provider"), str) or not isinstance(model.get("id"), str):
        raise ValueError(f"{path} uses a decision model without naming its provider and id")
    return decision["mode"], f"{model['provider']}/{model['id']}"


def _chungus_setup(mode, settings_path, setup_id=None):
    if not isinstance(mode, str) or not mode:
        raise ValueError("A Chungus setup must name its mode")
    digest = decision = decision_mode = None
    if settings_path is not None:
        path = Path(settings_path)
        if not path.is_file():
            raise ValueError(f"Setup settings file not found: {path}")
        config, digest = _read(path)
        if "models" in config:
            raise ValueError(f"{path.name} sets models; the benchmark runs every setup on the selected model")
        decision_mode, decision = _decision_model(config, path.name)
    if setup_id is None:
        setup_id = mode if settings_path is None else f"{mode}_{Path(settings_path).stem}"
    return {"id": setup_id, "agent": "chungus", "mode": mode, "settings": None if settings_path is None else str(settings_path),
            "settingsSha256": digest, "decisionModel": decision, "decisionMode": decision_mode}


def resolve_setups(settings):
    """Expand the settings' setups: standalone Pi, Chungus modes, and every settings file in a folder in each mode
    the folder setup lists. The files themselves are ordinary Chungus settings, exactly what a user writes."""
    setups = []
    for entry in settings["setups"]:
        keys = set(entry)
        if "settingsFolder" in entry:
            modes = entry.get("modes")
            if keys != {"settingsFolder", "modes"} or not isinstance(modes, list) or not modes \
                    or not all(isinstance(m, str) and m for m in modes) or len(set(modes)) != len(modes):
                raise ValueError("A settingsFolder setup takes only settingsFolder and modes, a nonempty list of "
                                 "distinct modes to run each of its files in")
            folder = Path(entry["settingsFolder"])
            if not folder.is_dir():
                raise ValueError(f"Settings folder not found: {folder}")
            for path in sorted(folder.glob("*.json")):
                setups.extend(_chungus_setup(mode, path) for mode in modes)
        elif "agent" in entry and entry["agent"] != "chungus":
            if entry["agent"] != "pi":
                raise ValueError(f"Unknown setup agent {entry['agent']!r}: use pi or a Chungus mode")
            if keys - {"id", "agent"}:
                raise ValueError("Standalone Pi takes no mode or settings file")
            setups.append({"id": entry.get("id", "pi"), "agent": "pi", "mode": None, "settings": None,
                           "settingsSha256": None, "decisionModel": None, "decisionMode": None})
        else:
            if keys - {"id", "agent", "mode", "settings"}:
                raise ValueError(f"Unknown setup field {sorted(keys - {'id', 'agent', 'mode', 'settings'})[0]}")
            setups.append(_chungus_setup(entry.get("mode"), entry.get("settings"), entry.get("id")))
    ids = [setup["id"] for setup in setups]
    for setup_id in ids:
        if not isinstance(setup_id, str) or not SETUP_ID.fullmatch(setup_id):
            raise ValueError(f"Invalid setup ID {setup_id!r}: use lowercase letters, digits, - and single _")
    if len(set(ids)) != len(ids):
        raise ValueError(f"Duplicate setup ID {next(i for i in ids if ids.count(i) > 1)}")
    providers = {setup["decisionModel"].split("/", 1)[0] for setup in setups if setup["decisionModel"]}
    if len(providers) > 1:
        raise ValueError("Setups use decision models from more than one provider; the benchmark forwards "
                         "one decision-model provider key: " + ", ".join(sorted(providers)))
    return setups
