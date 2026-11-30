"""Full SWE-rebench benchmark through Harbor: every reviewed task x every configuration x attempts.

Preparation and the official controls make no model calls. Live trials run only on tasks whose
controls pass (untouched repository scores 0, reference fix scores 1), and only with --confirm-live.
Each trial runs in the task's own container and is graded by its unchanged official verifier.
"""
import argparse
import asyncio
from contextlib import contextmanager
import fcntl
import hashlib
import html
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
from uuid import uuid4
import warnings

from harbor.models.trial.config import AgentConfig, EnvironmentConfig, TaskConfig, TrialConfig
from harbor.models.trial.result import TrialResult
from harbor.trial.trial import Trial

from harbor_agent import MODEL, PI_VERSION
from harbor_pair import NO_AGENT_DEADLINE_SEC, NO_DEADLINES, VERSION_PATTERN, derived_package, implementation_identity as base_identity, reward
from inspect_swe_rebench import read_regular, tree_digest
from run_swe_rebench_controls import load_scope, require_docker, validate_source

ROOT = Path(__file__).resolve().parents[3]
BENCHMARK = ROOT / "research/round2/benchmark"
SCOPE = BENCHMARK / "swe-rebench-control-cohort.json"
INFERENCE_HOST = "api.openai.com"
# The chosen decision model: TypeSafe's Jev through Pi's native classifier interface.
DECISION_MODEL = {"provider": "typesafe", "id": "jev-latest"}
DECISION_HOST = "api.typesafe.ai"
DECISION_KEY_ENV = "TYPESAFE_API_KEY"
# Adaptive effort chooses among Luna's own supported reasoning levels, read from Pi's catalog.
CONDITION_SETTINGS = {"decisionModel": DECISION_MODEL, "decisionMode": "native-classifier",
                      "effortLevelsFor": {"provider": "openai", "id": "gpt-6-luna"}}
CHUNGUS_AGENT = "chungus-pi-diagnostic"


