#!/usr/bin/env python3
"""Exercise Chungus in installed Pi with a replay and a loopback model."""

import argparse
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
from queue import Empty, Queue
from shlex import join
import subprocess
import tempfile
from threading import Thread
from time import monotonic


ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "reference" / "oracle.json"
EXTENSION = ROOT / "dist" / "extensions" / "index.js"
LOCAL_PROVIDER = ROOT / "tests" / "fixtures" / "pi-local-provider.mjs"
TIMEOUT = 30
PROVIDER = "chungus-smoke"
MODEL = "test-model"
COMMANDS = {"chungus", "chungus-status", "chungus-inspect", "chungus-cancel", "chungus-resume"}
READ_TOOLS = {"repo_list", "repo_read", "repo_search"}
WRITE_TOOLS = READ_TOOLS | {"repo_write", "repo_edit", "repo_remove"}
COUNTER_TASK = "Set counter.txt to after."
PAPER_TASK = "Return the paper smoke marker."
PAPER_CODE = 'print("paper smoke marker")'


class LocalModel(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        server = self.server
        try:
            assert self.path == "/v1/chat/completions", self.path
            assert self.headers.get("Authorization") == "Bearer chungus-local-test"
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert body["model"] == MODEL and body["stream"] is True, body
            index = len(server.requests)
            marker, expected_tools, reply = server.responses[index]
            messages = body["messages"]
            user = next(message["content"] for message in messages if message["role"] == "user")
            assert marker in json.dumps(user), (marker, user)
            tools = {item["function"]["name"] for item in body.get("tools", [])}
            assert tools == expected_tools, (tools, expected_tools)
            tool_results = [message["content"] for message in messages if message["role"] == "tool"]
            assert bool(tool_results) == (index == 4), tool_results
            if index == 4:
                assert "Wrote counter.txt" in json.dumps(tool_results), tool_results
            server.requests.append(body)
        except (AssertionError, KeyError, ValueError, IndexError, StopIteration) as error:
            server.errors.append(repr(error))
            self.send_error(400, "Unexpected local model request")
            return

        if reply == "write":
            delta = {"tool_calls": [{"index": 0, "id": "call_counter", "type": "function", "function": {
                "name": "repo_write", "arguments": json.dumps({"path": "counter.txt", "text": "after\n"}),
            }}]}
            finish = "tool_calls"
        else:
            delta = {"content": reply if isinstance(reply, str) else json.dumps(reply)}
            finish = "stop"
        frame = {"id": f"chatcmpl-fixture-{index}", "object": "chat.completion.chunk", "created": 1, "model": MODEL,
                 "choices": [{"index": 0, "delta": {"role": "assistant", **delta}, "finish_reason": finish}],
                 "usage": {"prompt_tokens": 15, "completion_tokens": 8, "total_tokens": 23}}
        data = f"data: {json.dumps(frame)}\n\ndata: [DONE]\n\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def prepare_repository(project, env):
    repository = project / "source"
    repository.mkdir()
    (repository / "counter.txt").write_text("before\n", encoding="utf-8")

    def git(*args):
        result = subprocess.run(
            ["git", "-C", str(repository), "-c", "core.hooksPath=/dev/null", *args],
            env={**env, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull},
            check=True, text=True, capture_output=True, timeout=TIMEOUT,
        )
        return result.stdout.strip()

    git("init", "-q", "--template=")
    git("add", "counter.txt")
    git("-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "smoke fixture")
    config = project / "repo-config.json"
    config.write_text(json.dumps({"repo": {"allowedPaths": ["counter.txt"]}, "maxCalls": 6}), encoding="utf-8")
    return repository, config, git


def replay_args(output):
    return ["--mode", "gvs5h-v2", "--replay", str(FIXTURE), "--case", "repair", "--output", str(output)]


def check_artifacts(directory, candidate):
    attempt = directory / "attempts" / "initial"
    outcome = json.loads((attempt / "outcome.json").read_text(encoding="utf-8"))
    assert outcome["calls"] == 7 and outcome["rounds"] == 2, outcome
    assert outcome["reason"] == "done" and outcome["status"] == "not_graded", outcome
    verification = outcome["verification"]["result"]
    assert verification["ran"] and verification["passed"] == verification["total"] == 1, verification
    assert (attempt / "candidate" / "solution.py").read_bytes() == candidate
    assert outcome["candidateSha256"] == sha256(candidate).hexdigest()
    return outcome


def check_pi(pi, extension, project, env, candidate):
    pi_output = project / "pi-runs"
    invocation = [
        str(pi), "--offline", "--no-session", "--no-approve", "--no-skills", "--no-mcp",
        "--no-context-files", "--no-extensions", "--no-tools", "--no-prompt-templates",
        "--agent-dir", str(project / "agent"), "--model", f"{PROVIDER}/{MODEL}",
        "-e", str(LOCAL_PROVIDER), "-e", str(extension), "--mode", "rpc",
    ]
    stream = Queue()
    events = []

    with tempfile.TemporaryFile(mode="w+t", encoding="utf-8") as stderr, subprocess.Popen(
        invocation, cwd=project, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=stderr, encoding="utf-8",
    ) as process:

        def receive():
            try:
                for line in process.stdout:
                    stream.put(line)
            finally:
                stream.put(None)

        reader = Thread(target=receive, daemon=True)
        reader.start()

        def next_event(deadline):
            try:
                line = stream.get(timeout=max(0, deadline - monotonic()))
            except Empty:
                raise TimeoutError("Pi RPC event timed out") from None
            if line is None:
                raise RuntimeError("Pi RPC stopped before returning the expected event")
            event = json.loads(line)
            events.append(event)
            return event

        def rpc(method, **payload):
            request_id = str(len(events))
            process.stdin.write(json.dumps({"type": method, "id": request_id, **payload}) + "\n")
            process.stdin.flush()
            deadline = monotonic() + TIMEOUT
            while True:
                event = next_event(deadline)
                if event.get("type") == "response" and event.get("id") == request_id:
                    assert event["success"], event
                    return event.get("data")

        def notify(message):
            return message.get("type") == "extension_ui_request" and message.get("method") == "notify"

        def command_notice(message):
            start = len(events)
            rpc("prompt", message=message)
            notices = [event for event in events[start:] if notify(event)]
            assert len(notices) == 1, notices
            return notices[0]

        def command_json(message):
            notice = command_notice(message)
            assert notice["notifyType"] == "info", notice
            return json.loads(notice["message"])

        def run_chungus(arguments, output, mode):
            start = len(events)
            rpc("prompt", message=join(["/chungus", *arguments]))
            deadline = monotonic() + TIMEOUT
            index = start
            while True:
                event = events[index] if index < len(events) else next_event(deadline)
                index += 1
                if notify(event) and event["message"].startswith("Chungus completed. Artifacts at "):
                    break
                if notify(event) and event["notifyType"] in ("error", "warning"):
                    raise AssertionError(event)
            assert len([event for event in events[start:] if notify(event)
                        and event["message"].startswith("Started Chungus ")]) == 1
            statuses = list(output.glob("*/status.json"))
            assert len(statuses) == 1, statuses
            status = command_json("/chungus-status")
            assert status["mode"] == mode and status["state"] == "completed", status
            assert statuses[0] == output / status["id"] / "status.json", status
            return status, statuses[0].parent

        try:
            listing = rpc("get_commands")
            assert {cmd["name"] for cmd in listing["commands"] if cmd["source"] == "extension"} == COMMANDS, listing
            before = rpc("get_state")
            model = before["model"]
            assert (model["provider"], model["id"]) == (PROVIDER, MODEL), model
            assert model["baseUrl"] == f"http://127.0.0.1:{env['CHUNGUS_SMOKE_PORT']}/v1", model
            assert not before["isStreaming"] and before["pendingMessageCount"] == 0, before
            assert rpc("get_messages")["messages"] == [], before
            assert not pi_output.exists() and not (project / "runs").exists()
            assert not [event for event in events if notify(event)], events

            status, directory = run_chungus(replay_args(pi_output), pi_output, "gvs5h-v2")
            outcome = check_artifacts(directory, candidate)
            lookup = [status["id"], "--output", str(pi_output)]
            assert command_json(join(["/chungus-status", *lookup])) == status
            inspection = command_json(join(["/chungus-inspect", *lookup]))
            assert inspection["status"] == status and inspection["outcome"] == outcome, inspection
            missing = command_notice(join(["/chungus-status", status["id"], "--output", str(project / "missing")]))
            assert missing["notifyType"] == "error" and "Run not found" in missing["message"], missing

            repository, config, git = prepare_repository(project, env)
            repo_output = project / "repo-runs"
            repo_arguments = ["--mode", "pi-gvs5h", "--repo", str(repository), "--config", str(config),
                              "--output", str(repo_output), "--live", "--allow-private-repo", "--", COUNTER_TASK]
            status, directory = run_chungus(repo_arguments, repo_output, "pi-gvs5h")
            assert status["calls"] == 6, status
            outcome = json.loads((directory / "attempts/initial/outcome.json").read_text(encoding="utf-8"))
            assert outcome["rounds"] == 1 and outcome["termination"] == "manager_done_unverified", outcome
            assert outcome["changedFiles"] == ["counter.txt"], outcome
            patch = directory / "attempts/initial/candidate/change.patch"
            assert sha256(patch.read_bytes()).hexdigest() == outcome["candidateSha256"], outcome
            assert "\n-before\n+after\n" in patch.read_text(encoding="utf-8")
            git("apply", "--check", str(patch))
            assert git("status", "--porcelain") == ""
            assert (repository / "counter.txt").read_text(encoding="utf-8") == "before\n"
            resolved = json.loads((directory / "config.resolved.json").read_text(encoding="utf-8"))
            assert (resolved["provider"], resolved["model"]) == (PROVIDER, MODEL), resolved

            task_file = project / "paper-task.txt"
            task_file.write_text(PAPER_TASK, encoding="utf-8")
            paper_output = project / "paper-runs"
            paper_arguments = ["--mode", "single", "--task-file", str(task_file), "--output", str(paper_output), "--live"]
            status, directory = run_chungus(paper_arguments, paper_output, "single")
            assert status["calls"] == 1, status
            assert (directory / "attempts/initial/candidate/solution.py").read_text(encoding="utf-8") == PAPER_CODE

            after = rpc("get_state")
            assert after["model"] == before["model"] and after["thinkingLevel"] == before["thinkingLevel"], after
            assert after["sessionId"] == before["sessionId"] and after["pendingMessageCount"] == 0, after
            assert after["messageCount"] == 0 and rpc("get_messages")["messages"] == [], after
            assert not [event for event in events if event["type"] in ("agent_start", "message_start")]
        except Exception:
            stderr.seek(0)
            details = stderr.read().strip()
            if details:
                print(f"Pi stderr: {details}")
            raise
        finally:
            process.stdin.close()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
            reader.join(timeout=5)

        assert process.returncode == 0, process.returncode
    print("Pi completed the upstream repair replay, a repository patch, and a single-solve paper case.")
    print("The localhost model and parent session stayed selected and unchanged.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", type=Path, default=ROOT / "node_modules" / ".bin" / "pi", help="Pi 1.7.0 executable")
    parser.add_argument("--extension", type=Path, default=EXTENSION, help="Path to the built Chungus extension")
    args = parser.parse_args()
    # Preserve the local launcher path because npm may point it to version-specific wrappers.
    pi = args.pi.absolute()
    extension = args.extension.absolute()
    if not all(path.is_file() for path in (FIXTURE, LOCAL_PROVIDER, extension, pi)):
        parser.error("Run npm ci and npm run build to prepare the fixture and Pi extension.")
    env = {"PATH": os.environ.get("PATH", os.defpath)}
    version = subprocess.check_output([str(pi), "--offline", "--version"], env=env, encoding="utf-8", timeout=TIMEOUT).strip()
    assert version == "1.7.0", f"Expected Pi 1.7.0, got {version!r}"
    repair = next(case for case in json.loads(FIXTURE.read_text(encoding="utf-8"))["cases"] if case["id"] == "repair")
    candidate = repair["expected"]["submission"].encode("utf-8")
    with tempfile.TemporaryDirectory(prefix="chungus smoke ") as scratch, ThreadingHTTPServer(("127.0.0.1", 0), LocalModel) as server:
        server.responses = [
            ("strategy", READ_TOOLS, {"plan": "Edit the counter", "tasks": [COUNTER_TASK]}),
            ("alternative approaches", READ_TOOLS, {"notes": "One file edit"}),
            ("one concrete task", READ_TOOLS, {"action": "continue", "next": COUNTER_TASK, "tasks": []}),
            ("Work on", WRITE_TOOLS, "write"),
            ("Work on", WRITE_TOOLS, {"notes": "Updated the counter", "summary": "Edited one file"}),
            ("one concrete task", READ_TOOLS, {"action": "done", "next": "", "tasks": []}),
            (PAPER_TASK, set(), f"```python\n{PAPER_CODE}\n```"),
        ]
        server.requests = []
        server.errors = []
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            check_pi(pi, extension, Path(scratch), {
                **env, "CHUNGUS_SMOKE_PORT": str(server.server_port),
                "NODE_OPTIONS": f"--import={LOCAL_PROVIDER.as_uri()}",
            }, candidate)
        finally:
            server.shutdown()
            thread.join(timeout=TIMEOUT)
            assert not server.errors, server.errors
        assert len(server.requests) == len(server.responses), len(server.requests)


if __name__ == "__main__":
    main()
