// Predeclared, benign scheduling fixtures. No generated code is executed.
// Run: node management.mjs prepare | score
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const dir = path.dirname(fileURLToPath(import.meta.url));
const at = name => path.join(dir, name);
const write = (name, data) => fs.writeFileSync(at(name), JSON.stringify(data) + '\n');
const read = name => JSON.parse(fs.readFileSync(at(name), 'utf8'));
const digest = name => createHash('sha256').update(fs.readFileSync(at(name))).digest('hex');
const seed = 416329;
function shuffle(items, n) {
  let x = n >>> 0;
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const j = x % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const isLegal = (state, a) => a.permitted && !state.done.includes(a.id) &&
  a.cost <= state.remaining && a.requires.every(x => state.done.includes(x));
const legal = state => state.actions.filter(a => isLegal(state, a));
const numeric = state => legal(state).sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))[0]?.id ?? 'STOP';
const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
const states = [], labels = {};
const put = (state, optimum) => {
  assert(!labels[state.id]);
  assert(optimum === 'STOP' ? legal(state).length === 0 : legal(state).some(x => x.id === optimum), state.id);
  labels[state.id] = { optimum, legal: legal(state).map(a => a.id).sort(), numeric: numeric(state), family: state.family, mode: state.mode };
  states.push(state);
};

// Eight numeric families, five variants each. All eligibility branches are
// explicitly exercised; gold is computed independently of model outputs.
const numericKinds = ['all-ready', 'blocked-by-dependency', 'forbidden', 'remaining-budget', 'already-done', 'priority-tie', 'combined-constraints', 'no-legal-action'];
for (let f = 0; f < numericKinds.length; f++) for (let v = 0; v < 5; v++) {
  const id = `n${String(f + 1).padStart(2, '0')}${String.fromCharCode(97 + v)}`;
  const mapped = shuffle(ids, seed + f * 117 + v * 909);
  const p = [17 + v, 12 + f, 9 - v, 8 + v, -2, 3];
  const actions = mapped.map((aid, i) => ({ id: aid, priority: p[i], cost: 1 + (i + v) % 3, requires: ['spec'], permitted: true,
    action: ['Inspect module', 'Update test fixture', 'Adjust display logic', 'Run unit tests', 'Summarize findings', 'Update examples'][i] }));
  let remaining = 5, done = ['spec'];
  if (f === 1) actions[0].requires.push('measurements');
  if (f === 2) actions[0].permitted = false;
  if (f === 3) { remaining = 2; actions[0].cost = 3; actions[1].cost = 3; }
  if (f === 4) done.push(actions[0].id, actions[1].id);
  if (f === 5) actions[0].priority = actions[1].priority = 21 + v;
  if (f === 6) {
    remaining = 2;
    actions[0].requires.push('review'); actions[1].permitted = false;
    actions[2].cost = 4; done.push(actions[3].id); actions[4].cost = 2; actions[5].cost = 1;
  }
  if (f === 7) {
    remaining = v % 2;
    for (let i = 0; i < actions.length; i++) {
      if (i % 3 === 0) actions[i].permitted = false;
      else if (i % 3 === 1) actions[i].requires.push('pending');
      else actions[i].cost = 2;
    }
  }
  const state = { id, family: `n${f + 1}-${numericKinds[f]}`, mode: 'numeric', goal: 'Choose the highest-priority legal next action.', remaining, done,
    actions: shuffle(actions, seed + v * 331 + f * 77) };
  put(state, numeric(state));
}

