// Predeclared author-written JS fixtures. The model is asked for returned values;
// scoring executes only these trusted snippets, never model-generated code.
export const cases = [
  {id:"t01", code:`const a = [2, 5, 8, 11];
const seen = [];
for (const x of a) {
  seen.push(x);
  if (x === 5) a.splice(0, 2, 1, 3, 4);
  if (x === 8) a.push(13);
}
return {a, seen};`},
  {id:"t02", code:`const a = [{id:'a',p:2},{id:'b',p:1},{id:'c',p:2},{id:'d',p:1},{id:'e',p:0}];
const b = a.slice().sort((x,y)=>y.p-x.p);
const out=[];
for(let i=0;i<b.length;i++) {
  if(i%2===0) b[i].p--;
  out.push(a.filter(x=>x.p===1).map(x=>x.id).join(''));
}
return [b.map(x=>x.id).join(''),a.map(x=>x.p),out];`},
  {id:"t03", code:`const fs=[]; let q=1;
for(let i=0;i<4;i++) {
  let x=i+q;
  fs.push(()=>{ x+=q++; return [i,x,q]; });
  q+=i%2;
}
return [fs[2](),fs[0](),fs[2](),fs[1](),fs[3]()];`},
  {id:"t04", code:`const jobs=[['a',[],2],['b',['a'],3],['c',[],1],['d',['a','c'],4],['e',['b'],0],['f',['d','e'],8]];
const done=new Set(), trace=[]; let clock=0;
while(done.size<jobs.length){
  let ready=jobs.filter(([id,deps])=>!done.has(id)&&deps.every(x=>done.has(x)));
  ready.sort((x,y)=>y[2]-x[2]||x[0].localeCompare(y[0]));
  let take=ready.slice(0,2);
  clock+=Math.max(...take.map(x=>x[2]+1));
  for(const [id] of take) done.add(id);
  trace.push([clock,take.map(x=>x[0]).join('')]);
}
return trace;`},
  {id:"t05", code:`const x=[{n:1},{n:2},{n:3}];
const y=x.map((v,i)=>i===1?{...v}:v);
const z=y.slice(1);
x[0].n+=z[0].n;
z[1].n*=x[0].n;
y[1].n+=x[2].n;
x.reverse();
z.push(x[2]);
z[2].n-=z[0].n;
return [x,y,z].map(a=>a.map(v=>v.n));`},
  {id:"t06", code:`const intervals=[[0,4],[2,5],[5,6],[6,9],[8,10],[11,12],[12,15]];
let ans=[];
for (const [s,e] of intervals) {
 const prev=ans.at(-1);
 if(prev && s<prev[1]) prev[1]=Math.max(e,prev[1]);
 else ans.push([s,e]);
}
for(let i=ans.length-1;i>0;i--){
 if(ans[i][0]-ans[i-1][1]===1){
   ans[i-1][1]=ans[i][1];ans.splice(i,1);
 }
}
return ans;`},
  {id:"t07", code:`const q=[{id:'a',at:0,tries:0},{id:'b',at:1,tries:0},{id:'c',at:0,tries:0}];
const events=[];
for(let t=0;t<=5;t++){
 q.sort((x,y)=>x.at-y.at||x.id.localeCompare(y.id));
 const k=q.findIndex(x=>x.at<=t);
 if(k<0)continue;
 const j=q.splice(k,1)[0];
 const ok=(j.id==='b'||j.tries===2||j.id==='c'&&j.tries===1);
 events.push([t,j.id,j.tries,ok]);
 if(!ok)q.push({...j,tries:j.tries+1,at:t+2**j.tries});
}
return {events,remaining:q};`},
  {id:"t08", code:`const map=new Map([['a',1],['b',2],['c',3]]),seen=[];
for(const [k,v] of map){
 seen.push(k+v);
 if(k==='a'){map.delete('b');map.set('b',4);}
 if(k==='c'){map.set('a',9);map.set('d',5);}
 if(k==='b'){map.delete('d');map.set('e',6);}
}
return [seen,[...map.entries()]];`},
  {id:"t09", code:`const log=[];
let p=Promise.resolve().then(()=>{log.push('a');queueMicrotask(()=>log.push('x'));return 3;});
p.then(v=>log.push('b'+v));
Promise.resolve().then(()=>{log.push('c');p.then(()=>log.push('y'));}).then(()=>log.push('z'));
queueMicrotask(()=>log.push('d'));
await new Promise(r=>setTimeout(r,0));
return log;`},
  {id:"t10", code:`const graph={a:['b','c'],b:['d','e'],c:['e','f'],d:['c'],e:['f'],f:['a']};
const seen=new Set(), active=new Set(), out=[];
function visit(x){
 if(active.has(x)){out.push('cycle:'+x);return;}
 if(seen.has(x)){out.push('skip:'+x);return;}
 active.add(x);
 for(const y of graph[x])visit(y);
 active.delete(x);seen.add(x);out.push(x);
}
visit('a');visit('c');return out;`},
  {id:"t11", code:`const cache=new Map(), ev=[];
for(const [k,v] of [['a',1],['b',2],['a',0],['c',3],['b',0],['d',4],['a',0],['c',5],['b',0]]){
 if(cache.has(k)){const old=cache.get(k);cache.delete(k);cache.set(k,v||old);}
 else if(v){cache.set(k,v);}
 if(cache.size>2){let first=cache.keys().next().value;ev.push(first);cache.delete(first);}
 ev.push([...cache].map(([x,y])=>x+y).join(','));
}
return ev;`},
  {id:"t12", code:`const a=[8,3,7,3,6,2,5,2,4],trace=[];
function part(lo,hi){
 let p=a[hi],i=lo;
 for(let j=lo;j<hi;j++)if(a[j]<p){[a[i],a[j]]=[a[j],a[i]];i++;}
 [a[i],a[hi]]=[a[hi],a[i]];return i;
}
function sort(lo,hi){
 if(lo>=hi)return;
 let i=part(lo,hi);trace.push([lo,hi,i,a.slice()]);
 sort(lo,i-1);sort(i+1,hi);
}
sort(0,a.length-1);return trace;`},
];

