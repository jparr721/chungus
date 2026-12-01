import { createHash } from "node:crypto";

// Author-written benign repository-reading fixtures. Four independent value
// instances per operation family, with the decisive record in different places.
// No model-generated code is executed.
export type Mode = "current" | "old" | "archive" | "split";
export type Fixture = {
  id: string; family: string; mode: Mode; query: string; answer: string;
  implementation: string; settings: string; distractor: string; note: string;
};
type Definition = {
  name: string; family: string; args: string; code: string; settings: string; answer: string;
};
const q = (x: unknown) => JSON.stringify(x);
const word = (n: number) => ["cedar", "cobalt", "fern", "indigo", "linen", "maple", "opal", "pearl", "sage", "umber", "willow", "zinc"][n % 12]!;
const families: ((a: number, b: number, c: number) => Definition)[] = [
  (a,b,c)=>({name:"shippingQuote",family:"shipping",args:"3",code:"export const shippingQuote = units => base + units * unitPrice;",settings:`base=${a}; unitPrice=${b}`,answer:String(a+3*b)}),
  (a,b,c)=>({name:"pageOffset",family:"pagination",args:"4",code:"export const pageOffset = p => (p - 1) * pageSize + reserved;",settings:`pageSize=${a}; reserved=${b}`,answer:String(3*a+b)}),
  (a,b,c)=>({name:"badgeText",family:"badge",args:"'silver'",code:"export const badgeText = tier => [prefix,tier,suffix].join(':');",settings:`prefix=${q(word(a))}; suffix=${q(word(b))}`,answer:`${word(a)}:silver:${word(b)}`}),
  (a,b,c)=>({name:"batchWindow",family:"batching",args:"11",code:"export const batchWindow = size => Math.ceil(size / batchSize) + extra;",settings:`batchSize=${a % 5 + 2}; extra=${b}`,answer:String(Math.ceil(11/(a%5+2))+b)}),
  (a,b,c)=>({name:"renderTicket",family:"ticket",args:"2",code:"export const renderTicket = n => prefix + String(start+n).padStart(3,'0');",settings:`prefix=${q(word(a))}; start=${b}`,answer:word(a)+String(b+2).padStart(3,"0")}),
  (a,b,c)=>({name:"temperatureBand",family:"temperature",args:String(a),code:"export const temperatureBand = t => t < low ? 'cool' : t >= high ? 'hot' : middle;",settings:`low=${b}; high=${b+c}; middle=${q(word(c))}`,answer:a<b?"cool":a>=b+c?"hot":word(c)}),
  (a,b,c)=>({name:"dispatchHour",family:"schedule",args:"7",code:"export const dispatchHour = hour => (hour + shift + buffer) % 24;",settings:`shift=${a}; buffer=${b}`,answer:String((7+a+b)%24)}),
  (a,b,c)=>({name:"fontScale",family:"display",args:"2",code:"export const fontScale = level => scales[level] + offset;",settings:`scales=[${a},${b},${c}]; offset=${b}`,answer:String(c+b)}),
  (a,b,c)=>({name:"reportPath",family:"filesystem",args:"'daily'",code:"export const reportPath = kind => directory + '/' + kind + extension;",settings:`directory=${q(word(a))}; extension=${q("."+word(b))}`,answer:word(a)+"/daily."+word(b)}),
  (a,b,c)=>({name:"budgetRemaining",family:"budget",args:"3",code:"export const budgetRemaining = used => Math.max(0, limit-used*charge);",settings:`limit=${a+b+c}; charge=${b}`,answer:String(Math.max(0,a+b+c-3*b))}),
  (a,b,c)=>({name:"displayRegion",family:"locale",args:"'east'",code:"export const displayRegion = region => names[region] || fallback;",settings:`names={east:${q(word(a))},west:${q(word(b))}}; fallback=${q(word(c))}`,answer:word(a)}),
  (a,b,c)=>({name:"invoiceRound",family:"rounding",args:String(a),code:"export const invoiceRound = price => Math.floor((price + uplift) / step)*step;",settings:`uplift=${b}; step=${c % 7 + 2}`,answer:String(Math.floor((a+b)/(c%7+2))*(c%7+2))}),
  (a,b,c)=>({name:"tableCell",family:"table",args:"1,2",code:"export const tableCell = (row,col) => values[row][col]+bias;",settings:`values=[[${a},${b},${c}],[${b},${c},${a}]]; bias=${c}`,answer:String(a+c)}),
  (a,b,c)=>({name:"initialsLabel",family:"label",args:"'Ada Lovelace'",code:"export const initialsLabel = name => name.split(' ').map(x=>x[0]).join(separator)+suffix;",settings:`separator=${q(["-",":","_","/"][a%4])}; suffix=${q(word(b))}`,answer:"A"+["-",":","_","/"][a%4]+"L"+word(b)}),
  (a,b,c)=>({name:"clampWidth",family:"layout",args:String(a),code:"export const clampWidth = width => Math.min(maximum, Math.max(minimum, width+padding));",settings:`minimum=${b}; maximum=${b+c}; padding=${c%4+1}`,answer:String(Math.min(b+c,Math.max(b,a+c%4+1)))}),
  (a,b,c)=>({name:"csvSeparator",family:"csv",args:"'preview'",code:"export const csvSeparator = mode => mode === 'preview' ? preview : normal;",settings:`preview=${q(["|",";",":","~"][a%4])}; normal=${q(["|",";",":","~"][b%4])}`,answer:["|",";",":","~"][a%4]!}),
  (a,b,c)=>({name:"bucketIndex",family:"routing",args:String(a),code:"export const bucketIndex = n => (n * stride + bias) % count;",settings:`stride=${b}; bias=${c}; count=${a%7+3}`,answer:String((a*b+c)%(a%7+3))}),
  (a,b,c)=>({name:"reserveStock",family:"inventory",args:"4",code:"export const reserveStock = requested => Math.min(requested*packSize, available-minimum);",settings:`packSize=${a%8+1}; available=${b+c}; minimum=${b}`,answer:String(Math.min(4*(a%8+1),c))}),
  (a,b,c)=>({name:"viewKey",family:"cache",args:"'summary'",code:"export const viewKey = kind => namespace + ':' + revision + ':' + kind;",settings:`namespace=${q(word(a))}; revision=${b}`,answer:word(a)+":"+b+":summary"}),
  (a,b,c)=>({name:"priorityFlag",family:"priority",args:String(a),code:"export const priorityFlag = n => n % divisor === remainder ? on : off;",settings:`divisor=${b%6+2}; remainder=${c%(b%6+2)}; on=${q(word(a))}; off=${q(word(b))}`,answer:a%(b%6+2)===c%(b%6+2)?word(a):word(b)}),
  (a,b,c)=>({name:"transitTime",family:"delivery",args:"3",code:"export const transitTime = stops => depart + stops*perStop + transfer;",settings:`depart=${a}; perStop=${b}; transfer=${c}`,answer:String(a+3*b+c)}),
  (a,b,c)=>({name:"documentTitle",family:"documents",args:"'report'",code:"export const documentTitle = kind => format.replace('{kind}',kind).replace('{version}',version);",settings:`format=${q(word(a)+"-{kind}-{version}")}; version=${q(word(b))}`,answer:word(a)+"-report-"+word(b)}),
  (a,b,c)=>({name:"ratingStars",family:"ratings",args:String(a),code:"export const ratingStars = raw => Math.max(1,Math.min(cap,Math.round(raw / divisor)));",settings:`cap=${b%7+2}; divisor=${c%5+2}`,answer:String(Math.max(1,Math.min(b%7+2,Math.round(a/(c%5+2)))))}),
  (a,b,c)=>({name:"bundlePrice",family:"bundling",args:"5",code:"export const bundlePrice = n => n*unit - (n>=threshold ? discount : 0);",settings:`unit=${a}; threshold=${b%7+2}; discount=${c}`,answer:String(5*a-(5>=b%7+2?c:0))}),
  (a,b,c)=>({name:"stepLabel",family:"workflow",args:"3",code:"export const stepLabel = step => stages[(step+start)%stages.length];",settings:`stages=[${q(word(a))},${q(word(b))},${q(word(c))}]; start=${a%4}`,answer:[word(a),word(b),word(c)][(3+a%4)%3]!}),
];
const modes: Mode[] = ["current","old","archive","split"];
export const fixtures: Fixture[] = families.flatMap((create,f) => modes.map((mode,v) => {
  const bytes = createHash("sha256").update(`chungus-context-round2-v1:${f}:${v}`).digest();
  const a=bytes[0]!%26+13,b=bytes[1]!%24+11,c=bytes[2]!%22+9;
  const x=create(a,b,c);
  const stale=create(a+17,b+13,c+19);
  // Some notes use natural wrappers around the identifiers; the query still
  // names the operation. All data comes from versioned records, never labels.
  const code = `src/${x.family}.ts (release r${v+3})\n${x.code}`;
  const settings = v===0 && f%2===0
    ? `config/${x.family}.ts (approved constants imported by the source module)\n${x.settings}`
    : `config/${x.family}.ts (active release r${v+3}, consumed directly by ${x.name})\n${x.settings}`;
  const obsolete = `Earlier design discussion for ${x.name}: configuration for rejected release r${v+1}: ${stale.settings}. Superseded; NOT applicable to r${v+3}.`;
  const note = `Build review for ${x.family}: exported function uses the active release constants; no runtime overrides, experimental flags, or locale transformations. Use the approved release snapshot, not rejected drafts.`;
  return { id:`F${String(f+1).padStart(2,"0")}-${v+1}`,family:x.family,mode,
    query:`For active release r${v+3}, evaluate ${x.name}(${x.args}).`, answer:x.answer,
    implementation:code,settings,distractor:obsolete,note };
}));
