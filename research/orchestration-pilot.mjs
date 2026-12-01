import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { cases, states, semanticStates, semanticExpected } from './orchestration-fixtures.mjs';
import { runTaskDriven } from '../src/pi/task-driven.ts';
import { defaultScheduler } from '../src/config.ts';

const path = suffix => new URL(`./orchestration-${suffix}.json`, import.meta.url);
const read = suffix => JSON.parse(readFileSync(path(suffix), 'utf8'));
const write = (suffix, data) => writeFileSync(path(suffix), JSON.stringify(data, null, 2)+'\n');
const chars = suffix => readFileSync(path(suffix), 'utf8').length;
const has = suffix => existsSync(path(suffix));
const input = cases.map(({id,code}) => ({id, prompt:`Predict the exact JSON-compatible return value of this JavaScript async function body. Do not execute it; reason manually.\n${code}`}));
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
// Trusted author-written fixtures only. No model text is passed to a runtime.
const expected = Object.fromEntries(await Promise.all(cases.map(async ({id,code}) => [id, await new AsyncFunction(code)()])));

const eligible = s => s.budget > 0 ? s.tasks.filter(([id, , deps, allowed])=>allowed && !s.done.includes(id) && deps.every(d=>s.done.includes(d))) : [];
const best = s => [...eligible(s)].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]))[0]?.[0] ?? 'STOP';
const rankAndFilter = (s,scores) => [...eligible(s)].sort((a,b)=>{
  const score = t => typeof scores?.[t[0]] === 'number' && Number.isFinite(scores[t[0]]) ? scores[t[0]] : -Infinity;
  return score(b)-score(a)||b[1]-a[1]||a[0].localeCompare(b[0]);
})[0]?.[0] ?? 'STOP';
const managementStates = [...states,...semanticStates];

if (process.argv.includes('prepare')) {
  write('inputs',input);
  write('management-inputs',managementStates);
}
if(process.argv.includes('handoffs')) {
  if(has('one-shot')) {
    const answer=read('one-shot');
    write('review-input',input.map(x=>({...x, priorAnswer:answer[x.id]})));
  }
  if(has('plan')) {
    const plan=read('plan');
    write('worker-input',input.map(x=>({...x, plannerGuidance:plan[x.id]})));
  }
}

async function schedulerExperiment() {
  const fixtures = [
    {id:'all-ready-pass',tasks:3,block:false,fail:false},
    {id:'one-blocker-recovered',tasks:3,block:true,fail:false},
    {id:'one-final-check-failure',tasks:3,block:false,fail:true},
    {id:'round-limit',tasks:4,block:false,fail:false,rounds:2},
  ];
  const records=[];
  for(const f of fixtures) {
    const events=[];let blocked=false,workCalls=0;
    const result=await runTaskDriven('Process synthetic benign work items',f.rounds??6,{digest:'base',changed:false,checks:[{id:'unit',status:'pass',exitCode:0}]},new AbortController().signal,{
      async call(role,prompt){
        events.push({role,promptChars:prompt.length});
        if(role==='planner')return {plan:'Complete tasks in dependency order',tasks:Array.from({length:f.tasks},(_,i)=>({id:`t${i}`,description:`Synthetic task ${i}`,dependsOn:i?[`t${i-1}`]:[]}))};
        if(role==='manager')return {action:'retry',notes:'Retry the blocked task'};
        if(role==='finalizer')return {notes:'Done',summary:'Repair test'};
        workCalls++;
        if(f.block&&!blocked){blocked=true;return {status:'blocked',notes:'One synthetic blocker',summary:'Blocked'};}
        return {status:'done',notes:'Done',summary:'Completed'};
      },
      async check(role){const failing=f.fail&&role.startsWith('worker')&&workCalls===f.tasks;return {digest:`candidate-${role}`,changed:true,checks:[{id:'unit',status:failing?'fail':'pass',exitCode:failing?1:0}]};},
      async checkpoint(){},
    });
    // Explicit illustrative fixed comparator, not a claim of actual GVS results.
    // Planner, brainstormer, worker+manager at every observed worker call,
    // unconditional finalizer. Both include the same observed worker count.
    const fixedCount=3+2*workCalls;
    records.push({id:f.id,result,events,taskDrivenCalls:events.length,fixedIllustrativeCalls:fixedCount,avoidedCalls:fixedCount-events.length});
  }
  // RQ3.5/3.6 structural guard: actual scheduler ranker receives only eligible IDs.
  const offered=[];
  const chosen=[];
  await runTaskDriven('Choose work',3,{digest:'base',changed:false,checks:[{id:'unit',status:'pass',exitCode:0}]},new AbortController().signal,{
    async call(role,prompt,_,focus){
      if(role==='planner')return {plan:'Dependency order',tasks:[{id:'a',description:'A',dependsOn:[]},{id:'b',description:'B',dependsOn:['a']},{id:'c',description:'C',dependsOn:[]}]};
      chosen.push(focus);return {status:'done',notes:'',summary:'Completed'};
    },
    async check(role){return {digest:role,changed:true,checks:[{id:'unit',status:'pass',exitCode:0}]};},
    async checkpoint(){},
    async rank(kind,query,candidates){offered.push({kind,ids:candidates.map(c=>c.id)});return {b:100,c:10,a:1};},
  },{rollback:true,scheduler:{...defaultScheduler,order:'decision'},decision:{mode:'chat-json',maxCalls:8,threshold:.5}});
  return {fixtures:records,guardExample:{offered,chosen}};
}

