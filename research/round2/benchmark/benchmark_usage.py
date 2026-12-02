"""Tokens and cost for one trial, read from the agent's own records. No price is built in.

Standalone Pi writes its JSON event stream (`pi.txt`); Chungus writes its run journal (`chungus-events.jsonl`).
Both record each model call's provider, model, tokens and cost. Each call's cost comes from, in order:

- `billed`: the provider reported the charge;
- `override`: the benchmark settings give a price for that provider/model (USD per million tokens);
- `catalog`: Pi's catalog price, when it is not zero;
- `unpriced`: no price. The call's tokens are still counted, and the trial's cost is marked incomplete.

A token count a call did not report makes the total unknown, never zero. Chungus's decision-model calls (role
`decision:<purpose>`) are also totalled on their own.
"""
import json

TOKENS = ("input", "output", "cacheRead", "cacheWrite")


def _number(value):
    return value if type(value) in (int, float) and value >= 0 else None


def json_lines(text):
    """The JSON objects in a log of one event per line. Only "\n" ends a line: JSON.stringify leaves U+2028, U+2029 and
    U+0085 unescaped inside strings, and str.splitlines would split an event on them."""
    for line in (text or "").split("\n"):
        try:
            value = json.loads(line)
        except json.JSONDecodeError:
            continue  # installer and command-line diagnostics
        if isinstance(value, dict):
            yield value


def _call(provider, model, tokens, billed, catalog, role=None):
    tokens = {key: _number(tokens.get(key)) for key in TOKENS}
    no_tokens = all(value == 0 for value in tokens.values())
    # A zero catalog price is a missing price, unless the call used no tokens at all.
    catalog = catalog if catalog is not None and (catalog > 0 or no_tokens) else None
    return {"model": f"{provider}/{model}", "role": role, **tokens, "billedUsd": billed, "catalogUsd": catalog}


def pi_calls(text):
    """Standalone Pi's assistant messages, or None when there is no record."""
    if text is None:
        return None
    calls = []
    for event in json_lines(text):
        message = event.get("message")
        if event.get("type") != "message_end" or not isinstance(message, dict) or message.get("role") != "assistant":
            continue
        usage = message.get("usage") if isinstance(message.get("usage"), dict) else {}
        cost = usage.get("cost") if isinstance(usage.get("cost"), dict) else {}
        total = _number(cost.get("total"))
        billed = total if cost.get("totalFromProvider") is True else None
        calls.append(_call(message.get("provider"), message.get("model"), usage, billed, None if billed is not None else total))
    return {"calls": calls, "unsettled": 0}


def chungus_calls(text):
    """Chungus's settled model calls and the number it started but never settled, or None when there is no record."""
    if text is None:
        return None
    calls, started, ended = [], {}, set()
    for event in json_lines(text):
        if event.get("type") == "inference_start":
            started[event.get("id")] = event.get("role")
        elif event.get("type") == "inference_end":
            ended.add(event.get("id"))
            usage = event.get("usage") if isinstance(event.get("usage"), dict) else {}
            tokens = {"input": usage.get("inputTokens"), "output": usage.get("outputTokens"),
                      "cacheRead": usage.get("cacheReadTokens"), "cacheWrite": usage.get("cacheWriteTokens")}
            calls.append(_call(event.get("provider"), event.get("model"), tokens,
                               _number(usage.get("billedUsd")), _number(usage.get("estimatedUsd")), started.get(event.get("id"))))
    return {"calls": calls, "unsettled": len(set(started) - ended)}


def chungus_decisions(text):
    """How Chungus made each decision (by the decision model, from cache, or a fallback reason), or None if it made none."""
    by_reason, by_purpose = {}, {}
    for event in json_lines(text):
        if event.get("type") != "decision":
            continue
        reason, purpose = str(event.get("reason")), str(event.get("purpose"))
        by_reason[reason] = by_reason.get(reason, 0) + 1
        counts = by_purpose.setdefault(purpose, {})
        counts[reason] = counts.get(reason, 0) + 1
    if not by_reason:
        return None
    return {"byReason": dict(sorted(by_reason.items())),
            "byPurpose": {purpose: dict(sorted(counts.items())) for purpose, counts in sorted(by_purpose.items())}}


def _price(call, prices):
    if call["billedUsd"] is not None:
        return call["billedUsd"], "billed"
    price = prices.get(call["model"])
    if price is not None and all(call[key] is not None for key in TOKENS):
        return sum(call[key] * price[key] for key in TOKENS) / 1e6, "override"
    if call["catalogUsd"] is not None:
        return call["catalogUsd"], "catalog"
    return None, "unpriced"


def _add(total, value):
    return None if total is None or value is None else total + value


def trial_usage(record, prices):
    """Totals and a per-model breakdown for one trial's calls (`pi_calls` or `chungus_calls`)."""
    if record is None:
        return {"calls": None, "unsettledCalls": None, "inputTokens": None, "outputTokens": None, "cacheReadTokens": None,
                "cacheWriteTokens": None, "costUsd": None, "costComplete": False, "costSources": [], "unpricedCalls": None,
                "decisionCalls": None, "decisionCostUsd": None, "decisionCostComplete": False, "byModel": {}}
    totals = {"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0}
    by_model, sources, cost, unpriced = {}, set(), 0.0, 0
    decision = {"calls": 0, "usd": 0.0, "unpriced": 0}
    for call in record["calls"]:
        usd, source = _price(call, prices)
        if (call.get("role") or "").startswith("decision:"):
            decision["calls"] += 1
            decision["usd"] += usd or 0.0
            decision["unpriced"] += usd is None
        sources.add(source)
        model = by_model.setdefault(call["model"], {"calls": 0, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0,
                                                    "cacheWriteTokens": 0, "costUsd": 0.0, "costSources": [], "unpricedCalls": 0})
        model["calls"] += 1
        if source not in model["costSources"]:
            model["costSources"] = sorted([*model["costSources"], source])
        whole_input = None if any(call[k] is None for k in ("input", "cacheRead", "cacheWrite")) \
            else call["input"] + call["cacheRead"] + call["cacheWrite"]
        for target in (totals, model):
            target["inputTokens"] = _add(target["inputTokens"], whole_input)
            target["outputTokens"] = _add(target["outputTokens"], call["output"])
            target["cacheReadTokens"] = _add(target["cacheReadTokens"], call["cacheRead"])
            target["cacheWriteTokens"] = _add(target["cacheWriteTokens"], call["cacheWrite"])
        if usd is None:
            unpriced += 1
            model["unpricedCalls"] += 1
            model["costUsd"] = None if model["unpricedCalls"] == model["calls"] else model["costUsd"]
        else:
            cost += usd
            model["costUsd"] = usd if model["costUsd"] is None else model["costUsd"] + usd
    calls = len(record["calls"])
    return {"calls": calls, "unsettledCalls": record["unsettled"], **totals,
            "costUsd": cost if calls > unpriced else (0.0 if calls == 0 else None),
            "costComplete": unpriced == 0 and record["unsettled"] == 0, "costSources": sorted(sources),
            "unpricedCalls": unpriced, "decisionCalls": decision["calls"],
            "decisionCostUsd": decision["usd"] if decision["calls"] > decision["unpriced"] or not decision["calls"] else None,
            "decisionCostComplete": decision["unpriced"] == 0 and record["unsettled"] == 0, "byModel": by_model}
