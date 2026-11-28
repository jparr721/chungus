import { equal, notEqual, rejects } from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../src/config.ts";
import { restartReplay, startReference } from "../src/run-reference.ts";

const fixture = fileURLToPath(new URL("./fixtures/reference/oracle.json", import.meta.url));

test("a cancelled offline replay can restart, while a completed run cannot be silently repeated", async (t) => {
  const output = await mkdtemp(join(tmpdir(), "chungus-replay-resume-"));
  t.after(() => rm(output, { recursive: true, force: true }));
  const initial = await startReference("gvs5h-v2", parseConfig({ output }), { replayFile: fixture, caseId: "repair" });
  initial.cancel();
  equal((await initial.result).state, "cancelled");
  const resumed = await restartReplay(output, initial.id);
  notEqual(initial.id, resumed.id);
  equal((await resumed.result).state, "completed");
  const saved = JSON.parse(await readFile(join(resumed.directory, "replay-resume.json"), "utf8"));
  equal(saved.resumedFrom, initial.id);
  await rejects(restartReplay(output, resumed.id), /Only interrupted offline reference replays/);
});
