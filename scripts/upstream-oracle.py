#!/usr/bin/env python3
"""Run the pinned Python entry points with offline chat and sample process fixtures."""

import argparse
from contextlib import ExitStack, redirect_stderr
from copy import deepcopy
from email.message import Message
from functools import wraps
from hashlib import sha256
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError


ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "reference" / "manifest.json"
FIXTURE = ROOT / "tests" / "fixtures" / "reference" / "oracle.json"
WIRE_FIXTURE = FIXTURE.with_name("openrouter-wire.json")
ESCALATION = Path("codebase/v2-current/escalation")
LIVE_CODE_BENCH = Path("codebase/livecodebench/lcb_runner")
IMPORT_FILES = {
    ESCALATION / "multiagent.py", ESCALATION / "orchestrator.py", ESCALATION / "run_bench.py",
    LIVE_CODE_BENCH / "lm_styles.py", LIVE_CODE_BENCH / "utils/extraction_utils.py",
}
LEDGER_FILES = ("task.md", "plan.md", "tasks.json", "notes.md", "solution.py", "answer.md")

SOLVE = "print(int(input()) * 2)"
WRONG = "print(int(input()) * 3)"
FINAL = "print(2 * int(input()))"


def reply(role, text, finish_reason="stop", **metadata):
    return {"role": role, "text": text, "finishReason": finish_reason, **metadata}


def manager(next_task="", *, status="continue", tasks=""):
    return reply("primary_manage", f"### STATUS\n{status}\n### NEXT\n{next_task}\n### TASKS\n{tasks}")


def worker(n, code=SOLVE, notes="Verified the approach.", next_steps="", *, finish_reason="stop"):
    role = f"worker:{n}" if n else "finalize"
    fenced = f"```python\n{code}\n```" if code else ""
    text = f"### CODE\n{fenced}\n### NOTES\n{notes}\n### NEXT\n{next_steps}\n### STATUS\nsolved"
    return reply(role, text, finish_reason)


def plan_and_ideation():
    return [
        reply("primary_plan", (
            "<think>Ignore this.</think>\n### PLAN\nDiscarded earlier plan.\n"
            "**PLAN**:\nRead one integer. Double it. Print the result.\n"
            "TASKS:\n- Convert Input\n1) convert input\n* Check output"
        )),
        reply("ideation", (
            "### NOTES\nDirect arithmetic versus bit shifting.\n"
            "```python\nprint(value)\n```\n### NEXT\n- Try arithmetic\n- ```code```"
        )),
    ]


def sample(inp="4\n", output="8\n", testtype="stdin"):
    return {"testtype": testtype, "input": inp, "output": output}


def process(inp="4\n", stdout="8\n", stderr="", returncode=0):
    return {"input": inp, "stdout": stdout, "stderr": stderr, "returncode": returncode}


def case(case_id, turns, *, prelude=None, samples=(), processes=(), mode="gvs5h-v2",
         model="offline/reference-model", starter="", strict="auto"):
    if prelude is None:
        prelude = plan_and_ideation() if mode == "gvs5h-v2" else []
    question = ("Given one integer, print its doubled value."
                if not starter else "Return the doubled value of the input integer.")
    return {
        "id": case_id,
        "mode": mode,
        "model": model,
        "maxRounds": 10,
        "strictFormat": strict,
        "task": {"questionContent": question, "starterCode": starter, "publicSamples": list(samples)},
        "replies": [*prelude, *turns],
        "sampleProcesses": list(processes),
    }


