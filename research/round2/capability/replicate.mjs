import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { cases } from './fixtures.mjs';

const dir = new URL('./',import.meta.url);
const path = file => new URL(file,dir);
const read = file => JSON.parse(readFileSync(path(file),'utf8'));
// Preserve raw model bytes. If its whole JSON object is malformed, recover
// only complete, independently JSON-parseable one-line ID entries; never
// manufacture brackets, alter values, or request an answer retry.
function readPredictions(file){
  const raw=readFileSync(path(file),'utf8');
  try {return {data:JSON.parse(raw),malformed:[],syntaxError:false};}
  catch {
    const data={},malformed=[];
    for(const line of raw.split('\n')){
      const m=/^\s*"(c[0-9]{2}[abc])"\s*:\s*(.*?)\s*,?\s*$/.exec(line);
      if(!m)continue;
      try{data[m[1]]=JSON.parse(m[2]);}catch{malformed.push(m[1]);}
    }
    return {data,malformed,syntaxError:true};
  }
}
const write = (file,data) => writeFileSync(path(file),JSON.stringify(data,null,2)+'\n');
const has = file => existsSync(path(file));
const chars = file => readFileSync(path(file),'utf8').length;
const digest = file => createHash('sha256').update(readFileSync(path(file))).digest('hex');
const repeats = [1,2,3];
const batches = [1,2,3];
const arms = ['single','review','worker'];
const input = r => `inputs/r${r}.json`;
const batchInput = (r,b,arm) => `inputs/r${r}-b${b}${arm==='review'||arm==='worker'?'-'+arm:''}.json`;
const batchResponse = (r,b,arm) => `outputs/r${r}-b${b}-${arm}.json`;
const response = (r,arm) => `outputs/r${r}-${arm}.json`;
const handoff = (r,arm) => `inputs/r${r}-${arm}.json`;
const rng = seed => () => (seed=Math.imul(seed,1664525)+1013904223>>>0)/2**32;
function shuffled(x,seed){
  const a=[...x],random=rng(seed);
  for(let j=a.length-1;j>0;j--){const k=Math.floor(random()*(j+1));[a[j],a[k]]=[a[k],a[j]];}
  return a;
}
const seeds={1:129779,2:44413,3:90823};
const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
// Independent execution of authored code only; model responses are parsed data.
const expected=Object.fromEntries(await Promise.all(cases.map(async ({id,code})=>
  [id,JSON.parse(JSON.stringify(await new AsyncFunction(code)()))])));
if(cases.length!==60||Object.keys(expected).length!==60)throw Error('expected 60 fixtures');