if(process.argv.includes('score')) {
  const out={scope:'One batch per model stage; logical per-case calls and visible JSON-file characters only. No actual token/cost telemetry.',cases:cases.map(c=>c.id),expected};
  const arms={};
  for(const arm of ['one-shot','review','worker']) if(has(arm)){
    const answers=read(arm);
    const correct=Object.fromEntries(cases.map(({id})=>[id,isDeepStrictEqual(answers[id],expected[id])]));
    arms[arm]={correct,success:Object.values(correct).filter(Boolean).length,total:cases.length,outputChars:chars(arm)};
  }
  if(arms['one-shot']){
    arms['one-shot'].logicalCalls=cases.length;arms['one-shot'].actualBatchInvocations=1;arms['one-shot'].promptChars=chars('inputs');
  }
  if(arms.review){arms.review.logicalCalls=2*cases.length;arms.review.actualBatchInvocations=2;arms.review.promptChars=chars('inputs')+chars('review-input');arms.review.outputChars+=chars('one-shot');}
  if(arms.worker){arms.worker.logicalCalls=2*cases.length;arms.worker.actualBatchInvocations=2;arms.worker.promptChars=chars('inputs')+chars('worker-input');arms.worker.outputChars+=chars('plan');}
  out.arms=arms;
  // Gate scores are blind predictions measured against observed paired responses.
  // Entry chooses one-shot vs planner→worker; continuation chooses one-shot vs
  // one-shot→review. No counterfactual rerun or hidden-label tuning.
  out.routing={};
  for(const [purpose,arm,handoffFile,firstOutput] of [['entry','worker','worker-input','plan'],['continue','review','review-input','one-shot']]) {
    if(!arms['one-shot']||!arms[arm])continue;
    const baseline=arms['one-shot'].correct, escalated=arms[arm].correct;
    const improves=cases.filter(({id})=>!baseline[id]&&escalated[id]).map(({id})=>id);
    const worsens=cases.filter(({id})=>baseline[id]&&!escalated[id]).map(({id})=>id);
    const oneShot=read('one-shot'), second=read(arm), first=read(firstOutput);
    const handoffs=Object.fromEntries(read(handoffFile).map(row=>[row.id,row]));
    const gateInputs=purpose==='entry'?input:read('review-input');
    const gates={};
    for(const gate of ['decision','length-heuristic','all','none','oracle']) {
      if(gate==='decision'&&!has(purpose)) continue;
      const scores=gate==='decision'?read(purpose):{};
      const selected=cases.filter(c=> gate==='all'||gate==='oracle'&&improves.includes(c.id)||gate==='length-heuristic'&&c.code.length>=430||gate==='decision'&&typeof scores[c.id]==='number'&&scores[c.id]>=.5).map(c=>c.id);
      const selectedSet=new Set(selected);
      const success=cases.filter(({id})=>selectedSet.has(id)?escalated[id]:baseline[id]).length;
      const gateCalls=gate==='decision'?cases.length:0;
      const tp=selected.filter(id=>improves.includes(id)).length;
      // Compact per-item JSON lengths for policy replay; not full batched-file
      // lengths or complete request transport sizes.
      let rolePromptChars=0,roleOutputChars=0;
      for(const item of input){
        rolePromptChars+=JSON.stringify(item).length;
        roleOutputChars+=JSON.stringify({[item.id]:selectedSet.has(item.id)?first[item.id]:oneShot[item.id]}).length;
        if(selectedSet.has(item.id)){
          rolePromptChars+=JSON.stringify(handoffs[item.id]).length;
          roleOutputChars+=JSON.stringify({[item.id]:second[item.id]}).length;
        }
      }
      const decisionPromptChars=gateCalls?gateInputs.reduce((n,x)=>n+JSON.stringify(x).length,0):0;
      const decisionOutputChars=gateCalls?cases.reduce((n,c)=>n+JSON.stringify({[c.id]:scores[c.id]}).length,0):0;
      gates[gate]={selected,success,roleCalls:cases.length+selected.length,gateCalls,logicalTotalCalls:cases.length+selected.length+gateCalls,rolePromptChars,roleOutputChars,decisionPromptChars,decisionOutputChars,labels:{tp,fp:selected.length-tp,fn:improves.length-tp,tn:cases.length-improves.length-(selected.length-tp)},...(gateCalls?{maxGateCostRelativeToAvoidedRoleCall:(cases.length-selected.length)/cases.length}:{})};
    }
    out.routing[purpose]={improves,worsens,gates};
  }
  out.management={};
  const scoreActions=(actions)=>{
    const score = group=>({legal:group.filter(s=>actions[s.id]==='STOP'?!eligible(s).length:eligible(s).some(t=>t[0]===actions[s.id])).length,optimal:group.filter(s=>actions[s.id]===(semanticExpected[s.id]??best(s))).length,total:group.length});
    return {...score(managementStates),numeric:score(states),semantic:score(semanticStates),actions};
  };
  out.management.deterministic=scoreActions(Object.fromEntries(managementStates.map(s=>[s.id,best(s)])));
  for(const arm of ['manager-terra','manager-luna','rank-luna'])if(has(arm)){
    const answers=read(arm);
    const actions=arm==='rank-luna'?Object.fromEntries(managementStates.map(s=>[s.id,rankAndFilter(s,answers[s.id])])):Object.fromEntries(managementStates.map(s=>[s.id,typeof answers[s.id]==='string'?answers[s.id]:answers[s.id]?.action]));
    out.management[arm]={...scoreActions(actions),actualBatchInvocations:1,logicalCalls:managementStates.length,inputChars:chars('management-inputs'),outputChars:chars(arm)};
  }
  if(has('effort')){
    // Mimics the production unique-max / configured threshold / fallback rule.
    // This is a classification feasibility observation, not an effort intervention.
    const scores=read('effort');
    const pick = values => {
      const levels=['low','medium','high'];
      const score = level => Number.isFinite(values?.[level])?values[level]:-1;
      levels.sort((a,b)=>score(b)-score(a));
      return score(levels[0])>=.5&&score(levels[0])>score(levels[1])?levels[0]:'medium';
    };
    const assignments=Object.fromEntries(cases.map(({id})=>[id,Object.fromEntries(['planner','worker','reviewer'].map(role=>[role,pick(scores[id]?.[role])]))]));
    const counts=Object.fromEntries(['planner','worker','reviewer'].map(role=>[role,Object.fromEntries(['low','medium','high'].map(level=>[level,cases.filter(({id})=>assignments[id][role]===level).length]))]));
    const workerObserved=Object.fromEntries(['low','medium','high'].map(level=>{
      const subset=cases.filter(({id})=>assignments[id].worker===level);
      return [level,{cases:subset.length,oneShotCorrect:subset.filter(({id})=>arms['one-shot']?.correct[id]).length}];
    }));
    out.effort={assignments,counts,workerObserved,actualBatchInvocations:1,logicalClassificationCallsIfPerRole:cases.length*3,inputChars:chars('inputs'),outputChars:chars('effort')};
  }
  out.scheduler=await schedulerExperiment();
  out.actualUniqueBatchInvocations=['one-shot','plan','review','worker','entry','continue','manager-terra','manager-luna','rank-luna','effort'].filter(has).length;
  write('results',out);
  console.log(JSON.stringify({arms:out.arms,routing:out.routing,management:out.management,scheduler:out.scheduler},null,2));
}
