// All functions below are author-written, deterministic, benign JavaScript.
// Each family has three independently specified input variants. The scorer
// evaluates only these trusted function bodies, never model-produced code.
const families = [
  {
    name: "sparse-array",
    variants: [
      {a:[3,6,9,12,15],drop:1,step:3},
      {a:[4,7,10,13,16,19],drop:2,step:2},
      {a:[2,5,8,11,14],drop:3,step:4},
    ],
    code: `const a = v.a.slice(); delete a[v.drop];
const calls=[];
const b = a.map((x,i) => {
  calls.push([i,x]);
  if (i===0) a[v.drop]=x+v.step;
  if (i===2) {delete a[i+1]; a.push(x+1);}
  return x+i;
});
return [calls, Array.from(b,x=>x??null), Array.from(a,x=>x??null)];`,
  },
  {
    name:"iteration-mutation",
    variants:[
      {a:[2,3,4,5,6,7],k:3},
      {a:[5,1,4,2,3,6],k:2},
      {a:[8,6,3,2,4,1],k:4},
    ],
    code:`const a=v.a.slice(), seen=[];
a.forEach((x,i)=>{
  seen.push([i,x]);
  if(x%2===0) a.splice(i,1);
  if(x===v.k) a.unshift(x+10);
  if(i===2) a.push(x+1);
});
return [seen,a];`,
  },
  {
    name:"nested-alias",
    variants:[
      {a:2,b:5,c:7,n:3},
      {a:6,b:1,c:4,n:5},
      {a:4,b:3,c:9,n:2},
    ],
    code:`const a={row:[{n:v.a},{n:v.b}], meta:{n:v.c}};
const b={...a,row:a.row.slice()}; const c={...b};
b.row[0].n+=v.n; c.row.push({n:v.n});
a.row[1]={n:a.meta.n}; c.meta.n+=a.row[0].n;
b.row[1].n+=c.row[2].n; c.row.reverse();
return [a,b,c].map(o=>[o.row.map(q=>q.n),o.meta.n]);`,
  },
  {
    name:"closure-state",
    variants:[
      {a:[4,1,3,2],q:1,calls:[2,0,3,2,1,0]},
      {a:[2,5,1,3],q:2,calls:[1,3,1,0,2,3]},
      {a:[3,2,1,5],q:3,calls:[0,2,3,0,1,2]},
    ],
    code:`let q=v.q; const fs=[];
for(let i=0;i<v.a.length;i++){
 let n=v.a[i]+q;
 fs.push(()=>{n+=q; q=(q+n)%7;return [i,n,q];});
 q+=i%2?2:1;
}
return v.calls.map(i=>fs[i]());`,
  },
  {
    name:"promise-order",
    variants:[{n:2,extra:true},{n:3,extra:false},{n:4,extra:true}],
    code:`const log=[];
const p=Promise.resolve(v.n).then(x=>{
  log.push("a"+x); queueMicrotask(()=>log.push("q")); return x+1;
});
p.then(x=>{log.push("b"+x); return x*2;}).then(x=>log.push("c"+x));
Promise.resolve().then(async()=>{
  log.push("d"); await p; log.push("e");
  if(v.extra) queueMicrotask(()=>log.push("f"));
}).then(()=>log.push("g"));
queueMicrotask(()=>log.push("h"));
for(let i=0;i<8;i++) await Promise.resolve();
return log;`,
  },
  {
    name:"try-finally",
    variants:[
      {a:[1,2,3,4],stop:3},
      {a:[3,5,1,2],stop:2},
      {a:[2,4,1,5],stop:5},
    ],
    code:`let n=1; const log=[];
function f(x){
  try {n+=x;if(x===v.stop) throw x;return n;}
  catch(y){n-=y;return y+n;}
  finally{n*=2; if(x%2===0){log.push(n);return n-x;} log.push(-n);}
}
const out=v.a.map(f);
return [out,log,n];`,
  },
  {
    name:"ordered-map",
    variants:[
      {a:[3,1,5],k:"b",x:4},
      {a:[2,6,1],k:"c",x:5},
      {a:[5,2,4],k:"b",x:3},
    ],
    code:`const m=new Map(["a","b","c"].map((k,i)=>[k,v.a[i]]));
const seen=[]; let step=0;
for(const [k,x] of m){
  seen.push(k+x);
  if(step===0){m.delete(v.k);m.set(v.k,v.x);m.set("d",x+1);}
  if(step===1){m.delete("d");m.set("e",x+2);}
  if(step===2){m.set("a",x+3);m.set("f",x-1);}
  step++;
}
return [seen,[...m]];`,
  },
  {
    name:"ordered-set",
    variants:[
      {a:[4,1,3,2],first:3,add:5},
      {a:[2,5,1,4],first:1,add:6},
      {a:[3,2,5,1],first:2,add:4},
    ],
    code:`const s=new Set(v.a), log=[];let i=0;
for(const x of s){
 log.push(x);
 if(i===0){s.delete(v.first);s.add(v.first);s.add(v.add);}
 if(i===1){s.delete(v.add);s.add(x+10);}
 if(i===2){s.delete(v.a[0]);s.add(v.a[0]);}
 i++;
}
return [log,[...s]];`,
  },
  {
    name:"shortest-path",
    variants:[
      {edges:[[0,1,4],[0,2,1],[2,1,2],[1,3,1],[2,3,5],[3,4,3],[1,4,6]],start:0},
      {edges:[[0,1,3],[0,2,3],[1,3,2],[2,3,1],[2,4,4],[3,4,2],[4,1,1]],start:0},
      {edges:[[0,1,2],[1,2,4],[0,2,5],[0,3,1],[3,2,2],[2,4,3],[3,4,5]],start:0},
    ],
    code:`const d=[99,99,99,99,99], parent=[-1,-1,-1,-1,-1], used=new Set(),trace=[];
d[v.start]=0;
while(used.size<5){
 const x=[0,1,2,3,4].filter(i=>!used.has(i)).sort((a,b)=>d[a]-d[b]||b-a)[0];
 used.add(x);trace.push(x);
 for(const [a,b,w] of v.edges) if(a===x&&d[a]+w<=d[b]){
   d[b]=d[a]+w; parent[b]=a;
 }
}
return [d,parent,trace];`,
  },
  {
    name:"grid-dp",
    variants:[
      {g:[[2,5,1,3],[1,4,2,5],[3,1,6,2]],bonus:2},
      {g:[[3,1,7,2],[4,2,1,6],[1,5,3,2]],bonus:1},
      {g:[[5,2,4,1],[1,6,3,2],[3,1,2,5]],bonus:3},
    ],
    code:`const g=v.g.map(r=>r.slice()), p=g.map(r=>r.map(()=>0));
for(let r=0;r<g.length;r++) for(let c=0;c<g[r].length;c++){
 if(!r&&!c) continue;
 let a=r?g[r-1][c]+((r+c)%2?v.bonus:0):99;
 let b=c?g[r][c-1]+((r+c)%2?0:v.bonus):99;
 if(a<b){g[r][c]+=a;p[r][c]=1;}
 else {g[r][c]+=b;p[r][c]=2;}
}
return [g,p];`,
  },
  {
    name:"union-find",
    variants:[
      {ops:[[0,1],[2,3],[1,3],[4,5],[3,5],[0,4],[6,2]]},
      {ops:[[5,1],[2,3],[4,6],[3,1],[6,2],[0,5],[4,0]]},
      {ops:[[3,4],[1,2],[5,6],[2,4],[6,3],[0,5],[1,6]]},
    ],
    code:`const p=[0,1,2,3,4,5,6],size=p.map(()=>1),log=[];
function f(i){while(p[i]!==i){p[i]=p[p[i]];i=p[i];}return i;}
for(const [u,w] of v.ops){
 let a=f(u),b=f(w);
 if(a===b){log.push(0);continue;}
 if(size[a]>size[b]) [a,b]=[b,a];
 p[a]=b;size[b]+=size[a];log.push(b);
}
const roots=p.map((_,i)=>f(i));
return [p,size,log,roots];`,
  },
  {
    name:"binary-heap",
    variants:[
      {ops:[4,8,2,7,0,6,1,0,5,0]},
      {ops:[6,3,9,1,0,2,5,0,4,0]},
      {ops:[7,4,4,2,0,6,3,0,1,0]},
    ],
    code:`const h=[],out=[];
function push(x){h.push(x);let i=h.length-1;
 while(i>0){const p=(i-1)>>1;if(h[p]<=h[i])break;[h[p],h[i]]=[h[i],h[p]];i=p;}}
function pop(){const r=h[0],x=h.pop(); if(h.length){h[0]=x;
 let i=0;while(2*i+1<h.length){let j=2*i+1;
 if(j+1<h.length&&h[j+1]<=h[j])j++;
 if(h[i]<=h[j])break;[h[i],h[j]]=[h[j],h[i]];i=j;}} return r;}
for(const x of v.ops){if(x)push(x);else out.push([pop(),h.slice()]);}
return [out,h];`,
  },
  {
    name:"interval-sweep",
    variants:[
      {a:[[0,5],[2,7],[5,8],[6,9],[9,10],[1,3]]},
      {a:[[1,4],[1,5],[4,6],[5,8],[8,10],[3,7]]},
      {a:[[0,2],[2,5],[2,3],[4,7],[6,9],[7,10]]},
    ],
    code:`const es=v.a.flatMap(([s,e],i)=>[[s,1,i],[e,-1,i]]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]||a[2]-b[2]);
const active=new Set(),log=[];let area=0,last=0,peak=0;
for(const [t,k,i] of es){area+=(t-last)*active.size;last=t;
 if(k===1)active.add(i);else active.delete(i);
 if(active.size>peak){peak=active.size;log.push([t,[...active]]);}
}
return [area,peak,log];`,
  },
  {
    name:"weighted-cache",
    variants:[
      {cap:5,a:[["a",2],["b",1],["c",3],["b",0],["d",2],["a",1],["c",0],["b",2]]},
      {cap:6,a:[["b",3],["a",2],["c",2],["a",0],["d",4],["b",0],["c",3],["d",0]]},
      {cap:5,a:[["a",1],["c",4],["d",1],["c",0],["b",2],["d",0],["b",4],["a",2]]},
    ],
    code:`const q=new Map(),ev=[];let used=0;
for(const [k,w] of v.a){
 if(q.has(k)){const old=q.get(k);used-=old;q.delete(k);q.set(k,w||old);used+=w||old;}
 else if(w){q.set(k,w);used+=w;}
 const cut=[];while(used>v.cap){const k=q.keys().next().value;used-=q.get(k);q.delete(k);cut.push(k);}
 ev.push([cut,[...q.keys()].join(""),used]);
}
return ev;`,
  },
  {
    name:"sliding-median",
    variants:[
      {a:[5,1,4,2,6,3,7,2],k:4},
      {a:[3,8,2,2,5,1,6,3],k:3},
      {a:[6,1,3,5,2,4,3,8],k:4},
    ],
    code:`const q=[],hist=[];let s=0;
for(let i=0;i<v.a.length;i++){
 q.push(v.a[i]);q.sort((a,b)=>a-b);
 if(i>=v.k){q.splice(q.indexOf(v.a[i-v.k]),1);}
 if(q.length===v.k){
  const m=q[(q.length-1)>>1];s+=m;hist.push([m,q.at(-1)-q[0],s]);
 }
}
return [hist,q];`,
  },
  {
    name:"stack-expression",
    variants:[
      {a:[5,2,"+",3,4,"-", "*",2,"+"],t:3},
      {a:[6,3,"-",4,2,"+", "*",5,"-"],t:4},
      {a:[2,5,"*",4,1,"+", "-",3,"*"],t:2},
    ],
    code:`const s=[],hist=[];
for(const x of v.a){
 if(typeof x==="number")s.push(x);
 else{let b=s.pop(),a=s.pop();s.push(x==="+"?a+b:x==="-"?a-b:a*b);}
 if(s.length&&Math.abs(s.at(-1))%v.t===0){s[s.length-1]+=s.length;}
 hist.push(s.slice());
}
return hist;`,
  },
  {
    name:"generator-state",
    variants:[
      {a:[3,1,4,2],n:2,steps:[1,3,2,4,1]},
      {a:[2,5,1,3],n:1,steps:[3,2,5,1,2]},
      {a:[4,2,3,5],n:3,steps:[2,4,1,2,6]},
    ],
    code:`function* walk(a,n){let t=n;
 for(let i=0;i<a.length;i++){let x=yield a[i]+t;
 t+=x??1;if(t%2===0)t-=i;
 }return t;
}
const g=walk(v.a,v.n),out=[];
for(const n of v.steps){const x=g.next(n);out.push([x.value??null,x.done]);}
return out;`,
  },
  {
    name:"regex-replace",
    variants:[
      {s:"a2 b11 c3 a4 b5",k:3},
      {s:"c9 a1 b22 c4 a7",k:4},
      {s:"b5 c12 a2 b7 c1",k:2},
    ],
    code:`let n=0,trace=[];
const s=v.s.replace(/([abc])(\\d+)/g,(m,c,x,i)=>{
 const a=Number(x);n+=a%v.k;
 trace.push([c,a,i,n]);
 return c.repeat(a%3+1)+String(n);
});
return [s,trace,s.split(/\\d+/).filter(Boolean)];`,
  },
  {
    name:"recursive-tree",
    variants:[
      {g:[[2,[1,3]],[4,[2,[1,5]]],3],k:2},
      {g:[[1,[4,2]],[3,[5,[2,1]]],4],k:3},
      {g:[[3,[2,1]],[5,[1,[4,2]]],2],k:2},
    ],
    code:`const trace=[];let s=0;
function f(x,d=0){
 if(Array.isArray(x)){let t=0;for(const y of (d%2?x.slice().reverse():x))t+=f(y,d+1);
 trace.push([d,t]);return t+d;}
 s+=(x+d)%v.k;return x+s;
}
return [f(v.g),s,trace];`,
  },
  {
    name:"bitwise-state",
    variants:[
      {a:[3,7,2,5,9,1],seed:6,mask:15},
      {a:[5,2,8,4,3,7],seed:9,mask:31},
      {a:[2,6,1,9,4,5],seed:3,mask:15},
    ],
    code:`let s=v.seed,t=0;const out=[];
for(let i=0;i<v.a.length;i++){
 const x=v.a[i];t^=(s+x)<<(i%3);
 s=((s<<1)^(x+(t&7)))&v.mask;
 if(s&1)t^=s>>1;
 out.push([s,t,t&v.mask]);
}
return out;`,
  },
];

export const cases = families.flatMap((f,i)=>f.variants.map((v,j)=>({
  id: `c${String(i+1).padStart(2,"0")}${"abc"[j]}`,
  family:f.name,
  code:`const v=${JSON.stringify(v)};\n${f.code}`,
})));