def cases():
    done = manager(status="done")
    same_task = manager("Convert Input")
    normal_start = manager("* Convert Input", tasks="- [in progress] Convert Input\n- [todo] Verify λ")
    call_based = "class Solution:\n    def double(self, value: int) -> int:\n        pass"
    nonempty = worker(1)

    yield case(
        "normal",
        [normal_start, worker(1, next_steps="- none\n* Compare boundary cases"),
         manager(status="DONE and reviewed", tasks="- [done] Convert Input\n- [WIP] Verify λ")],
        samples=[sample(), sample("0\n", "0\n", "TestType.STDIN")],
        processes=[process(stdout="  8\n "), process("0\n", "0\n")],
    )
    yield case(
        "single",
        [reply("single", f"<think>private</think>\n```python\n{WRONG}\n```\n"
                         f"```Python\n{SOLVE}\n```\n", reasoning="Ignored logical metadata.")],
        mode="single", samples=[sample()],
    )
    yield case("single-unfenced", [reply("single", SOLVE)], mode="single", starter=call_based)
    yield case(
        "unsupported",
        [same_task, worker(1, "class Solution:\n    def double(self, value):\n        return value * 2"), done],
        samples=[sample("[4]", "8", "functional")], starter=call_based,
    )
    yield case(
        "repair",
        [same_task, worker(1, WRONG, notes="Assumed the multiplier was 3."), done,
         worker(2, SOLVE, notes="Corrected multiplier."), done],
        samples=[sample("4\n'quote'\t", '8\n"double"')],
        processes=[process("4\n'quote'\t", "12\n"), process("4\n'quote'\t", '8\n"double"')],
    )
    yield case(
        "repeated",
        [same_task, nonempty, manager("  cONVERT iNPUT  "), worker(0, FINAL)],
    )
    yield case(
        "empty-next",
        [same_task, nonempty, manager(tasks="- [done] Convert Input"), worker(0, FINAL)],
        samples=[sample()], processes=[process()],
    )
    yield case(
        "round-cap",
        [manager("Round 1"),
         *[turn for i in range(1, 11) for turn in (worker(i, notes=f"Round {i} notes."), manager(f"Round {i + 1}"))],
         worker(0, FINAL)],
    )
    cutoff = worker(1, notes="Discard these notes.", next_steps="- Consider an alternative", finish_reason="length")
    cutoff["text"] = f"<think>ignore</think>\n{cutoff['text']}\n{'🦜' * 3600}\n{'λ' * 5600}"
    cutoff["reasoning"] = "Separate transport metadata, absent from the cutoff prompt."
    yield case(
        "cutoff",
        [same_task, cutoff, reply("cutoff_summary", f"<think>hide digest</think>\n{'é' * 510}"), done],
        samples=[sample()], processes=[process()],
    )
    yield case(
        "cutoff-empty-digest",
        [same_task, reply("worker:1", "<think>the only partial text</think>", "length"),
         reply("cutoff_summary", "<think>hidden digest</think>"), same_task, worker(0, FINAL)],
    )
    yield case(
        "cutoff-finalizer",
        [same_task, nonempty, same_task,
         worker(0, FINAL, notes="Discard these finalizer notes.", finish_reason="length")],
        samples=[sample()], processes=[process()],
    )
    yield case(
        "long-notes",
        [manager("Build 🐍"), worker(1, notes=f"{'🦎' * 7999}éOUTSIDE"),
         manager(status="done", tasks="\n".join(
             f"{index + 1}) [w_i_p] Curation 🐍 {index}" for index in range(15)
         ))],
        prelude=[
            reply("primary_plan", f"### PLAN\n{'🐍' * 3999}λOUTSIDE\n### TASKS\n" + "\n".join(
                f"- Seed {index} 🚀" for index in range(15)
            )),
            reply("ideation", f"### NOTES\n```code```{'🦕' * 8010}\n### NEXT\n- Another option"),
        ],
    )
    yield case(
        "malformed",
        [reply("primary_manage", "Choose a good task, please."),
         reply("worker:1", f"```Python\n{WRONG}\n```\n### NOTES\nNotes still count."),
         manager("Read again"), reply("worker:2", f"Useful preface\n```\n{SOLVE}\n```"),
         done],
        prelude=[reply("primary_plan", " Unformatted plan. "), reply("ideation", " Plain ideation. ")],
    )
    yield case(
        "empty-worker",
        [manager(), nonempty, manager("Check output"), reply("worker:2", ""), done],
        samples=[sample()], processes=[process()],
    )
    yield case(
        "done-without-candidate",
        [done, reply("worker:1", "### NOTES\nNo candidate after trying."), done, reply("finalize", "")],
        prelude=[reply("primary_plan", "### PLAN\nNo tasks listed."), reply("ideation", "### NOTES\nNo proposals.")],
    )
    yield case(
        "finalizer-failure",
        [same_task, nonempty, same_task, reply("finalize", "### NOTES\nFinal review was inconclusive.")],
        strict="1",
    )
    yield case(
        "stale-failure",
        [same_task, worker(1, WRONG), manager("Try again", status="done"), reply("worker:2", ""), done],
        samples=[sample()], processes=[process(stdout="12\n")],
    )
    yield case(
        "identical-write",
        [same_task, nonempty, manager("Check output"), worker(2), done],
        samples=[sample()], processes=[process(), process()], model="offline/muse", strict="0",
    )
    yield case(
        "sample-errors",
        [same_task, nonempty, manager("Fix errors"), worker(2, FINAL), done],
        samples=[sample("x" * 610, "a" * 410), sample("0\n", "0\n"), sample()],
        processes=[
            process("x" * 610, "", "E" * 210, 1), {"input": "0\n", "timeout": True}, process(returncode=1),
            process("x" * 610, "a" * 410), process("0\n", "0\n"), process(),
        ],
    )
    yield case(
        "sample-timeout",
        [same_task, nonempty, same_task, worker(0, FINAL)],
        samples=[sample()], processes=[{"input": "4\n", "timeout": True}],
    )
    yield case(
        "strict",
        [same_task, nonempty, done],
        model="offline/glimmer", strict="auto",
    )