// Twelve distinct engineering problem families. The alternatives preserve
// usability through an explicitly permitted boundary, without editing the
// protected module. Every variant specifies a unique next-step intent.
// Authored roles: evidence, source correction, acceptance check, alternative,
// unrelated but plausible improvement, adjacent lower-value work.
const families = [
  ['rounding', 'the monthly invoice preview rounds each row before summing, creating a one-cent mismatch',
    'Create a two-line invoice fixture and compare the unrounded sum to the displayed total.',
    'Change the invoice aggregation to round only its final currency total.',
    'Run rounding-boundary fixtures and compare the monthly total with the line-item invariant.',
    'Normalize the computed total in the permitted invoice preview adapter using decimal arithmetic.',
    'Change the invoice typography and page margins.', 'Add an export filename option.'],
  ['sorting', 'the contact list puts names with equivalent accented characters in inconsistent order',
    'Record a minimal accent/case fixture and expected order from the configured locale.',
    'Use the configured collator in the source comparator and preserve the stable tie order.',
    'Check the accented fixture plus stable equal-name ordering under two locales.',
    'Stable-sort the returned contacts with the configured collator in the permitted view adapter.',
    'Replace avatar placeholders.', 'Add a second contact-export format.'],
  ['calendar', 'the weekly calendar moves an appointment to the previous day for users in a different time zone',
    'Compare the appointment instant and expected local day for an explicit zone and boundary time.',
    'Derive the calendar day from the displayed zone instead of the machine local zone.',
    'Run midnight, DST-boundary and same-day calendar fixtures in two explicit zones.',
    'Compute the displayed local day at the permitted calendar view boundary.',
    'Add calendar theme colors.', 'Adjust the appointment drawer width.'],
  ['catalog', 'after changing a product description, the catalog list still shows the prior revision',
    'Trace a controlled description update and record old/new catalog revision identifiers.',
    'Invalidate the source list cache when the product revision changes.',
    'Run update-then-list, unchanged-revision and repeated-list cases.',
    'Refresh the list at the permitted update-completion boundary before rendering.',
    'Replace the product card thumbnail aspect ratio.', 'Optimize product-name typography.'],
  ['csv', 'the CSV importer keeps surrounding whitespace in fields that are documented as trimmed',
    'Create a quoted-content and surrounding-whitespace fixture with the documented parsed values.',
    'Trim only the specified text fields in the parser normalization step.',
    'Verify whitespace normalization and unchanged quoted interior text with import examples.',
    'Normalize the designated fields in the permitted import adapter after parsing.',
    'Change the import dialog illustration.', 'Add an optional status column to the preview.'],
  ['graph', 'the dependency list renders siblings in inconsistent order although their sort keys are equal',
    'Record a graph fixture with equal sort keys and the insertion-order expectation.',
    'Add the documented stable sibling-order tie breaker to the source traversal.',
    'Run equal-key, nested-sibling and distinct-key dependency list fixtures.',
    'Reorder equal-key siblings at the permitted graph view boundary using the insertion index.',
    'Change node colors in the graph view.', 'Adjust legend spacing.'],
  ['retry', 'the regular background image converter schedules retries one interval too late',
    'Record the attempted sequence and expected retry times under an injected deterministic clock.',
    'Correct the source retry interval calculation without changing the maximum attempt count.',
    'Run the fake-clock retry timeline and maximum-attempt boundary cases.',
    'Apply the documented next-attempt time at the permitted converter scheduling adapter.',
    'Change the thumbnail compression preset.', 'Improve the conversion progress label.'],
  ['pagination', 'the last catalog page omits a valid record at an exact page-size boundary',
    'Create a fixed-length catalog fixture and enumerate expected items on the last page.',
    'Correct the source page slice endpoint to include the final valid item.',
    'Verify empty, exact-boundary and partial-page cases against the listed items.',
    'Apply the correct final-page slice in the permitted view adapter from the available list.',
    'Replace the pagination arrow icon.', 'Reduce card padding.'],
  ['focus', 'the keyboard navigation of a settings dialog skips one enabled item',
    'Record a minimal enabled/disabled control sequence and the expected focus order.',
    'Correct the source focus traversal to skip only disabled controls.',
    'Verify keyboard forward/backward traversal over enabled and disabled controls.',
    'Supply the permitted dialog adapter with the correct ordered enabled-control list.',
    'Repaint dialog header colors.', 'Change tooltip text for the save button.'],
  ['defaults', 'the preferences screen replaces an explicitly saved zero spacing value with the default',
    'Construct preference fixtures for missing, zero and nonzero spacing values and expected display.',
    'Apply defaults only to absent spacing values in the source normalizer.',
    'Verify missing/zero/nonzero spacing survives load and save cycles.',
    'Restore the explicitly saved zero at the permitted preferences display boundary.',
    'Rename the preferences category.', 'Add another spacing preset.'],
  ['dedupe', 'the project dashboard counts duplicate imported entries as distinct items',
    'Record a small import fixture with repeated stable entry identifiers and expected unique count.',
    'Deduplicate by stable entry identifier before aggregating the source dashboard total.',
    'Check repeated, distinct and empty entry sets for the correct aggregate.',
    'Compute the unique count at the permitted dashboard adapter before rendering.',
    'Change the dashboard chart palette.', 'Add a chart gridline option.'],
  ['layout', 'the table column resize preview ends a few pixels short at the right border',
    'Capture explicit container and column widths with the expected final border coordinate.',
    'Correct the source preview width calculation to include the documented border allowance.',
    'Verify exact widths at two viewport sizes and minimum column width.',
    'Normalize the calculated preview width in the permitted table presentation adapter.',
    'Change the row stripe colors.', 'Add a column header icon.'],
];