def implementation_identity(root):
    entries = [["base", base_identity(root)]]
    for name in ("harbor_benchmark.py", "study.mjs", "harbor-conditions.mjs"):
        entries.append([name, hashlib.sha256((root / "research/round2/benchmark" / name).read_bytes()).hexdigest()])
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def generate_conditions(system_control=None):
    settings = CONDITION_SETTINGS
    if system_control is not None:
        settings = {**settings, "systemControl": system_control}
    try:
        result = subprocess.run(["node", str(BENCHMARK / "harbor-conditions.mjs"), json.dumps(settings)],
                                cwd=ROOT, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as error:
        raise ValueError(f"Could not prepare benchmark configurations: {error.stderr.strip()}") from None
    return json.loads(result.stdout)


def prepare(release, output, version, attempts, calls=None, *, parallel, system_control=None):
    if not VERSION_PATTERN.fullmatch(version) or attempts < 1 or (calls is not None and calls < 1):
        raise ValueError("Provide a version label, a positive number of attempts and, optionally, a positive turn budget")
    if output.exists() or output.is_relative_to(release):
        raise ValueError("Use a new run directory outside the benchmark download")
    scope = load_scope(SCOPE)
    inventory = validate_source(release, scope)
    generated = generate_conditions(system_control)
    implementation = implementation_identity(ROOT)
    output.mkdir(parents=True, mode=0o700)
    tasks = []
    for row in scope["tasks"]:
        package = output / "tasks" / row["id"] / "package"
        package.parent.mkdir(parents=True)
        task, checksum = derived_package(release, package, row)
        tasks.append({"id": row["id"], "scope": row["scope"], "baseCommit": inventory[row["id"]]["baseCommit"],
                      "taskName": task.name, "taskChecksum": checksum, "taskTreeSha256": tree_digest(package),
                      "package": package.relative_to(output).as_posix(), "repository": inventory[row["id"]]["repository"]})
    conditions = []
    (output / "conditions").mkdir()
    for condition in generated["conditions"]:
        entry = {"id": condition["id"], "mode": condition["mode"], "configFile": None, "configSha256": None, "decision": False}
        if condition["config"] is not None:
            text = json.dumps(condition["config"], indent=2) + "\n"
            path = output / "conditions" / f"{condition['id']}.json"
            path.write_text(text)
            decision = condition["config"].get("research", {}).get("decision", {}).get("mode")
            entry.update(configFile=path.relative_to(output).as_posix(), configSha256=hashlib.sha256(text.encode()).hexdigest(),
                         decision=decision in ("native-classifier", "chat-json"))
        if "systemControl" in condition:
            entry["systemControl"] = condition["systemControl"]
        conditions.append(entry)
    plan = {"schemaVersion": 1, "dataset": scope["dataset"], "revision": scope["revision"], "releasePath": str(release),
            "version": version, "implementationSha256": implementation, "piVersion": PI_VERSION, "model": MODEL,
            "thinking": "medium", "decisionModel": DECISION_MODEL, "attempts": attempts, "parallel": parallel, "budgetCalls": calls,
            "timeoutSec": None, "tasks": tasks, "conditions": conditions, "studies": generated["studies"]}
    (output / "plan.json").write_text(json.dumps(plan, indent=2) + "\n")
    return plan


def load_plan(output):
    plan = json.loads((output / "plan.json").read_text())
    if implementation_identity(ROOT) != plan["implementationSha256"]:
        raise ValueError("The implementation changed since preparation; prepare a new run")
    return plan


def validate_frozen_inputs(output, plan):
    for condition in plan["conditions"]:
        if condition["configFile"] is not None:
            config = output / condition["configFile"]
            try:
                matches = hashlib.sha256(read_regular(config)).hexdigest() == condition["configSha256"]
            except (OSError, ValueError):
                matches = False
            if not matches:
                raise ValueError(f"Frozen condition changed: {condition['id']}")
    for task in plan["tasks"]:
        try:
            matches = tree_digest(output / task["package"]) == task["taskTreeSha256"]
        except (OSError, ValueError):
            matches = False
        if not matches:
            raise ValueError(f"Frozen task package changed: {task['id']}")


def trial_config(output, plan, task, condition, attempt):
    options = {"version": PI_VERSION, "reasoning_effort": "medium",
               **({} if plan["budgetCalls"] is None else {"max_turns": plan["budgetCalls"]})}
    timeouts = {"override_timeout_sec": NO_AGENT_DEADLINE_SEC, "override_setup_timeout_sec": NO_AGENT_DEADLINE_SEC}
    if condition["mode"] == "native-pi":
        agent = AgentConfig(import_path="harbor_agent:NativePi", model_name=MODEL, kwargs=options, **timeouts)
    else:
        kwargs = {**options, "package_root": str(ROOT), "version_label": plan["version"], "calls": plan["budgetCalls"],
                  "task_id": task["id"], "base_commit": task["baseCommit"], "mode": condition["mode"],
                  "condition": condition["id"], "config_file": str(output / condition["configFile"]),
                  "decision_key_env": DECISION_KEY_ENV if condition["decision"] else None}
        if "systemControl" in condition:
            kwargs.update(map_builder=condition["systemControl"]["builder"], repository=task["repository"])
        # An explicit allowlist replaces Harbor's automatic inference host, so both hosts are named.
        hosts = [INFERENCE_HOST, DECISION_HOST] if condition["decision"] else []
        agent = AgentConfig(import_path="harbor_agent:ChungusPi", model_name=MODEL, kwargs=kwargs,
                            extra_allowed_hosts=hosts, **timeouts)
    # Harbor names the Docker Compose project after the trial, so the name must be unique across the whole run.
    return TrialConfig(task=TaskConfig(path=output / task["package"]), trial_name=f"{task['id']}__{condition['id']}-{attempt}",
                       trials_dir=output / "trials" / task["id"], agent=agent,
                       environment=EnvironmentConfig(type="docker", delete=True, force_build=False), **NO_DEADLINES)


def control_config(output, task, name):
    return TrialConfig(task=TaskConfig(path=output / task["package"]), trial_name=f"{task['id']}__{name}",
                       trials_dir=output / "trials" / task["id"] / "controls", agent=AgentConfig(name=name),
                       environment=EnvironmentConfig(type="docker", delete=True, force_build=False), **NO_DEADLINES)


def saved_result(config):
    path = config.trials_dir / config.trial_name / "result.json"
    try:
        result = json.loads(path.read_text())
    except (FileNotFoundError, UnicodeDecodeError, json.JSONDecodeError):
        return None  # The process may have stopped while writing its receipt.
    if not isinstance(result, dict):
        return None
    error = result.get("exception_info")
    if isinstance(error, dict) and error.get("exception_type") == "CancelledError":
        return None
    return result


def settled(config):
    return saved_result(config) is not None


def archive_interrupted(config):
    directory = config.trials_dir / config.trial_name
    if directory.exists() and not settled(config):
        # Keep partial logs and usage outside the path the new trial will occupy.
        directory.rename(directory.with_name(f"{directory.name}.interrupted-{uuid4().hex}"))


def work_items(output, plan, eligible):
    """Rotate conditions across task images so early completions cover more than one arm."""
    tasks = [task for task in plan["tasks"] if task["id"] in eligible]
    conditions = plan["conditions"]
    for attempt in range(1, plan["attempts"] + 1):
        for offset in range(len(conditions)):
            for index, task in enumerate(tasks):
                condition = conditions[(offset + index + attempt - 1) % len(conditions)]
                if not settled(trial_config(output, plan, task, condition, attempt)):
                    yield task, condition, attempt


def receipt(config, task, expected_agent):
    path = config.trials_dir / config.trial_name / "result.json"
    saved = saved_result(config)
    if saved is None:
        return None
    result = TrialResult.model_validate(saved)
    if result.task_checksum != task["taskChecksum"] or result.task_name != task["taskName"] or result.agent_info.name != expected_agent:
        raise ValueError(f"Trial receipt does not match its frozen condition: {path}")
    return result


def seconds(phase):
    if phase is None or phase.started_at is None or phase.finished_at is None:
        return None
    return (phase.finished_at - phase.started_at).total_seconds()


def trial_row(task, condition, attempt, result):
    agent = result.agent_result
    decision_receipt = ((getattr(agent, "metadata", None) or {}).get("chungus") or {})
    map_build = decision_receipt.get("mapBuild") or {}
    map_elapsed = map_build.get("elapsedMs")
    return {"task": task["id"], "condition": condition["id"], "attempt": attempt, "reward": reward(result),
            "error": result.exception_info.exception_type if result.exception_info else None,
            "costUsd": getattr(agent, "cost_usd", None), "inputTokens": getattr(agent, "n_input_tokens", None),
            "outputTokens": getattr(agent, "n_output_tokens", None), "agentSec": seconds(result.agent_execution),
            "mapBuildCostUsd": map_build.get("costUsd"), "mapBuildSec": map_elapsed / 1000 if map_elapsed is not None else None,
            # How each decision was made: by the decision model, from cache, or a recorded fallback reason.
            "decisions": decision_receipt.get("decisions"), "decisionsByPurpose": decision_receipt.get("decisionsByPurpose")}


async def run_trials(configs, parallel, on_done):
    gate = asyncio.Semaphore(parallel)
    failures = []

    async def one(config, item):
        async with gate:
            try:
                trial = await Trial.create(config)
                await trial.run()
            except Exception as error:  # One trial that cannot start must not abort the others in flight.
                failures.append(f"{config.trials_dir.name}/{config.trial_name}: {type(error).__name__}: {error}")
                print(f"trial {config.trials_dir.name}/{config.trial_name} could not run: {type(error).__name__}: {error}", flush=True)
                return
            on_done(config, item)
    await asyncio.gather(*(one(config, item) for config, item in configs))
    if failures:
        raise RuntimeError(f"{len(failures)} trial(s) could not run; see the lines above. Settled trials are kept.")


async def run_controls(output, parallel):
    require_docker()
    plan = load_plan(output)
    pending = [(control_config(output, task, name), (task, name)) for task in plan["tasks"] for name in ("nop", "oracle")
               if not settled(control_config(output, task, name))]

    def done(config, item):
        task, name = item
        print(f"control {task['id']} {name}: reward {reward(receipt(config, task, name))}", flush=True)
    for config, _ in pending:
        archive_interrupted(config)
    await run_trials(pending, parallel, done)
    controls = {}
    for task in plan["tasks"]:
        grades = {name: reward(receipt(control_config(output, task, name), task, name)) for name in ("nop", "oracle")}
        controls[task["id"]] = {**grades, "eligible": grades == {"nop": 0, "oracle": 1}}
    controls_path = output / "controls.json"
    temporary = controls_path.with_suffix(".tmp")
    temporary.write_text(json.dumps(controls, indent=2) + "\n")
    temporary.replace(controls_path)
    eligible = sum(1 for entry in controls.values() if entry["eligible"])
    print(f"controls: {eligible} of {len(controls)} tasks grade correctly", flush=True)
    return controls


def collect(output, plan):
    rows = []
    for task in plan["tasks"]:
        for condition in plan["conditions"]:
            for attempt in range(1, plan["attempts"] + 1):
                config = trial_config(output, plan, task, condition, attempt)
                result = receipt(config, task, "pi" if condition["mode"] == "native-pi" else CHUNGUS_AGENT)
                if result is not None:
                    rows.append(trial_row(task, condition, attempt, result))
    return rows


def mean(values):
    known = [value for value in values if value is not None]
    return sum(known) / len(known) if known else None


def decision_totals(rows):
    counted = [row.get("decisions") for row in rows if row.get("decisions")]
    if not counted:
        return None
    totals = {}
    for counts in counted:
        for reason, count in counts.items():
            totals[reason] = totals.get(reason, 0) + count
    return totals


def decisions_by_purpose(rows):
    reported = [row["decisionsByPurpose"] for row in rows if row.get("decisionsByPurpose") is not None]
    if not reported:
        return None
    totals = {}
    for report in reported:
        for purpose, counts in report.items():
            by_reason = totals.setdefault(purpose, {})
            for reason, count in counts.items():
                by_reason[reason] = by_reason.get(reason, 0) + count
    return totals


def summarize(plan, rows):
    conditions = {}
    for condition in plan["conditions"]:
        mine = [row for row in rows if row["condition"] == condition["id"]]
        graded = [row for row in mine if row["reward"] is not None]
        conditions[condition["id"]] = {
            "trials": len(mine), "solved": sum(row["reward"] == 1 for row in graded), "failed": sum(row["reward"] == 0 for row in graded),
            "errors": len(mine) - len(graded), "solveRate": (sum(row["reward"] for row in graded) / len(graded)) if graded else None,
            "meanCostUsd": mean(row["costUsd"] for row in mine),
            "meanMapBuildCostUsd": mean(row.get("mapBuildCostUsd") for row in mine),
            "meanMapBuildSec": mean(row.get("mapBuildSec") for row in mine),
            "meanInputTokens": mean(row["inputTokens"] for row in mine),
            "meanOutputTokens": mean(row["outputTokens"] for row in mine), "meanAgentSec": mean(row["agentSec"] for row in mine),
            "decisions": decision_totals(mine), "decisionsByPurpose": decisions_by_purpose(mine)}
    by_key = {(row["task"], row["attempt"], row["condition"]): row for row in rows}
    studies = []
    for study in plan["studies"]:
        comparisons = []
        for pair in study["comparisons"]:
            paired = [(a, by_key.get((a["task"], a["attempt"], pair["condition"]))) for a in rows if a["condition"] == pair["baseline"]]
            paired = [(a, b) for a, b in paired if b is not None and a["reward"] is not None and b["reward"] is not None]
            costs = [(a["costUsd"], b["costUsd"]) for a, b in paired if a["costUsd"] is not None and b["costUsd"] is not None]
            comparisons.append({**pair, "pairedTrials": len(paired),
                                "solveRateDifference": (sum(b["reward"] - a["reward"] for a, b in paired) / len(paired)) if paired else None,
                                "costRatio": (sum(b for _, b in costs) / sum(a for a, _ in costs)) if costs and sum(a for a, _ in costs) else None})
        studies.append({"id": study["id"], "question": study.get("question"), "comparisons": comparisons})
    return {"conditions": conditions, "studies": studies}


def decisions_cell(totals):
    if not totals:
        return "–"
    fallback = ", ".join(f"{reason} {count}" for reason, count in sorted(totals.items()) if reason not in ("model", "cache"))
    return f"{totals.get('model', 0)} · {totals.get('cache', 0)} · {fallback or '0'}"


def write_report(output, plan, rows, controls):
    summary = {"version": plan["version"], "model": plan["model"], "decisionModel": plan["decisionModel"],
               "attempts": plan["attempts"], "eligibleTasks": sorted(task for task, entry in controls.items() if entry["eligible"]),
               **summarize(plan, rows)}
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")
    fmt = lambda value, digits=3: "–" if value is None else (f"{value:.{digits}f}" if isinstance(value, float) else str(value))
    lines = "".join(f"<tr><td>{html.escape(cid)}</td><td>{fmt(c['solveRate'])}</td><td>{c['solved']}</td><td>{c['failed']}</td>"
                    f"<td>{c['errors']}</td><td>{fmt(c['meanCostUsd'], 4)}</td><td>{fmt(c['meanMapBuildCostUsd'], 4)}</td><td>{fmt(c['meanMapBuildSec'], 2)}</td><td>{fmt(c['meanInputTokens'], 0)}</td>"
                    f"<td>{fmt(c['meanOutputTokens'], 0)}</td><td>{fmt(c['meanAgentSec'], 0)}</td>"
                    f"<td>{html.escape(decisions_cell(c['decisions']))}</td></tr>"
                    for cid, c in summary["conditions"].items())
    map_note = ""
    if any("systemControl" in condition for condition in plan["conditions"]):
        map_note = "<p>Mapped trials build their repository maps inside Harbor. Trial time and cost include map building.</p>"
    compare = "".join(f"<tr><td>{html.escape(s['id'])}</td><td>{html.escape(p['baseline'])}</td><td>{html.escape(p['condition'])}</td>"
                      f"<td>{p['pairedTrials']}</td><td>{fmt(p['solveRateDifference'])}</td><td>{fmt(p['costRatio'], 2)}</td></tr>"
                      for s in summary["studies"] for p in s["comparisons"])
    (output / "report.html").write_text(f"""<!doctype html><meta charset="utf-8"><title>Chungus SWE-rebench benchmark</title>
<style>body{{font:14px system-ui;margin:24px;color:#111;background:#fff}}table{{border-collapse:collapse;margin:12px 0 28px}}td,th{{border:1px solid #ccc;padding:4px 8px;text-align:right}}td:first-child,th:first-child{{text-align:left}}
@media (prefers-color-scheme: dark){{body{{color:#eee;background:#111}}td,th{{border-color:#444}}}}</style>
<h1>Chungus SWE-rebench benchmark · {html.escape(plan['version'])}</h1>
<p>{len(summary['eligibleTasks'])} tasks that pass the official controls · {plan['attempts']} attempts · {html.escape(plan['model'])} medium · decision model {html.escape(plan['decisionModel']['provider'])}/{html.escape(plan['decisionModel']['id'])} · no turn, time or dollar limit. Costs are Pi catalog estimates. Errors are infrastructure or provider failures, not task failures.</p>
{map_note}
<h2>By configuration</h2><table><tr><th>Configuration</th><th>Solve rate</th><th>Solved</th><th>Not solved</th><th>Errors</th><th>Mean trial cost $</th><th>Mean map build cost $</th><th>Mean map build s</th><th>Mean input tokens</th><th>Mean output tokens</th><th>Mean agent s</th><th>Decisions: model · cache · fallback</th></tr>{lines}</table>
<h2>Comparisons (same task and attempt, both graded)</h2><table><tr><th>Study</th><th>Baseline</th><th>Configuration</th><th>Pairs</th><th>Solve-rate difference</th><th>Cost ratio</th></tr>{compare}</table>""")
    return summary


def read_controls(output):
    try:
        return json.loads((output / "controls.json").read_text())
    except FileNotFoundError:
        raise ValueError("This benchmark has no completed controls and cannot resume live trials") from None


def resume_plan(output):
    plan = load_plan(output)
    validate_frozen_inputs(output, plan)
    result = {"version": plan["version"], "parallel": plan["parallel"]}
    if (output / "controls.json").is_file():
        eligible = {task for task, entry in read_controls(output).items() if entry["eligible"]}
    else:
        # Until the controls finish, every reviewed task could still qualify.
        eligible = {task["id"] for task in plan["tasks"]}
        result["controlsPending"] = True
    return {**result, "remaining": sum(1 for _ in work_items(output, plan, eligible))}


async def run_live(output, parallel):
    require_docker()
    plan = load_plan(output)
    controls = read_controls(output)
    validate_frozen_inputs(output, plan)
    eligible = [task for task, entry in controls.items() if entry["eligible"]]
    if not eligible:
        raise ValueError("No task passed its official controls; no model calls were made")
    if not os.environ.get("OPENAI_API_KEY", "").strip():
        raise ValueError("OPENAI_API_KEY is required for live trials; no model calls were made")
    if any(condition["decision"] for condition in plan["conditions"]) and not os.environ.get(DECISION_KEY_ENV, "").strip():
        raise ValueError(f"{DECISION_KEY_ENV} is required for the decision-model configurations; no model calls were made")
    items = list(work_items(output, plan, eligible))
    total = len(eligible) * len(plan["conditions"]) * plan["attempts"]
    done_count = [total - len(items)]

    def done(config, item):
        task, condition, attempt = item
        result = receipt(config, task, "pi" if condition["mode"] == "native-pi" else CHUNGUS_AGENT)
        done_count[0] += 1
        row = trial_row(task, condition, attempt, result)
        outcome = row["error"] or ("solved" if row["reward"] == 1 else "not solved")
        print(f"trial {done_count[0]}/{total} {task['id']} {condition['id']} attempt {attempt}: {outcome}", flush=True)
        write_report(output, plan, collect(output, plan), controls)
    pending = [(trial_config(output, plan, *item), item) for item in items]
    for config, _ in pending:
        archive_interrupted(config)
    await run_trials(pending, parallel, done)
    summary = write_report(output, plan, collect(output, plan), controls)
    print(f"report: {output / 'report.html'}", flush=True)
    return summary


@contextmanager
def inactive_run(output):
    # The frozen plan also serves as an advisory lock, released on process exit.
    with (output / "plan.json").open("rb") as plan:
        try:
            fcntl.flock(plan, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError("This benchmark is already running") from None
        yield


async def run_managed_phase(output, phase, parallel):
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    try:
        await (run_controls if phase == "controls" else run_live)(output, parallel)
    finally:
        loop.remove_signal_handler(signal.SIGTERM)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("phase", choices=("prepare", "controls", "live", "resume", "report"))
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--release", type=Path)
    parser.add_argument("--version")
    parser.add_argument("--attempts", type=int)
    parser.add_argument("--calls", type=int)
    parser.add_argument("--parallel", type=int)
    parser.add_argument("--map-builder", help="In-trial System Control map builder (openai/model or none)")
    parser.add_argument("--map-variant", choices=("plain", "criticality"))
    parser.add_argument("--map-maintainer", help="Optional in-trial map maintenance model (openai/model)")
    parser.add_argument("--map-maintainer-thinking", choices=("off", "minimal", "low", "medium", "high", "xhigh", "max"))
    parser.add_argument("--handoff-tokens", type=int, help="Optional token budget for the joint handoff arm")
    parser.add_argument("--all-conditions", action="store_true", help="Combine the full check-free decision suite and the map arms")
    parser.add_argument("--confirm-live", action="store_true", help="Explicitly approve paid model calls")
    args = parser.parse_args()
    output = args.output.resolve()
    map_flags = (args.map_builder, args.map_variant, args.map_maintainer, args.map_maintainer_thinking,
                 args.handoff_tokens)
    if (args.all_conditions or any(flag is not None for flag in map_flags)) and (args.phase != "prepare" or args.map_builder is None):
        parser.error("System Control flags require prepare with --map-builder")
    if args.map_maintainer_thinking is not None and args.map_maintainer is None:
        parser.error("--map-maintainer-thinking requires --map-maintainer")
    system_control = None
    if args.map_builder is not None:
        system_control = {"builder": args.map_builder, "variant": args.map_variant or "plain"}
        if args.handoff_tokens is not None:
            system_control["handoffTokens"] = args.handoff_tokens
        if args.all_conditions:
            system_control["allConditions"] = True
        if args.map_maintainer is not None:
            provider, separator, model = args.map_maintainer.partition("/")
            if not separator:
                parser.error("--map-maintainer must have the form openai/model")
            system_control["maintain"] = {"provider": provider, "id": model,
                                          **({"thinkingLevel": args.map_maintainer_thinking} if args.map_maintainer_thinking else {})}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", DeprecationWarning)
        if args.phase == "prepare":
            if args.release is None or args.version is None or args.attempts is None or args.parallel is None or args.parallel < 1:
                parser.error("prepare requires --release, --version, --attempts and --parallel N")
            plan = prepare(args.release.resolve(), output, args.version, args.attempts, args.calls, parallel=args.parallel,
                           system_control=system_control)
            tasks, conditions, attempts = len(plan["tasks"]), len(plan["conditions"]), plan["attempts"]
            mapped = sum("systemControl" in condition for condition in plan["conditions"])
            print(json.dumps({"tasks": tasks, "conditions": conditions, "attempts": attempts,
                              "trials": tasks * conditions * attempts,
                              **({"mapBuilds": tasks * mapped * attempts} if mapped else {})}), flush=True)
        else:
            with inactive_run(output):
                if args.phase == "resume":
                    print(json.dumps(resume_plan(output)), flush=True)
                elif args.phase == "report":
                    plan = load_plan(output)
                    write_report(output, plan, collect(output, plan), read_controls(output))
                else:
                    if args.parallel is None or args.parallel < 1:
                        parser.error(f"{args.phase} requires --parallel N")
                    if args.phase == "live" and not args.confirm_live:
                        parser.error("live requires --confirm-live")
                    asyncio.run(run_managed_phase(output, args.phase, args.parallel))


if __name__ == "__main__":
    main()