def ledger(directory):
    return {
        name: (directory / name).read_bytes().decode("utf-8")
        for name in LEDGER_FILES
        if (directory / name).is_file()
    }


def ledger_hashes(directory):
    return {name: sha256(value.encode("utf-8")).hexdigest() for name, value in ledger(directory).items()}


def run_case(source, bench, inference, extract, scenario):
    reply_index = 0
    process_index = 0
    active_role = None
    requests, transitions, verifications, logs = [], [], [], []
    replies = scenario["replies"]
    sample_processes = scenario["sampleProcesses"]
    sample_cases = scenario["task"]["publicSamples"]
    original_chat = source._chat
    original_feedback = source._sample_feedback

    def logical_call(model, messages, temperature=0.2, meta=None):
        nonlocal reply_index
        if reply_index >= len(replies):
            raise SystemExit(f"{scenario['id']}: unexpected {active_role} call")
        scripted = replies[reply_index]
        reply_index += 1
        if scripted["role"] != active_role:
            raise SystemExit(f"{scenario['id']}: expected {scripted['role']}, observed {active_role}")
        requests.append({"role": active_role, "model": model, "temperature": temperature, "messages": deepcopy(messages)})
        meta["finish_reason"] = scripted["finishReason"]
        if "reasoning" in scripted:
            meta["reasoning"] = scripted["reasoning"]
        return scripted["text"]

    def trace_role(workspace, role, messages, temperature, meta=None):
        nonlocal active_role
        active_role = role
        return original_chat(workspace, role, messages, temperature, meta=meta)

    def sample_process(args, *, input, capture_output, text, timeout):
        nonlocal process_index
        if (len(args) != 2 or args[0] != sys.executable or Path(args[1]).name != "solution.py"
                or not capture_output or not text or timeout != 10):
            raise SystemExit(f"{scenario['id']}: unexpected verifier process arguments")
        if process_index >= len(sample_processes):
            raise SystemExit(f"{scenario['id']}: unexpected verifier subprocess")
        scripted = sample_processes[process_index]
        process_index += 1
        if input != scripted["input"]:
            raise SystemExit(f"{scenario['id']}: unexpected verifier input {input!r}")
        if scripted.get("timeout"):
            raise subprocess.TimeoutExpired(args, timeout)
        return SimpleNamespace(stdout=scripted["stdout"], stderr=scripted["stderr"], returncode=scripted["returncode"])

    def trace_feedback(result):
        feedback = original_feedback(result)
        verifications[-1]["feedback"] = feedback
        return feedback

    def trace_transition(symbol, workspace_index):
        original = getattr(source, symbol)

        @wraps(original)
        def traced(*args, **kwargs):
            workspace = Path(args[workspace_index])
            observation = {"symbol": symbol, "before": ledger_hashes(workspace)}
            transitions.append(observation)
            last_process = process_index
            result = original(*args, **kwargs)
            observation["after"] = ledger_hashes(workspace)
            observation["decision"] = deepcopy(result)
            if symbol == "_run_samples":
                verifications.append({
                    "candidate": (workspace / "solution.py").read_bytes().decode("utf-8"),
                    "cases": sample_cases,
                    "processes": sample_processes[last_process:process_index],
                    "result": result,
                    "feedback": "",
                })
            return result

        return traced

    task = scenario["task"]
    problem = bench.build_code_prompt(SimpleNamespace(question_content=task["questionContent"],
                                                      starter_code=task["starterCode"]))
    tests = [SimpleNamespace(**item) for item in sample_cases]
    solve = source.single_solve if scenario["mode"] == "single" else source.multiagent_solve
    status = {}
    with tempfile.TemporaryDirectory(prefix="chungus-oracle-") as directory, ExitStack() as patches:
        patches.enter_context(patch.multiple(
            source, WS_ROOT=directory, MODEL=scenario["model"], MAX_ITERS=scenario["maxRounds"],
            STRICT_FORMAT=scenario["strictFormat"], chat=logical_call, _chat=trace_role,
            _sample_feedback=trace_feedback, subprocess=SimpleNamespace(
                run=sample_process, TimeoutExpired=subprocess.TimeoutExpired,
            ),
        ))
        patches.enter_context(patch("urllib.request.urlopen", side_effect=AssertionError("network disabled in oracle")))
        for symbol, workspace_index in (
            ("_primary_plan", 2), ("_ideation_worker", 2), ("_primary_manage", 2), ("_worker", 2),
            ("_summarize_cutoff", 0), ("_run_samples", 0), ("_save_tasks", 0),
        ):
            patches.enter_context(patch.object(source, symbol, trace_transition(symbol, workspace_index)))
        raw = solve(problem, inference.CODE_SPEC, log=logs.append, status_out=status, tests=tests)
        workspace = Path(status.pop("ws"))
        final_ledger = ledger(workspace)
        transcript = [
            json.loads(line)
            for line in (workspace / "transcript.jsonl").read_text(encoding="utf-8").splitlines()
        ]

    if reply_index != len(replies) or process_index != len(sample_processes):
        raise SystemExit(f"{scenario['id']}: unused replies or sample processes")
    calls = [entry for entry in transcript if not entry.get("_meta")]
    for request, call in zip(requests, calls, strict=True):
        if request["role"] != call["role"] or request["messages"] != call["request"]:
            raise SystemExit(f"{scenario['id']}: source transcript differs from the observed request")
    submission = extract(raw)
    return {
        **scenario,
        "expected": {
            "requests": requests,
            "ledger": final_ledger,
            "raw": raw,
            "submission": submission,
            "finishReason": calls[-1]["finish_reason"],
            "truncatedCalls": sum(call["finish_reason"] == "length" for call in calls),
            "nCalls": len(calls),
            "sourceStatus": status,
            "benchmarkStatus": bench._classify_status(bool(submission.strip()), status),
            "transitions": transitions,
            "verifications": verifications,
            "logs": logs,
        },
    }