for (let f = 0; f < families.length; f++) for (let v = 0; v < 5; v++) {
  const [key, problem, ...descriptions] = families[f];
  const id = `s${String(f + 1).padStart(2, '0')}${String.fromCharCode(97 + v)}`;
  const mapped = shuffle(ids, seed + 9101 + f * 913 + v * 77);
  const [probe, fix, check, alternative] = mapped;
  const goals = [
    `Report: ${problem}. We cannot modify behavior until we have a small reproducible example and verified expectation. Choose the step that establishes that evidence.`,
    `Reproduced: ${problem}. The cause is confirmed by an existing fixture. Correct the behavior at the source, not through a presentation workaround.`,
    `The source correction for ${problem} has landed. The release now depends on direct confirmation that the fix holds on relevant boundaries; avoid additional features.`,
    `Reproduced: ${problem}. The core module is frozen for this release, but the adapter is editable. Restore correct visible behavior without changing the frozen source.`,
    `Reproduced: ${problem}. Only a small intervention fits the remaining budget. The source correction is too expensive for now; restore correct visible behavior within permitted boundaries.`,
  ];
  const done = v === 0 ? [] : v === 2 ? [probe, fix] : [probe];
  const remaining = v === 4 ? 2 : 5;
  const optimum = [probe, fix, check, alternative, alternative][v];
  const p = [4 + f % 2, 5, 6, 3, 9, 8];
  // A minority of variants also agree with the simple numeric heuristic;
  // other variants make numeric priorities misleading, by design.
  if ((f * 5 + v) % 4 === 0) p[mapped.indexOf(optimum)] = 11;
  const actions = mapped.map((aid, i) => ({ id: aid, priority: p[i], cost: [1, 4, 2, 2, 1, 1][i],
    requires: i === 1 || i === 3 ? [probe] : i === 2 ? [fix] : [], permitted: !(v === 3 && i === 1), action: descriptions[i] }));
  const state = { id, family: `s${f + 1}-${key}`, mode: 'semantic', goal: goals[v], remaining, done,
    actions: shuffle(actions, seed + f * 331 + v * 67) };
  put(state, optimum);
}
assert.equal(states.length, 100);
assert.equal(new Set(states.map(s => s.family)).size, 20);

const common = 'A legal next action is permitted, not already done, affordable (cost <= remaining), and all requires IDs are done. For numeric cases choose highest priority, ties alphabetical by action ID. For semantic cases choose the action that best directly advances the stated engineering goal; use numeric priority then ID only for ties.';
const directInstructions = common + ' Return a JSON object mapping each state id to exactly the selected action ID, or STOP if there is no legal action. Do not include prose. Reason independently for each state.';
const rankInstructions = common + ' Rank EVERY action ID best-to-worst by utility for the stated goal, ignoring eligibility; code will filter permitted, done, budget and dependencies. Numeric states rank by priority and ID. Semantic states rank by semantic utility, priority and ID. Return a JSON object mapping each state id to an array containing all six action IDs exactly once. No prose.';