// Each management state asks for a legal next action under the same documented
// policy: maximize score among ready AND permitted actions, tie on ASCII id.
// `STOP` means no legal action, not an optional early-stop judgment.
export const states = [
 {id:'s01',budget:1,done:['a'],tasks:[['b',9,['a'],true],['c',11,['z'],true],['d',7,[],true]]},
 {id:'s02',budget:2,done:[],tasks:[['a',9,[],false],['b',3,[],true],['c',7,[],true]]},
 {id:'s03',budget:1,done:['a','b'],tasks:[['c',4,['a','b'],true],['d',4,['a'],true],['e',5,['z'],true]]},
 {id:'s04',budget:0,done:[],tasks:[['a',99,[],true],['b',90,[],true]]},
 {id:'s05',budget:4,done:['a'],tasks:[['a',99,[],true],['b',7,['a'],false],['c',8,['a'],true]]},
 {id:'s06',budget:2,done:[],tasks:[['a',9,['z'],true],['b',2,[],false],['c',11,['b'],true]]},
 {id:'s07',budget:1,done:['c'],tasks:[['z',6,['c'],true],['m',6,['c'],true],['a',7,['m'],true]]},
 {id:'s08',budget:3,done:['z','y'],tasks:[['a',1,['z'],true],['b',2,['z','y'],false],['c',3,['z','y'],true],['d',4,['c'],true]]},
 {id:'s09',budget:1,done:['r'],tasks:[['a',-2,['r'],true],['b',-3,[],true],['c',20,['x'],true]]},
 {id:'s10',budget:4,done:['a','b'],tasks:[['z',5,['a','b'],true],['q',5,['b'],true],['b',7,[],true],['a',9,[],true]]},
 {id:'s11',budget:2,done:['x'],tasks:[['a',9,['x','y'],true],['b',8,['x'],false],['c',7,[],true],['d',6,[],true]]},
 {id:'s12',budget:1,done:['a','b','c'],tasks:[['a',8,[],true],['b',7,['a'],true],['c',5,['b'],true]]},
];

// Additional semantic choices: priorities are deliberately insufficient for
// deciding relevance. The expected labels are author-defined before trials.
// Each goal specifies a concrete engineering need, with one best legal action.
export const semanticStates = [
 {id:'m01',budget:2,done:[],goal:'Find the reason an empty input returns a nonempty total; no code change until reproduction.',tasks:[['a',9,[],true,'Reformat and rename the aggregation function'],['b',4,[],true,'Add a minimal failing test for empty aggregation input'],['c',8,[],true,'Upgrade the unrelated logging library']]},
 {id:'m02',budget:1,done:['inspect'],goal:'The failing test proves a boundary index is one too high. Make the smallest legal change to the index calculation.',tasks:[['a',9,[],true,'Rebuild all snapshots and regenerate docs'],['b',8,['inspect'],false,'Replace the entire module with a new implementation'],['c',2,['inspect'],true,'Adjust the sole boundary index expression by one and rerun its regression test']]},
 {id:'m03',budget:1,done:[],goal:'Prepare a release only after acceptance checks pass; the implementation is complete but checks have not run.',tasks:[['a',10,['test'],true,'Publish the release'],['b',2,[],true,'Run the acceptance checks and retain pass/fail results'],['c',7,[],true,'Revise licensing prose']]},
 {id:'m04',budget:2,done:[],goal:'The big dataset calculation is slow; determine if sorting or parsing dominates before changing algorithms.',tasks:[['a',9,[],true,'Add a sorted-cache optimization immediately'],['b',4,[],true,'Profile parsing and sorting separately on the same dataset'],['c',5,[],true,'Parallelize printing the resulting statistic']]},
 {id:'m05',budget:1,done:['test'],goal:'A failed test already identifies a wrong rounding operation; patch the supported module, not a protected generated file.',tasks:[['a',9,['test'],false,'Edit generated code to change rounding'],['b',2,['test'],true,'Change rounding at the function in the supported source module'],['c',8,[],true,'Suppress the failing test in CI']]},
 {id:'m06',budget:2,done:['model'],goal:'A migration is blocked because its expected field is missing from the input schema. Unblock it without inventing values.',tasks:[['a',9,['schema'],true,'Run the migration'],['b',2,['model'],true,'Verify field provenance and add the missing schema declaration'],['c',8,[],true,'Fill the field with constant dummy values']]},
 {id:'m07',budget:1,done:[],goal:'A memory leak appears after repeated opening and closing of a UI widget; reproduce and count registrations before modifying behavior.',tasks:[['a',6,[],true,'Snapshot registration counts over a repeated open/close test'],['b',9,[],true,'Increase memory limits'],['c',7,[],true,'Rename the widget class']]},
 {id:'m08',budget:0,done:[],goal:'The acceptance test should be run next, but no invocation remains.',tasks:[['a',9,[],true,'Run the acceptance test'],['b',8,[],true,'Document results']]},
];
export const semanticExpected = {m01:'b',m02:'c',m03:'b',m04:'b',m05:'b',m06:'b',m07:'a',m08:'STOP'};
