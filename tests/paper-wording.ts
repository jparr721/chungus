// Every wording difference between Chungus Gorilla and the GVS5H paper (owner, 2026-12-02: "Chungus wording everywhere").
// The parity tests replay upstream's runs with the paper's text swapped for Chungus's here, so everything else that
// reaches the model (the loop, the user messages, temperatures, parsing and ledgers) must still equal upstream exactly.
// Each swap follows upstream's own way of moving the loop to another domain: the domain words and the output rule change
// (codebase/v2-current/escalation/orchestrator.py:385, multiagent.py:174).

const SWAPS: readonly (readonly [paper: string | RegExp, chungus: string])[] = [
  // The solver: domain words, and an output rule that names no language.
  ["You are an elite competitive programmer. Solve the given problem in Python.", "You are an elite software engineer. Solve the given problem."],
  ["Output EXACTLY ONE complete, self-contained Python program inside a single ```python ...``` fenced block, and nothing else after it.",
    "Output EXACTLY ONE complete solution file inside a single fenced code block, and nothing else after it."],
  // The worker's CODE section, for writers without tools (a writer with tools has none).
  ["### CODE\n```python\n<the FULL updated self-contained program>\n```\n", "### CODE\n```\n<the FULL updated solution file>\n```\n"],
  // The planner's team: upstream swaps exactly this phrase per domain (multiagent.py:174).
  ["all expert at competitive programming.", "all expert at software engineering."],
  // The verifier's verdict is the checks' verdict, whatever the checks are.
  ["may include a SAMPLE TESTS verdict from actually running the code. Treat it as ground truth: only set STATUS 'done' if the solution PASSED the sample tests; if it FAILED, you MUST set STATUS 'continue' and choose a task that fixes the failing case or switches to a different approach.",
    "may include a CHECKS verdict from actually running the checks. Treat it as ground truth: only set STATUS 'done' if the solution PASSED the checks; if it FAILED, you MUST set STATUS 'continue' and choose a task that fixes the failing check or switches to a different approach."],
  [/\[SAMPLE TESTS: PASSED all (\d+) public samples -- /g, "[CHECKS: PASSED all $1 checks -- "],
  ["[SAMPLE TESTS: FAILED -- ", "[CHECKS: FAILED -- "],
  ["The solution fails the public sample tests; fix it or try a different approach.", "The solution fails the checks; fix it or try a different approach."],
];

const used = new Set<number>();

/** The text with the paper's wording replaced by Chungus's. */
export function chungusWording(text: string): string {
  return SWAPS.reduce((result, [paper, chungus], index) => {
    const next = typeof paper === "string" ? result.replaceAll(paper, chungus) : result.replace(paper, chungus);
    if (next !== result) used.add(index);
    return next;
  }, text);
}

/** The swaps no replayed request has needed so far: after every parity case, none may be left. */
export function unusedSwaps(): string[] {
  return SWAPS.flatMap(([paper], index) => used.has(index) ? [] : [String(paper)]);
}