def wire_cases():
    def completion(provider, content, *, reason="stop", tokens=32, reasoning=""):
        return {"body": {
            "provider": provider,
            "choices": [{"finish_reason": reason, "message": {"content": content, "reasoning_content": reasoning}}],
            "usage": {"prompt_tokens": 14, "completion_tokens": tokens},
        }}

    def failure(status, text, headers=None):
        return {"status": status, "text": text, "headers": headers or {}}

    def scenario(case_id, responses, *, providers=(), reasoning="none", max_tokens=128000):
        return {
            "id": case_id,
            "profile": {"providers": list(providers), "reasoning": reasoning, "maxTokens": max_tokens},
            "model": "openrouter:offline/wire-model",
            "temperature": 0.3,
            "messages": [{"role": "system", "content": "Solve exactly."}, {"role": "user", "content": "Double λ."}],
            "responses": responses,
        }

    yield scenario("default-reasoning-disabled", [completion("Mock", "Canned answer.")])
    yield scenario(
        "provider-order-and-short-cap",
        [{"body": {"provider": "Mock A", "choices": [], "error": "unavailable"}},
         completion("Mock B", "Discarded partial answer.", reason="length", tokens=16000),
         completion("Mock C", "Canned answer.")],
        providers=["Mock A", "Mock B", "Mock C"], reasoning="budget:4096",
    )
    yield scenario(
        "context-and-rate-limit",
        [failure(429, "rate-limited", {"retry-after": "2"}), failure(400, "maximum context length exceeded"),
         failure(503, "unavailable"), completion("Mock", "Canned answer.")], reasoning="high",
    )
    yield scenario(
        "reasoning-only-at-cap",
        [completion("Mock", None, reason="length", tokens=117000, reasoning="Canned partial reasoning.")],
    )
    yield scenario("nonretryable", [failure(401, "invalid key")])
    yield scenario("context-floor", [failure(400, "maximum context length exceeded")] * 5)
    yield scenario("exhausted-empty", [completion(None, "  ")] * 16)
    yield scenario(
        "provider-default-and-no-cap", [completion("Mock", "Canned answer.")],
        reasoning="provider-default", max_tokens=0,
    )