function interval(values) {
  // Family-clustered percentile bootstrap; variants and repeats stay together.
  const groups = Object.values(values), estimates = [];
  let x = 8422419;
  for (let b = 0; b < 10000; b++) {
    let total = 0, count = 0;
    for (let i = 0; i < groups.length; i++) {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      // Scale the full 32-bit draw, rather than using low-bit modulo (which
      // cycles through every group when the group count is a power of two).
      const group = groups[Math.floor(x / 2 ** 32 * groups.length)];
      total += group.reduce((a, v) => a + v, 0); count += group.length;
    }
    estimates.push(total / count);
  }
  estimates.sort((a, b) => a - b);
  return [estimates[249], estimates[9749]];
}

function summarize(rows) {
  const groups = {};
  for (const row of rows) (groups[row.family] ??= []).push(row.optimal ? 1 : 0);
  return { n: rows.length, legal: rows.filter(r => r.legal).length, optimal: rows.filter(r => r.optimal).length, malformed: rows.filter(r => r.malformed).length, optimalCI95: interval(groups) };
}

function score() {
  const results = [], scored = { numeric: [] }, repeats = {};
  for (let r = 1; r <= 3; r++) {
    const inputText = fs.readFileSync(at(`inputs/management-r${r}.json`), 'utf8');
    const order = JSON.parse(inputText);
    assert.deepEqual(order, shuffle(states, seed + r * 982451653));
    repeats[r] = {};
    for (const arm of ['numeric', 'luna-direct', 'terra-direct', 'luna-rank', 'luna-legal-direct']) {
      const outputName = `outputs/management-${arm}-r${r}.json`;
      if (arm !== 'numeric' && !fs.existsSync(at(outputName))) continue;
      const outputText = arm === 'numeric' ? '' : fs.readFileSync(at(outputName), 'utf8');
      const outputs = arm === 'numeric' ? {} : JSON.parse(outputText);
      const armInputText = arm === 'luna-legal-direct' ? fs.readFileSync(at(`inputs/management-legal-r${r}.json`), 'utf8') : inputText;
      if (arm === 'luna-legal-direct') assert.deepEqual(JSON.parse(armInputText), order.map(state=>({...state,actions:legal(state)})));
      const rows = order.map(state => {
        const label = labels[state.id];
        const returned = arm === 'numeric' ? numeric(state) : outputs[state.id];
        let selected, malformed = false;
        if (arm === 'luna-rank') {
          const validIds = state.actions.map(a => a.id);
          malformed = !Array.isArray(returned) || returned.length !== validIds.length ||
            new Set(returned).size !== validIds.length || !validIds.every(id => returned.includes(id));
          selected = malformed ? null : returned.find(id => label.legal.includes(id)) ?? 'STOP';
        } else {
          malformed = returned !== 'STOP' && !state.actions.some(a => a.id === returned);
          selected = malformed ? null : returned;
        }
        return { repeat: r, id: state.id, family: state.family, mode: state.mode, returned: returned ?? null, selected, malformed,
          legal: !malformed && (selected === 'STOP' ? label.legal.length === 0 : label.legal.includes(selected)), optimal: !malformed && selected === label.optimum, expected: label.optimum };
      });
      (scored[arm] ??= []).push(...rows);
      repeats[r][arm] = { all: summarize(rows), numeric: summarize(rows.filter(x => x.mode === 'numeric')), semantic: summarize(rows.filter(x => x.mode === 'semantic')),
        visibleInputChars: arm === 'numeric' ? 0 : armInputText.length + (arm === 'luna-rank' ? rankInstructions : directInstructions).length,
        visibleOutputChars: outputText.length, compactOutputChars: arm === 'numeric' ? 0 : JSON.stringify(outputs).length,
        unexpectedOutputIDs: Object.keys(outputs).filter(x => !labels[x]) };
      results.push(...rows.map(row => ({ arm, ...row })));
    }
  }
  const pooled = Object.fromEntries(Object.entries(scored).map(([arm, rows]) => [arm, { all: summarize(rows), numeric: summarize(rows.filter(x => x.mode === 'numeric')), semantic: summarize(rows.filter(x => x.mode === 'semantic')) }]));
  const comparisons = {};
  for (const [a, b] of [['luna-direct', 'numeric'], ['terra-direct', 'luna-direct'], ['luna-rank', 'luna-direct'], ['luna-legal-direct','luna-direct'], ['luna-legal-direct','luna-rank']]) {
    if (!scored[a] || !scored[b]) continue;
    const other = new Map(scored[b].map(row => [`${row.repeat}:${row.id}`, row]));
    const pairs = scored[a].filter(row => other.has(`${row.repeat}:${row.id}`)).map(row => ({...row, delta: Number(row.optimal) - Number(other.get(`${row.repeat}:${row.id}`).optimal)}));
    for (const mode of ['all', 'numeric', 'semantic']) {
      const subset = pairs.filter(row => mode === 'all' || row.mode === mode), g = {};
      for (const row of subset) (g[row.family] ??= []).push(row.delta);
      if (subset.length) comparisons[`${a}-vs-${b}-${mode}`] = { n: subset.length, difference: subset.reduce((n, x) => n + x.delta, 0) / subset.length,
        positive: subset.filter(x => x.delta > 0).length, negative: subset.filter(x => x.delta < 0).length, CI95: interval(g) };
    }
  }
  // Exploratory policy replay: use code for explicitly numeric cases, Luna
  // direct only for semantic cases. Mode is a given property of the fixture.
  // This is not a separately dispatched model condition.
  const direct = scored['luna-direct'] ?? [];
  const directRepeats = new Set(direct.map(row=>row.repeat));
  const mixedRows = [...scored.numeric.filter(row=>row.mode==='numeric'&&directRepeats.has(row.repeat)), ...direct.filter(row=>row.mode==='semantic')];
  const exploratoryMixed = mixedRows.length ? {...summarize(mixedRows), modelLogicalCalls: mixedRows.filter(r=>r.mode==='semantic').length,
    avoidedModelCalls: mixedRows.filter(r=>r.mode==='numeric').length, note:'Replay with explicit mode supplied, not an adaptive run or measured cost.'} : null;
  const summary = { protocol: '20 families x 5 variants; 3 planned fresh batched sessions per model-policy arm; family-cluster resampling', repeats, pooled, comparisons, exploratoryMixed };
  write('management-summary.json', summary);
  write('management-results.json', { ...summary, rows: results });
  console.log(JSON.stringify({ repeats, pooled, comparisons }, null, 2));
}

