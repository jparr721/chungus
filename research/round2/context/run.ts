import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { selectContext, compactObservations, contextArtifact } from "../../../src/context.ts";
import type { ContextPolicy, ContextRanker } from "../../../src/context.ts";
import { fixtures, type Fixture } from "./fixtures.ts";

const root=import.meta.dirname;
const work=join(root,"generated"), raw=join(root,"raw");
mkdirSync(work,{recursive:true}); mkdirSync(raw,{recursive:true});
const write=(dir:string,name:string,value:unknown)=>writeFileSync(join(dir,name+".json"),JSON.stringify(value,null,2)+"\n");
const read=<T>(dir:string,name:string):T=>JSON.parse(readFileSync(join(dir,name+".json"),"utf8"));
const has=(dir:string,name:string)=>existsSync(join(dir,name+".json"));
const chars=(v:unknown)=>JSON.stringify(v).length;
const signal=new AbortController().signal;
type Msg={ role:string; content:{type:string;text?:string;id?:string;name?:string;arguments?:unknown}[];toolCallId?:string;isError?:boolean };
const call=(id:string,path:string):Msg=>({role:"assistant",content:[{type:"toolCall",id,name:"repo_read",arguments:{path}}]});
const result=(id:string,text:string):Msg=>({role:"toolResult",toolCallId:id,isError:false,content:[{type:"text",text}]});
const unrelated=(x:Fixture,kind:number)=>[
  `src/ui/${x.family}Panel.ts\nexport const grid = {columns: 3, gap: 12, align: 'start'};\nexport const panelLabel = (name: string) => name.trim();\nexport const order = ['overview','details','notes'];\nexport const showFooter = true;`,
  `logs/${x.family}-docs.txt\n[check] README headings sorted.\n[check] screenshot cache refreshed.\n[check] examples are illustrations only.\n[check] fixture docs use stable placeholder strings.\n[check] no changes to package metadata.\n[check] lint passed.\n[check] documentation update merged.\n[check] local preview generated.`,
  `tests/${x.family}-layout.test.ts\nconst widths = [300, 600, 900];\nfor (const w of widths) assert.equal(renderGrid(w).length, 3);\nassert.equal(renderTitle('demo'), 'Demo');\nassert.equal(screenshotFormat, 'png');\n// These test cases cover presentation only, not exported business calculations.`,
][kind]!;
const current=(x:Fixture)=>{
  const rows=[`Previous UI handoff: ${unrelated(x,0)}`,x.distractor];
  if(x.mode==="current") rows.splice(1,0,x.implementation,x.settings);
  if(x.mode==="split") rows.splice(1,0,x.implementation);
  rows.push(`Documentation handoff: ${unrelated(x,1)}`);
  return rows.map(t=>contextArtifact(t));
};
const archive=(x:Fixture)=>{
  const rows=[`Archived minutes: ${x.distractor}`,`Archived documentation: ${unrelated(x,1)}`];
  if(x.mode==="archive") rows.splice(1,0,x.implementation+"\n"+x.settings);
  if(x.mode==="split" && Number(x.id.slice(1,3))%2===0) rows.splice(1,0,x.settings);
  return rows.map(t=>contextArtifact(t));
};
const paddedRead=(x:Fixture,fact:string)=>{
  const lead=unrelated(x,0), tail=unrelated(x,2);
  // Vary evidence location; not all cases are engineered to defeat the mask.
  const f=Number(x.id.slice(1,3));
  const lines=f%3===0?[fact,lead,tail]:f%3===1?[lead,fact,tail]:[lead,tail,fact];
  return lines.join("\n\n");
};
const history=(x:Fixture)=>{
  const fact=x.mode==="old"?x.implementation+"\n"+x.settings:x.mode==="split"&&Number(x.id.slice(1,3))%2===1?x.settings:"Release notes: formatting-only cleanup of the documentation examples.";
  const newest="Latest check: no newer source or configuration overrides were found.";
  return [call("read-a",`src/${x.family}.ts`),result("read-a",paddedRead(x,fact)),
    call("read-b",`logs/${x.family}-docs.txt`),result("read-b",unrelated(x,1)+"\n"+unrelated(x,2)),
    call("recent",`config/release.txt`),result("recent",newest)];
};
const instruction="Use only the supplied records. Rejected/obsolete configurations are not active. Return the exact integer or literal string, without quotes. If needed information is not supplied, answer UNKNOWN.";
const base:ContextPolicy={selection:"full",maxChars:20000,compaction:"off",observationChars:240,recentObservations:1,retrieve:true,retrievalLimit:2,minScore:0.7};
const conditions:Record<string,Partial<ContextPolicy>>={
  full:{retrieve:false},"full-retrieval":{},lexical:{selection:"heuristic"},
  masked:{selection:"heuristic",compaction:"mask"},
  "decision-selection":{selection:"decision"},
  "decision-compaction":{selection:"heuristic",compaction:"decision"},
  decision:{selection:"decision",compaction:"decision"},
  summary:{selection:"heuristic"},
};
type Job={id:string;question:string;purpose:string;candidates:{id:string;text:string}[]};
type AnswerMap=Record<string,string>;
type RankMap=Record<string,number[]>;
const inputName=(arm:string,rep:number)=>`prompt-${arm}-r${rep}`;
const answerName=(arm:string,rep:number)=>`answer-${arm}-r${rep}`;
const subset=fixtures.filter((_,i)=>i%4===Math.floor(i/4)%4||i%4===(Math.floor(i/4)+2)%4);
const caseSet=(arm:string)=>arm==="full-retrieval"||arm==="decision"?fixtures:subset;
const caseIds=(arm:string)=>new Set(caseSet(arm).map(x=>x.id));
async function project(rep:number,preparing:boolean){
  const jobs:Job[]=[];
  const rankValues=has(raw,`rank-r${rep}`)?read<RankMap>(raw,`rank-r${rep}`):{};
  const summaries=has(raw,`summary-r${rep}`)?read<AnswerMap>(raw,`summary-r${rep}`):{};
  const metrics:Record<string,unknown>={};
  for(const [arm,options] of Object.entries(conditions)){
    const prompts=[]; const rows=[];
    for(const x of fixtures){
      const rank:ContextRanker=async(purpose,query,candidates)=>{
        const id=x.id+(purpose==="context_relevance"?"-r":"-c");
        const job={id,purpose,question:query,candidates:candidates.map((v,i)=>({id:`c${i+1}`,text:v.text}))};
        if(!jobs.some(j=>j.id===id)) jobs.push(job);
        const values=rankValues[id];
        if(!values) return {};
        if(values.length!==candidates.length || values.some(s=>!Number.isFinite(s)||s<0||s>1)) throw Error("Invalid rank "+id);
        return Object.fromEntries(candidates.map((v,i)=>[v.id,values[i]!]));
      };
      const policy={...base,...options};
      const handoff=await selectContext(instruction+"\nQuestion: "+x.query,x.query,current(x),archive(x),policy,signal,rank,x.id);
      const hist=await compactObservations(history(x),x.query,policy,signal,rank,x.id);
      const old=hist.messages.filter(v=>v.role==="toolResult").map(v=>v.content[0]?.text);
      const obs=arm==="summary"?(summaries[x.id]??"")+"\n"+old.at(-1):old.join("\n\n");
      const prompt=handoff.text+"\n\nEarlier tool observations:\n"+obs;
      prompts.push({id:x.id,prompt});
      rows.push({id:x.id,chars:prompt.length,handoffChars:handoff.projectedChars,obsChars:obs.length,
        retrieved:handoff.retrieved.length,kept:handoff.included.length,
        implementationPresent:prompt.includes(x.implementation),settingsPresent:prompt.includes(x.settings)});
    }
    const unavailable=arm.startsWith("decision")&&!has(raw,`rank-r${rep}`)||arm==="summary"&&!has(raw,`summary-r${rep}`);
    if(!unavailable){
      const ids=caseIds(arm);
      write(work,inputName(arm,rep),prompts.filter(x=>ids.has(x.id)));
      metrics[arm]=arm==="summary"?rows.filter(x=>ids.has(x.id)):rows;
    }
  }
  jobs.sort((a,b)=>a.id.slice(0,-2).localeCompare(b.id.slice(0,-2))||b.id.localeCompare(a.id));
  write(work,"rank-jobs",jobs);
  write(work,"summary-jobs",subset.map(x=>({id:x.id,question:x.query,observations:history(x).filter(v=>v.role==="toolResult").slice(0,2).map(v=>v.content[0]?.text)})));
  write(work,"note-jobs",subset.map(x=>({id:x.id,question:x.query,records:[...current(x).map(a=>a.text),...archive(x).map(a=>a.text),
    ...history(x).filter(v=>v.role==="toolResult").map(v=>v.content[0]?.text)]})));
  if(!preparing&&has(raw,`rank-r${rep}`)&&(Object.keys(rankValues).length!==jobs.length||jobs.some(x=>!rankValues[x.id])))throw Error("Missing rank rows");
  if(!preparing&&has(raw,`summary-r${rep}`))validateMap(summaries,"summary",subset);
  for(const style of ["verbose","concise"]){
    if(!has(raw,`notes-${style}-r${rep}`))continue;
    const notes=read<AnswerMap>(raw,`notes-${style}-r${rep}`);validateMap(notes,"notes "+style,subset);
    write(work,inputName("notes-"+style,rep),subset.map(x=>({id:x.id,prompt:instruction+"\nQuestion: "+x.query+"\nHandoff:\n"+notes[x.id]})));
  }
  write(work,`projection-metrics-r${rep}`,metrics);
}
function validateMap(value:AnswerMap,label:string,items:Fixture[]){
  if(Object.keys(value).length!==items.length||items.some(x=>typeof value[x.id]!=="string"))throw Error("Missing/unexpected answers "+label);
}
function rankOverhead(arm:string,rep:number,ids=caseIds(arm)){
  if(!arm.startsWith("decision"))return [0,0];
  const jobList=read<Job[]>(work,"rank-jobs").filter(x=>ids.has(x.id.slice(0,-2))&&(arm==="decision"||arm==="decision-selection"&&x.id.endsWith("-r")||arm==="decision-compaction"&&x.id.endsWith("-c")));
  const all=read<RankMap>(raw,`rank-r${rep}`);
  return [chars(jobList),chars(Object.fromEntries(jobList.map(x=>[x.id,all[x.id]])))];
}
function payload(arm:string,rep:number,ids:Set<string>){
  const prompts=read<{id:string;prompt:string}[]>(work,inputName(arm,rep)).filter(x=>ids.has(x.id));
  const values=read<AnswerMap>(raw,answerName(arm,rep));
  const mapped=(map:AnswerMap)=>Object.fromEntries(Object.entries(map).filter(([id])=>ids.has(id)));
  let [auxInput,auxOutput]=rankOverhead(arm,rep,ids);
  if(arm==="summary"||arm.startsWith("notes-")){
    const jobs=arm==="summary"?"summary-jobs":"note-jobs";
    const name=arm==="summary"?`summary-r${rep}`:`${arm}-r${rep}`;
    auxInput=chars(read<{id:string}[]>(work,jobs).filter(x=>ids.has(x.id)));
    auxOutput=chars(mapped(read<AnswerMap>(raw,name)));
  }
  return {workerInput:prompts.reduce((s,v)=>s+v.prompt.length,0),workerOutput:chars(mapped(values)),auxInput,auxOutput};
}
function bootstrap(arms:Record<string,Record<string,boolean>>,comparisons:readonly (readonly [string,string])[]){
  const families=[...new Set(fixtures.map(x=>x.family))];
  let seed=0x548a11;
  const rng=()=>((seed=Math.imul(1664525,seed)+1013904223|0)>>>0)/2**32;
  const rows=[];
  for(const [a,b] of comparisons){
    const reps=[1,2,3].filter(i=>arms[a+"-r"+i]&&arms[b+"-r"+i]);
    if(!reps.length)continue;
    const matched=fixtures.filter(x=>reps.every(i=>x.id in arms[a+"-r"+i]!&&x.id in arms[b+"-r"+i]!));
    const deltas=Object.fromEntries(families.map(f=>{
      const cases=matched.filter(x=>x.family===f);
      return [f,cases.flatMap(x=>reps.map(i=>Number(arms[b+"-r"+i]![x.id])-Number(arms[a+"-r"+i]![x.id]))).reduce((s,v)=>s+v,0)/(cases.length*reps.length)];
    }));
    const draws=Array.from({length:2000},()=>families.reduce((s)=>s+deltas[families[Math.floor(rng()*families.length)]!]!,0)/families.length).sort((x,y)=>x-y);
    const repeatDeltas=reps.map(i=>matched.reduce((s,x)=>s+Number(arms[b+"-r"+i]![x.id])-Number(arms[a+"-r"+i]![x.id]),0)/matched.length);
    const ids=new Set(matched.map(x=>x.id));
    rows.push({baseline:a,intervention:b,cases:matched.length,repeats:reps,meanDifference:repeatDeltas.reduce((s,v)=>s+v,0)/reps.length,
      perRepeatDifference:repeatDeltas,descriptiveFamilyCi95:[draws[50],draws[1950]],
      payloads:reps.map(repeat=>({repeat,baseline:payload(a,repeat,ids),intervention:payload(b,repeat,ids)}))});
  }
  return rows;
}
function score(){
  const arms:Record<string,Record<string,boolean>>={}; const scores=[];
  for(let rep=1;rep<=3;rep++)for(const arm of [...Object.keys(conditions),"notes-verbose","notes-concise"]){
    if(!has(raw,answerName(arm,rep)))continue;
    const items=caseSet(arm);
    const values=read<AnswerMap>(raw,answerName(arm,rep));validateMap(values,arm+" r"+rep,items);
    const prompts=read<{id:string;prompt:string}[]>(work,inputName(arm,rep));
    const grades=Object.fromEntries(items.map(x=>[x.id,values[x.id]!.trim()===x.answer]));arms[arm+"-r"+rep]=grades;
    let [auxIn,auxOut]=rankOverhead(arm,rep);
    if(arm==="summary"){auxIn=chars(read(work,"summary-jobs"));auxOut=chars(read(raw,`summary-r${rep}`));}
    if(arm.startsWith("notes-")){auxIn=chars(read(work,"note-jobs"));auxOut=chars(read(raw,`${arm}-r${rep}`));}
    const modes=Object.fromEntries(["current","old","archive","split"].map(mode=>[mode,items.filter(x=>x.mode===mode&&grades[x.id]).length]));
    const notes=arm.startsWith("notes-")?read<AnswerMap>(raw,`${arm}-r${rep}`):arm==="summary"?read<AnswerMap>(raw,`summary-r${rep}`):undefined;
    const noteStats=notes?{textChars:Object.values(notes).reduce((s,v)=>s+v.length,0),
      overRequest:Object.values(notes).filter(n=>n.length>(arm==="notes-concise"?100:arm==="summary"?480:500)).length}:undefined;
    scores.push({arm,repeat:rep,correct:Object.values(grades).filter(Boolean).length,total:items.length,modes,
      input:prompts.reduce((s,v)=>s+v.prompt.length,0),output:chars(values),auxInput:auxIn,auxOutput:auxOut,notes:noteStats});
  }
  const comparisons=[["full","full-retrieval"],["full-retrieval","lexical"],["lexical","masked"],["lexical","decision-selection"],
    ["masked","decision-compaction"],["summary","decision-compaction"],["full-retrieval","decision"],["notes-verbose","notes-concise"]] as const;
  type ProjectionRow={id:string;chars:number;implementationPresent:boolean;settingsPresent:boolean;retrieved:number;kept:number};
  const structure=[];
  for(let repeat=1;repeat<=3;repeat++) {
    const projection=read<Record<string,ProjectionRow[]>>(work,`projection-metrics-r${repeat}`);
    for(const [arm,rows] of Object.entries(projection)){
      // Literal full evidence presence is not model accuracy, especially for
      // summaries that convey the information without verbatim source text.
      structure.push({arm,repeat,cases:rows.length,input:rows.reduce((s,v)=>s+v.chars,0),
        fullEvidence:rows.filter(v=>v.implementationPresent&&v.settingsPresent).length,
        implementation:rows.filter(v=>v.implementationPresent).length,settings:rows.filter(v=>v.settingsPresent).length,
        retrieved:rows.reduce((s,v)=>s+v.retrieved,0),kept:rows.reduce((s,v)=>s+v.kept,0)});
    }
  }
  const output={cases:fixtures.length,families:new Set(fixtures.map(x=>x.family)).size,scores,paired:bootstrap(arms,comparisons),structure,grades:arms};
  write(root,"results",output);
  console.table(scores.map(({arm,repeat,correct,input,output,auxInput,auxOutput})=>({arm,repeat,correct,input,output,auxInput,auxOutput})));
}
const cmd=process.argv[2];
if(cmd==="prepare"){
  for(let rep=1;rep<=3;rep++)await project(rep,true);
}else if(cmd==="project"){
  const rep=Number(process.argv[3]);if(![1,2,3].includes(rep))throw Error("Invalid repeat");
  await project(rep,false);
}else if(cmd==="merge-rank3"){
  const a=read<RankMap>(raw,"rank-r3-part-a"),b=read<RankMap>(raw,"rank-r3-part-b");
  const jobs=read<Job[]>(work,"rank-jobs");
  if(Object.keys(a).length!==100||Object.keys(b).length!==100||
    jobs.slice(0,100).some(j=>!a[j.id])||jobs.slice(100,200).some(j=>!b[j.id]))
    throw Error("Missing/unexpected rank part rows");
  write(raw,"rank-r3",{...a,...b});
}else if(cmd==="score")score();
else throw Error("Use prepare|project <1..3>|merge-rank3|score");