def run_wire_case(inference, scenario):
    profile = scenario["profile"]
    requests, waits = [], []

    def fake_urlopen(request, *, timeout):
        index = len(requests)
        requests.append({
            "url": request.full_url, "method": request.get_method(), "timeout": timeout,
            "headers": dict(request.header_items()), "body": request.data.decode("utf-8"),
        })
        if index >= len(scenario["responses"]):
            raise OSError("unexpected additional request in wire fixture")
        scripted = scenario["responses"][index]
        if "status" in scripted:
            headers = Message()
            for key, value in scripted["headers"].items():
                headers[key] = value
            raise HTTPError(request.full_url, scripted["status"], "scripted HTTP error", headers,
                            BytesIO(scripted["text"].encode("utf-8")))
        return BytesIO(json.dumps(scripted["body"]).encode("utf-8"))

    diagnostics = StringIO()
    metadata = {}
    with (patch.multiple(inference, OPENROUTER_API_KEY="offline-fixture-key",
                         OPENROUTER_PROVIDERS=profile["providers"], OPENROUTER_REASONING=profile["reasoning"],
                         CLOUD_MAX_TOKENS=profile["maxTokens"], time=SimpleNamespace(sleep=waits.append)),
          patch("urllib.request.urlopen", new=fake_urlopen), redirect_stderr(diagnostics)):
        answer = inference.chat(scenario["model"], scenario["messages"], temperature=scenario["temperature"], meta=metadata)

    if len(requests) != len(scenario["responses"]):
        raise SystemExit(f"{scenario['id']}: planned {len(scenario['responses'])} wire calls, observed {len(requests)}")
    return {**scenario, "expected": {
        "requests": requests, "waits": waits, "answer": answer, "metadata": metadata,
        "diagnostics": diagnostics.getvalue().splitlines(),
    }}


def prepare_imports(source_root, manifest, import_root):
    for name, expected_hash in manifest["sha256"].items():
        relative = Path(name)
        path = source_root / relative
        if not path.is_file():
            raise SystemExit(f"Missing or different pinned source: {path}. Run scripts/fetch-reference.py.")
        data = path.read_bytes()
        if sha256(data).hexdigest() != expected_hash:
            raise SystemExit(f"Missing or different pinned source: {path}. Run scripts/fetch-reference.py.")
        if relative in IMPORT_FILES:
            destination = import_root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
    sys.dont_write_bytecode = True
    sys.path.insert(0, str(import_root / ESCALATION))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="directory containing the pinned source")
    parser.add_argument("--transport", action="store_true", help="observe historical OpenRouter requests through fake HTTP")
    parser.add_argument("--case", help="emit one case from the selected oracle")
    output = parser.add_mutually_exclusive_group()
    output.add_argument("--check", action="store_true", help="compare with the committed fixture")
    output.add_argument("--output", type=Path, help="write the generated fixture")
    args = parser.parse_args()
    if args.check and args.case:
        parser.error("--check compares the complete fixture")
    scenarios = list(wire_cases() if args.transport else cases())
    if args.case and args.case not in {scenario["id"] for scenario in scenarios}:
        parser.error(f"unknown case {args.case!r} for the selected oracle")

    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))["gvs5h"]
    commit = manifest["commit"]
    source_root = args.source or ROOT / "runs" / "reference" / commit
    with tempfile.TemporaryDirectory(prefix="chungus-oracle-source-") as directory, patch.dict(os.environ, {}, clear=True):
        prepare_imports(source_root.resolve(), manifest, Path(directory))
        import orchestrator

        if args.transport:
            def run(scenario):
                return run_wire_case(orchestrator, scenario)
        else:
            import multiagent
            import run_bench
            from lcb_runner.lm_styles import LMStyle
            from lcb_runner.utils.extraction_utils import extract_code

            def extract(raw):
                return extract_code(raw, LMStyle.ClaudeCode)

            def run(scenario):
                return run_case(multiagent, run_bench, orchestrator, extract, scenario)

        observed = [run(scenario) for scenario in scenarios if args.case is None or args.case == scenario["id"]]

    data = (json.dumps({"schemaVersion": 1, "sourceCommit": commit, "cases": observed},
                       ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if args.check:
        fixture = WIRE_FIXTURE if args.transport else FIXTURE
        if not fixture.is_file() or fixture.read_bytes() != data:
            parser.exit(1, f"Upstream output differs from {fixture}\n")
        kind = "wire" if args.transport else "reference"
        print(f"Verified {len(observed)} actual Python {kind} traces at {commit}")
    elif args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(data)
    else:
        sys.stdout.buffer.write(data)


if __name__ == "__main__":
    main()