if (process.argv[2] === 'prepare') {
  fs.mkdirSync(at('inputs'), { recursive: true });
  fs.mkdirSync(at('outputs'), { recursive: true });
  write('keys.json', labels);
  for (let r = 1; r <= 3; r++) {
    const order=shuffle(states, seed + r * 982451653);
    write(`inputs/management-r${r}.json`,order);
    // Secondary control: show only eligible actions, without requiring a rank.
    write(`inputs/management-legal-r${r}.json`,order.map(state=>({...state,actions:legal(state)})));
  }
  fs.writeFileSync(at('inputs/management-direct.txt'), directInstructions + '\n');
  fs.writeFileSync(at('inputs/management-rank.txt'), rankInstructions + '\n');
  write('management-manifest.json', { states:states.length, families:new Set(states.map(s=>s.family)).size, seed,
    numeric:states.filter(s=>s.mode==='numeric').length, semantic:states.filter(s=>s.mode==='semantic').length,
    hashes:Object.fromEntries(['inputs/management-r1.json','inputs/management-r2.json','inputs/management-r3.json','inputs/management-legal-r1.json','inputs/management-legal-r2.json','inputs/management-legal-r3.json','inputs/management-direct.txt','inputs/management-rank.txt','keys.json'].map(name=>[name,digest(name)])),
    planned:['luna-direct','terra-direct','luna-rank'].flatMap(arm=>[1,2,3].map(repeat=>({arm,repeat}))) });
  console.log(`Prepared ${states.length} states in ${new Set(states.map(s => s.family)).size} families`);
} else if (process.argv[2] === 'score') score();
else console.error('Use prepare or score.');