if(process.argv.includes('prepare')){
  mkdirSync(path('inputs'),{recursive:true});mkdirSync(path('outputs'),{recursive:true});
  // One variant of each family per batch reduces cross-variant contamination.
  // Repetition-dependent rotation and shuffle are fixed before scored calls.
  for(const r of repeats){
    const rows=batches.map(b=>shuffled(cases.filter(c=>c.id.endsWith("abc"[(b+r-2)%3])),seeds[r]+b));
    for(const b of batches)write(batchInput(r,b,'single'),rows[b-1]);
    write(input(r),rows.flat());
  }
  write('manifest.json',{cases:cases.length,families:[...new Set(cases.map(c=>c.family))],repeats,seeds,
    batchesPerStage:3,itemsPerBatch:20,
    inputSha256:Object.fromEntries(repeats.map(r=>[input(r),digest(input(r))])),
    batchInputSha256:Object.fromEntries(repeats.flatMap(r=>batches.map(b=>[batchInput(r,b,'single'),digest(batchInput(r,b,'single'))]))),
    fixtureSha256:digest('fixtures.mjs'),
    expectedSha256:createHash('sha256').update(JSON.stringify(expected)).digest('hex'),
    discardedPilotAttempt:'One initial 60-item one-shot agent declined the volume without returning answers; batches of 20 predeclared before any scored answers.',
    scope:'Luna code-output reasoning proxy; no generated code executed; no real Pi/DeepSeek/provider usage'});
}
if(process.argv.includes('aggregate')){
  const r=Number(process.argv.at(-2)),arm=process.argv.at(-1);
  if(!repeats.includes(r)||!['single','plan','review','worker'].includes(arm))throw Error('aggregate syntax: aggregate 1 single');
  if(!batches.every(b=>has(batchResponse(r,b,arm))))throw Error('Missing batch');
  const all={};
  for(const b of batches){
    const raw=readPredictions(batchResponse(r,b,arm)).data;
    const ids=new Set(read(batchInput(r,b,arm)).map(c=>c.id));
    for(const [k,value] of Object.entries(raw)){
      if(!ids.has(k))throw Error(`Unexpected id ${k} in batch ${b}`);
      all[k]=value;
    }
  }
  write(response(r,arm),all);
}
if(process.argv.includes('handoff')){
  const r=Number(process.argv.at(-2)),arm=process.argv.at(-1);
  if(!repeats.includes(r)||!['review','worker'].includes(arm))throw Error('handoff syntax: handoff 1 review');
  const source=arm==='review'?'single':'plan';
  const field=arm==='review'?'priorAnswer':'guidance';
  for(const b of batches)if(has(batchResponse(r,b,source))){
    const first=readPredictions(batchResponse(r,b,source)).data;
    write(batchInput(r,b,arm),read(batchInput(r,b,'single')).map(c=>({...c,[field]:Object.hasOwn(first,c.id)?first[c.id]:null})));
  }
  if(batches.every(b=>has(batchInput(r,b,arm))))write(handoff(r,arm),batches.flatMap(b=>read(batchInput(r,b,arm))));
}
if(process.argv.includes('score')){
  const out={scope:'Actual model batches, paired same cases; no billed tokens, hidden reasoning, equivalent compute, or actual GVS5H/DeepSeek results.',repeats:{},pooled:{},comparisons:{},batchResults:{},planning:{},parsingIssues:[],actualUniqueBatchInvocations:0,initialDeclinedOversizedBatch:1};
  const fam=[...new Set(cases.map(c=>c.family))];
  for(const r of repeats){
    out.repeats[r]={};
    if(has(response(r,'plan'))){
      const plan=read(response(r,'plan'));
      const guidance=Object.values(plan).filter(x=>typeof x==='string');
      out.planning[r]={items:guidance.length,nonString:Object.keys(plan).length-guidance.length,
        requestedMaxChars:250,maxChars:Math.max(0,...guidance.map(x=>x.length)),overLimit:guidance.filter(x=>x.length>250).length,
        meanChars:guidance.length?guidance.reduce((s,x)=>s+x.length,0)/guidance.length:null};
    }
    out.batchResults[r]={};
    for(const arm of ['single','plan','review','worker'])for(const b of batches)if(has(batchResponse(r,b,arm))){
      out.actualUniqueBatchInvocations++;
      const parsed=readPredictions(batchResponse(r,b,arm));
      if(parsed.syntaxError)out.parsingIssues.push({repeat:r,batch:b,arm,malformedIds:parsed.malformed,recoveredKeys:Object.keys(parsed.data)});
    }
    for(const b of batches){
      out.batchResults[r][b]={};
      for(const arm of arms){
        if(!has(batchResponse(r,b,arm)))continue;
        const raw=readPredictions(batchResponse(r,b,arm)).data;
        const rows=read(batchInput(r,b,arm));
        const flags=Object.fromEntries(rows.map(({id})=>[id,Object.hasOwn(raw,id)&&isDeepStrictEqual(raw[id],expected[id])]));
        out.batchResults[r][b][arm]={correct:Object.values(flags).filter(Boolean).length,total:rows.length,flags,
          missing:rows.filter(c=>!Object.hasOwn(raw,c.id)).map(c=>c.id),outputSha256:digest(batchResponse(r,b,arm))};
      }
    }
    for(const arm of arms){
      if(!has(response(r,arm)))continue;
      const raw=read(response(r,arm));
      const flags=Object.fromEntries(cases.map(({id})=>[id,Object.hasOwn(raw,id)&&isDeepStrictEqual(raw[id],expected[id])]));
      const matched=arm!=='single',first=arm==='review'?'single':'plan';
      const inputFiles=batches.flatMap(b=>[batchInput(r,b,'single'),...(matched?[batchInput(r,b,arm)]:[])]);
      const outputFiles=batches.flatMap(b=>[batchResponse(r,b,arm),...(matched?[batchResponse(r,b,first)]:[])]);
      out.repeats[r][arm]={correct:Object.values(flags).filter(Boolean).length,total:cases.length,
        missing:cases.filter(c=>!Object.hasOwn(raw,c.id)).map(c=>c.id),unexpected:Object.keys(raw).filter(k=>!Object.hasOwn(expected,k)),
        flags,logicalRoleCalls:cases.length*(matched?2:1),actualBatches:matched?6:3,
        payloadInputChars:inputFiles.reduce((s,p)=>s+chars(p),0),
        payloadOutputChars:outputFiles.reduce((s,p)=>s+chars(p),0),
        hashes:Object.fromEntries([...inputFiles,...outputFiles].map(p=>[p,digest(p)])),
      };
    }
  }
  for(const arm of arms){
    const rs=repeats.map(r=>out.repeats[r][arm]).filter(Boolean);
    if(rs.length)out.pooled[arm]={correct:rs.reduce((s,r)=>s+r.correct,0),total:rs.length*cases.length,
      completedRepeats:rs.length,logicalRoleCalls:rs.reduce((s,r)=>s+r.logicalRoleCalls,0),
      payloadInputChars:rs.reduce((s,r)=>s+r.payloadInputChars,0),payloadOutputChars:rs.reduce((s,r)=>s+r.payloadOutputChars,0)};
  }
  // Bootstrap family means, preserving all within-family and repeated-case
  // dependence. This is descriptive for authored families, not an inferential
  // guarantee over real coding benchmarks or independent per-case calls.
  for(const [a,b] of [['review','single'],['worker','single'],['worker','review']]){
    const rs=repeats.filter(r=>out.repeats[r][a]&&out.repeats[r][b]);
    if(!rs.length)continue;
    const delta=(r,id)=>Number(out.repeats[r][a].flags[id])-Number(out.repeats[r][b].flags[id]);
    const diffs=rs.map(r=>cases.map(c=>delta(r,c.id)));
    const flat=diffs.flat(), wins=flat.filter(d=>d>0).length,losses=flat.filter(d=>d<0).length;
    const means=fam.map(f=>{const ids=cases.filter(c=>c.family===f).map(c=>c.id);return rs.reduce((s,r)=>s+ids.reduce((z,id)=>z+delta(r,id),0),0)/(rs.length*ids.length);});
    const random=rng(1729);
    const samples=Array.from({length:10000},()=>means.reduce(s=>s+means[Math.floor(random()*means.length)],0)/means.length).sort((x,y)=>x-y);
    out.comparisons[`${a}-vs-${b}`]={repeats:rs,caseTrials:flat.length,wins,losses,ties:flat.length-wins-losses,
      deltaPercentagePoints:100*(wins-losses)/flat.length,illustrativeFamilyBootstrap95:[100*samples[250],100*samples[9749]],
      perRepeat:rs.map((r,i)=>({repeat:r,wins:diffs[i].filter(d=>d>0).length,losses:diffs[i].filter(d=>d<0).length,deltaPercentagePoints:100*diffs[i].reduce((s,d)=>s+d,0)/cases.length})),
      families:fam.map((family,i)=>({family,deltaPercentagePoints:100*means[i]}))};
  }
  // Variant-a is an outcome-independent checkpoint if model-capacity limits
  // prevent completing all 3x60 cases. Report it separately, never pool it
  // into the full-corpus comparison or promote it as a 60-case replication.
  const fixedIds=cases.filter(c=>c.id.endsWith('a')).map(c=>c.id);
  const cohort=[];
  for(const r of repeats){
    const b=batches.find(b=>read(batchInput(r,b,'single')).every(c=>c.id.endsWith('a')));
    const row=out.batchResults[r][b];
    if(arms.every(a=>row[a])){
      const accuracy=Object.fromEntries(arms.map(a=>[a,row[a].correct]));
      cohort.push({repeat:r,batch:b,correct:accuracy,total:fixedIds.length});
    }
  }
  out.fixedVariantACohort={ids:fixedIds,matchedRepeats:cohort,
    pairedDifferences:Object.fromEntries([['review','single'],['worker','single'],['worker','review']].map(([a,b])=>{
      const d=cohort.flatMap(({repeat,batch})=>fixedIds.map(id=>Number(out.batchResults[repeat][batch][a].flags[id])-Number(out.batchResults[repeat][batch][b].flags[id])));
      return [`${a}-vs-${b}`,{trials:d.length,wins:d.filter(x=>x>0).length,losses:d.filter(x=>x<0).length,
        deltaPercentagePoints:d.length?100*d.reduce((s,x)=>s+x,0)/d.length:null}];
    }))};
  out.expected=expected;
  write('results.json',out);
  console.log(JSON.stringify({pooled:out.pooled,comparisons:Object.fromEntries(Object.entries(out.comparisons).map(([k,v])=>[k,{...v,families:undefined}])),actualUniqueBatchInvocations:out.actualUniqueBatchInvocations},null,2));
}
