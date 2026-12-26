/** Halaman dashboard (satu berkas HTML, tanpa library luar). Khusus layar desktop. Tema gelap dengan hijau neon. */
const css = `
:root{color-scheme:dark;--bg:#0a0a0b;--card:#0e0f11;--raise:#16181b;--line:#1e2024;--line2:#2b2e34;--ink:#ebebeb;--ink2:#c7cad1;--mut:#9196a1;--up:#66ff99;--down:#ff6680;--warn:#ffc857;--onup:#052e16}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 Geist,"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif;min-width:1100px}
h1,h2,p{margin:0}h2{font-size:14px;font-weight:600}a{color:inherit}button,select,input{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--up);outline-offset:2px}
.up{color:var(--up)}.down{color:var(--down)}.mut{color:var(--mut)}.num{font-variant-numeric:tabular-nums}
header{display:flex;align-items:center;gap:20px;height:64px;padding:0 24px;border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px;font-size:16px;font-weight:650}
.strip{flex:1;min-width:0;display:flex;gap:20px;overflow:hidden;white-space:nowrap;font-size:13px;color:var(--ink2);-webkit-mask-image:linear-gradient(90deg,#000 92%,transparent);mask-image:linear-gradient(90deg,#000 92%,transparent)}
.btn{background:var(--raise);border:1px solid var(--line);border-radius:10px;padding:8px 14px;cursor:pointer}.btn:hover{background:var(--line)}
main{max-width:1400px;margin:0 auto;padding:20px 24px 60px;display:grid;grid-template-columns:340px minmax(0,1fr);gap:20px;align-items:start}
.col{display:grid;gap:12px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px}
.who{display:flex;align-items:center;gap:14px}.who svg{flex:none}.who .t{font-size:20px;font-weight:650}
.state{display:flex;align-items:center;gap:7px;color:var(--ink2)}.dot{width:8px;height:8px;border-radius:50%;background:var(--mut);flex:none}.dot.ok{background:var(--up)}.dot.bad{background:var(--down)}.dot.warn{background:var(--warn)}
.facts{display:grid;gap:10px;margin-top:18px}.facts>div{display:flex;justify-content:space-between;gap:12px}.facts b{font-weight:550;text-align:right}
.big{font-size:26px;font-weight:650;line-height:1.2;margin-top:8px}.sub{color:var(--mut);font-size:13px;margin-top:4px}
.meter{height:8px;border-radius:99px;background:#1b3325;margin-top:12px;overflow:hidden}.meter i{display:block;height:100%;border-radius:99px;background:var(--up)}
.meter.warn{background:#3a2f16}.meter.warn i{background:var(--warn)}.meter.bad{background:#3b1c23}.meter.bad i{background:var(--down)}
.heat{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;margin-top:12px}.heat i{height:22px;border-radius:5px;background:var(--raise)}
.bar{display:flex;gap:10px;align-items:center}.seg{display:flex;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:3px}
.seg button{border:0;background:none;padding:6px 12px;border-radius:7px;color:var(--mut);cursor:pointer}.seg button:hover{color:var(--ink)}.seg button[aria-pressed=true]{background:var(--line);color:var(--ink)}
select{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 10px}
.hero{padding:22px 24px 12px}.hero .v{font-size:48px;font-weight:650;letter-spacing:-1px;line-height:1.1;margin-top:6px}
.stats{display:flex;gap:36px;margin:14px 0 6px}.stats b{display:block;font-size:16px;font-weight:600}.stats span{color:var(--mut);font-size:13px}
.plot{position:relative}.plot svg{display:block;width:100%}.plot text{fill:var(--mut);font-size:12px;font-variant-numeric:tabular-nums}
.empty{position:absolute;inset:0 0 56%;display:grid;place-content:center;text-align:center;color:var(--ink2);pointer-events:none;gap:4px}
#tip{position:fixed;z-index:9;pointer-events:none;background:var(--raise);border:1px solid var(--line2);border-radius:10px;padding:8px 12px;font-size:13px;max-width:280px;display:none}#tip b{display:block;font-size:15px}
.tabs{display:flex;gap:22px;border-bottom:1px solid var(--line);padding:0 20px}.tabs button{background:none;border:0;border-bottom:2px solid transparent;padding:14px 0 12px;color:var(--mut);cursor:pointer;font-weight:550}.tabs button:hover{color:var(--ink)}.tabs button[aria-selected=true]{color:var(--ink);border-color:var(--up)}
.pane{padding:6px 20px 16px}.item{display:flex;align-items:center;gap:14px;padding:12px 0;border-bottom:1px solid var(--line)}.item:last-child{border:0}
.av{width:38px;height:38px;border-radius:50%;display:grid;place-content:center;background:var(--line);color:var(--ink2);font-weight:650;flex:none}
.item .m{flex:1;min-width:0}.item .m div:first-child{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.item .m a{text-decoration:none}.item .m a:hover{text-decoration:underline}.item .r{text-align:right;font-weight:600}.item .r .sub{font-weight:400;margin:0}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:11px 8px;text-align:right;border-bottom:1px solid var(--line)}th{font-size:13px;color:var(--mut);font-weight:500}th:first-child,td:first-child{text-align:left}tr:last-child td{border-bottom:0}
.tag{display:inline-block;padding:2px 9px;border-radius:6px;font-size:13px;background:var(--line)}.tag.buang{color:var(--down)}.tag.pertahankan{color:var(--up)}.tag.pantau{color:var(--warn)}
.note{color:var(--mut);font-size:13px;margin:12px 0 4px;max-width:85ch}.none{padding:34px 0;text-align:center;color:var(--mut)}
form.login{max-width:360px;margin:16vh auto;display:grid;gap:14px;padding:28px}form.login input{background:var(--raise);padding:11px 12px;border:1px solid var(--line2);border-radius:10px}
button.pri{padding:11px 12px;border:0;border-radius:10px;background:var(--up);color:var(--onup);font-weight:600;cursor:pointer}button.pri:hover{background:#8affb1}.err{color:var(--down)}
@media (prefers-reduced-motion:no-preference){.btn,.seg button,.tabs button{transition:color .12s,background .12s}}
`;
const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Cangkir kopi yang uapnya berupa garis harga. */
const logo = (s: number) => `<svg width="${s}" height="${s}" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M6 14h17v7a6 6 0 0 1-6 6h-5a6 6 0 0 1-6-6z" fill="#66ff99"/><path d="M23 16h2a3 3 0 0 1 0 7h-2" stroke="#66ff99" stroke-width="2"/><path d="M7 10l4-4 4 3 6-6" stroke="#ebebeb" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const head = (title: string) => `<!doctype html><html lang="id"><meta charset="utf-8"><title>${title}</title><style>${css}</style>`;

export const loginPage = (msg = "") => `${head("Masuk · Kopi Trading")}
<body><form class="login card" method="post" action="/login"><div class="brand">${logo(28)}<h1 style="font-size:18px">Kopi Trading</h1></div><label for="pw" class="mut">Password dashboard</label>
<input id="pw" type="password" name="password" autocomplete="current-password" autofocus required>
${msg ? `<div class="err" role="alert">${esc(msg)}</div>` : ""}<button class="pri">Masuk</button></form></body></html>`;

export const appPage = () => `${head("Kopi Trading")}
<body><header><div class="brand">${logo(26)}<h1 style="font-size:16px">Kopi Trading</h1></div><div class="strip num" id="strip"></div><form method="post" action="/logout"><button class="btn">Keluar</button></form></header>
<main>
<div class="col">
<section class="card"><div class="who">${logo(52)}<div><div class="t" id="mode">Memuat</div><div class="state" id="state"></div></div></div><div class="facts" id="facts"></div></section>
<section class="card" id="goal"></section>
<section class="card" id="quota"></section>
<section class="card"><h2>Aktivitas 35 hari</h2><div class="sub" id="heatSub"></div><div class="heat" id="heat"></div></section>
<section class="card" id="main"></section>
</div>
<div class="col">
<div class="bar"><div class="seg" id="range" role="group" aria-label="Rentang waktu"></div><select id="wallet" aria-label="Wallet"></select><div class="seg" id="variant" role="group" aria-label="Cara hitung" style="margin-left:auto"></div></div>
<section class="card hero"><h2 class="mut" id="heroT"></h2><div class="v" id="heroV"></div><div class="stats num" id="stats"></div><div class="plot" id="line"></div></section>
<section class="card"><h2 id="barsT"></h2><div class="plot" id="bars" style="margin-top:10px"></div></section>
<section class="card" style="padding:0"><div class="tabs" id="tabs" role="tablist"></div><div class="pane" id="pane" role="tabpanel"></div></section>
</div>
</main><div id="tip"></div>
<script>
const $=id=>document.getElementById(id),DAY=864e5,NS="http://www.w3.org/2000/svg";
const usd=x=>(Math.abs(x)<0.005?"":x<0?"−":"+")+"$"+Math.abs(x).toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:2});
const cls=x=>x>=0.005?"up":x<=-0.005?"down":"mut";
const dt=(t,o)=>new Date(t).toLocaleString("id-ID",o),when=t=>dt(t,{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}),hm=t=>dt(t,{hour:"2-digit",minute:"2-digit"}),dm=t=>dt(t,{day:"numeric",month:"short"});
const ago=ms=>{const m=Math.max(0,Math.round(ms/6e4));return m<60?m+" mnt":m<1440?Math.floor(m/60)+" jam "+m%60+" mnt":Math.floor(m/1440)+" hari"};
function el(tag,attrs,...kids){const e=document.createElement(tag);for(const[k,v]of Object.entries(attrs||{}))e.setAttribute(k,v);for(const c of kids)e.append(c);return e}
function sv(tag,attrs,txt){const e=document.createElementNS(NS,tag);for(const[k,v]of Object.entries(attrs))e.setAttribute(k,v);if(txt!=null)e.textContent=txt;return e}
const tip=$("tip");
function showTip(x,y,v,...rows){tip.replaceChildren(el("b",{},v),...rows.map(r=>el("div",{class:"mut"},r)));tip.style.display="block";const r=tip.getBoundingClientRect();tip.style.left=Math.max(8,Math.min(innerWidth-r.width-8,x+14))+"px";tip.style.top=Math.max(8,y-r.height-12)+"px"}
const hideTip=()=>{tip.style.display="none"};
function hover(e,...a){e.addEventListener("pointermove",v=>showTip(v.clientX,v.clientY,...a));e.addEventListener("pointerleave",hideTip);e.addEventListener("focus",()=>{const r=e.getBoundingClientRect();showTip(r.left,r.top,...a)});e.addEventListener("blur",hideTip);e.setAttribute("tabindex","0");e.setAttribute("aria-label",a.join(", "))}

const RANGES=[["1","24 jam",DAY],["7","7 hari",7*DAY],["30","30 hari",30*DAY],["all","Semua",0]],VARS=[["main","Uang asli"],["real","Realistis"],["cicil","Cicil"],["ideal","Ideal"]],TABS=[["open","Terbuka"],["closed","Ditutup"],["wallets","Per wallet"],["rules","Aturan"]];
const VAR_TXT={main:"dari dompet bot, sudah termasuk semua biaya",real:"sudah termasuk delay, biaya, dan slippage",cicil:"ikut menjual sebagian saat target menjual sebagian",ideal:"tanpa delay dan biaya jaringan, terlalu optimis"};
let D=null,S={range:"all",variant:"real",wallet:"",tab:"open"};
const seg=(id,list,key)=>$(id).replaceChildren(...list.map(([v,t])=>{const b=el("button",{type:"button","aria-pressed":String(S[key]===v)},t);b.onclick=()=>{S[key]=v;seg(id,list,key);draw()};return b}));

/** Trade dalam saringan yang dipilih, plus titik awal grafik. */
function slice(){
  const now=Date.now(),span=RANGES.find(r=>r[0]===S.range)[2],all=D.trades.filter(t=>t[4]===S.variant&&(!S.wallet||t[1]===S.wallet));
  const from=span?now-span:all.length?all[0][0]-Math.max(6e5,(now-all[0][0])*.02):now-DAY;
  return{now,from,list:all.filter(t=>t[0]>=from),before:!span&&!S.wallet?D.before[S.variant]:0};
}
function niceTicks(lo,hi){const raw=(hi-lo)/4||1,p=Math.pow(10,Math.floor(Math.log10(raw))),step=[1,2,2.5,5,10].map(m=>m*p).find(s=>s>=raw),out=[];for(let v=Math.floor(lo/step+1e-9)*step;v<hi+step*.999;v+=step)out.push(Math.abs(v)<1e-9?0:v);return out}
const tick=v=>(v<0?"−$":"$")+Math.abs(v).toLocaleString("en-US",{maximumFractionDigits:2});
function frame(box,H,lo,hi){
  const W=Math.max(600,box.clientWidth),L=8,R=64,T=14,B=26,ticks=niceTicks(lo,hi),a=ticks[0],b=ticks[ticks.length-1];
  const y=v=>T+(b-v)/(b-a)*(H-T-B),s=sv("svg",{viewBox:"0 0 "+W+" "+H,height:H,role:"img"});
  for(const v of ticks){s.append(sv("line",{x1:L,x2:W-R,y1:y(v),y2:y(v),stroke:v===0?"#3f424a":"#1e2024"}),sv("text",{x:W-R+10,y:y(v)+4},tick(v)))}
  return{s,W,L,R,T,B,H,y};
}
function lineChart(q){
  const box=$("line");let sum=q.before;const pts=[{t:q.from,v:sum}];
  for(const t of q.list){sum+=t[5];pts.push({t:t[0],v:sum,tr:t})}pts.push({t:q.now,v:sum});
  const vs=pts.map(p=>p.v),none=!q.list.length,f=frame(box,300,none?-1:Math.min(0,...vs),none?1:Math.max(0,...vs)),{s,W,L,R,T,B,H,y}=f;
  const x=t=>L+(t-q.from)/(q.now-q.from)*(W-L-R),col=none?"#757c8a":sum<0?"#ff6680":"#66ff99";
  s.setAttribute("aria-label","Untung-rugi kumulatif, sekarang "+usd(sum));
  const n=6,tf=q.now-q.from<=2*DAY?hm:dm;let last="";for(let i=0;i<n;i++){const t=q.from+(q.now-q.from)*i/(n-1),lb=tf(t);if(lb!==last)s.append(sv("text",{x:x(t),y:H-6,"text-anchor":i===0?"start":i===n-1?"end":"middle"},lb));last=lb}
  const d=pts.map((p,i)=>(i?"L":"M")+x(p.t).toFixed(1)+" "+y(p.v).toFixed(1)).join("");
  s.append(sv("path",{d:d+"L"+x(q.now)+" "+y(0)+"L"+x(q.from)+" "+y(0)+"Z",fill:col,opacity:.1}),sv("path",{d,fill:"none",stroke:col,"stroke-width":2,"stroke-linejoin":"round","stroke-linecap":"round"}),sv("circle",{cx:x(q.now),cy:y(sum),r:5,fill:col,stroke:"#0e0f11","stroke-width":2}));
  box.replaceChildren(s);
  if(none){box.append(el("div",{class:"empty"},el("b",{},S.variant==="main"?"Belum ada trade uang asli di rentang ini":"Belum ada trade selesai di rentang ini"),el("span",{class:"mut"},S.variant==="main"?"Pilih Realistis untuk melihat hasil simulasi.":"Grafik terisi sendiri setelah bot membeli lalu menjual.")));return}
  const cur=sv("line",{y1:T,y2:H-B,stroke:"#757c8a",visibility:"hidden"}),dot=sv("circle",{r:5,fill:col,stroke:"#0e0f11","stroke-width":2,visibility:"hidden"}),hit=sv("rect",{x:0,y:0,width:W,height:H,fill:"transparent"});
  const real=pts.filter(p=>p.tr);let at=real.length-1;
  const pick=(p,cx,cy)=>{for(const e of[cur,dot])e.setAttribute("visibility","visible");cur.setAttribute("x1",x(p.t));cur.setAttribute("x2",x(p.t));dot.setAttribute("cx",x(p.t));dot.setAttribute("cy",y(p.v));showTip(cx,cy,usd(p.v),when(p.t),(p.tr[2]||"Token tanpa nama")+" "+usd(p.tr[5]))};
  const off=()=>{for(const e of[cur,dot])e.setAttribute("visibility","hidden");hideTip()};
  hit.addEventListener("pointermove",e=>{const r=s.getBoundingClientRect(),px=(e.clientX-r.left)*W/r.width;at=0;real.forEach((p,i)=>{if(Math.abs(x(p.t)-px)<Math.abs(x(real[at].t)-px))at=i});pick(real[at],e.clientX,e.clientY)});hit.addEventListener("pointerleave",off);
  s.setAttribute("tabindex","0");const key=()=>{const r=s.getBoundingClientRect(),p=real[at];pick(p,r.left+x(p.t)*r.width/W,r.top+y(p.v))};
  s.addEventListener("focus",()=>{if(s.matches(":focus-visible"))key()});s.addEventListener("blur",off);s.addEventListener("keydown",e=>{const k={ArrowLeft:-1,ArrowRight:1}[e.key];if(k){e.preventDefault();at=Math.max(0,Math.min(real.length-1,at+k));key()}});
  s.append(cur,dot,hit);
}
function barChart(q){
  const hour=S.range==="1",floor=t=>{const d=new Date(t);hour?d.setMinutes(0,0,0):d.setHours(0,0,0,0);return d.getTime()};
  const next=t=>{const d=new Date(t);hour?d.setHours(d.getHours()+1):d.setDate(d.getDate()+1);return d.getTime()};
  let bs=[];for(let t=floor(q.from);t<=q.now;t=next(t))bs.push({t,end:next(t),v:0,n:0});
  const g=Math.ceil(bs.length/60);if(g>1)bs=bs.reduce((a,b,i)=>{if(i%g)a[a.length-1].end=b.end;else a.push(b);return a},[]);
  for(const t of q.list){const b=bs.find(b=>t[0]>=b.t&&t[0]<b.end);if(b){b.v+=t[5];b.n++}}
  $("barsT").textContent="Untung-rugi "+(hour?"per jam":g>1?"per "+g+" hari":"per hari");
  const none=!q.list.length,f=frame($("bars"),190,none?-1:Math.min(0,...bs.map(b=>b.v)),none?1:Math.max(0,...bs.map(b=>b.v))),{s,W,L,R,T,B,H,y}=f,slot=(W-L-R)/bs.length,w=Math.min(24,Math.max(2,slot-2)),every=Math.ceil(bs.length/8);
  s.setAttribute("aria-label",$("barsT").textContent);s.setAttribute("role","group");
  bs.forEach((b,i)=>{
    const cx=L+slot*(i+.5),x0=cx-w/2,y0=y(0),y1=y(b.v),h=Math.abs(y1-y0),r=Math.min(4,h,w/2),k=b.v<0?-1:1;
    if(i%every===0)s.append(sv("text",{x:cx,y:H-6,"text-anchor":i===0&&slot<40?"start":"middle"},hour?hm(b.t):dm(b.t)));
    if(!b.n)return;
    s.append(sv("path",{d:"M"+x0+" "+y0+"V"+(y1+k*r)+"Q"+x0+" "+y1+" "+(x0+r)+" "+y1+"H"+(x0+w-r)+"Q"+(x0+w)+" "+y1+" "+(x0+w)+" "+(y1+k*r)+"V"+y0+"Z",fill:b.v<0?"#ff6680":"#66ff99"}));
    const hit=sv("rect",{x:cx-slot/2,y:T,width:slot,height:H-T-B,fill:"transparent"});hover(hit,usd(b.v),hour?when(b.t):g>1?dm(b.t)+" sampai "+dm(b.end-1):dt(b.t,{weekday:"long",day:"numeric",month:"short"}),b.n+" trade");s.append(hit);
  });
  $("bars").replaceChildren(s);
}
const okMint=m=>/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m);
function item(name,mint,sub,right,rsub,c){
  const nm=name||"Token tanpa nama",a=okMint(mint)?el("a",{href:"https://pump.fun/coin/"+mint,target:"_blank",rel:"noopener noreferrer"},nm):nm;
  return el("div",{class:"item"},el("div",{class:"av","aria-hidden":"true"},(Array.from(nm.replace(/^[^A-Za-z0-9]+/,""))[0]||"?").toUpperCase()),el("div",{class:"m"},el("div",{},a),el("div",{class:"sub"},sub)),el("div",{class:"r num"},el("div",{class:c},right),el("div",{class:"sub"},rsub)));
}
function table(headers,rows){return el("table",{},el("tr",{},...headers.map(h=>el("th",{},h))),...rows.map(r=>el("tr",{},...r.map(c=>c instanceof Node?c:el("td",{},c)))))}
const money=v=>el("td",{class:cls(v)},usd(v)),pct=t=>t.n?Math.round(t.wins/t.n*100)+"%":"–",judge=j=>el("td",{},el("span",{class:"tag "+(j.includes(" ")?"":j)},j)),none=t=>el("div",{class:"none"},t);
/** Posisi uang asli selalu tampil; posisi simulasi hanya di tampilan simulasi. */
const realOpen=()=>(D.mainnet&&D.mainnet.open)||[],paperOpen=()=>S.variant==="main"?[]:D.positions,openCount=()=>realOpen().length+paperOpen().length;
function pane(q){
  const P=$("pane"),out=[];
  $("tabs").replaceChildren(...TABS.map(([v,t])=>{const n=v==="open"?openCount():v==="closed"?q.list.length:null,b=el("button",{type:"button",role:"tab","aria-selected":String(S.tab===v)},t+(n?" "+n:""));b.onclick=()=>{S.tab=v;pane(slice())};return b}));
  if(S.tab==="open"){
    for(const p of realOpen().filter(p=>!S.wallet||p.label===S.wallet))out.push(item(p.name,"","Uang asli, mengikuti "+p.label+", sejak "+hm(Date.parse(p.since)),"$"+p.usd.toFixed(2),p.state,""));
    for(const p of paperOpen().filter(p=>!S.wallet||p.label===S.wallet)){const c=p.changePct;out.push(item(p.name,p.mint,"Mengikuti "+p.label+", dipegang "+ago(Date.now()-p.entryMs)+(p.onlyCicil?", tinggal sisa cicil":p.sellAt>Date.now()?", rencana jual "+hm(p.sellAt):""),c==null?"$"+p.usd.toFixed(2):(c<0?"−":"+")+Math.abs(c).toFixed(1)+"%",c==null?"modal simulasi":"modal $"+p.usd.toFixed(2)+", harga "+hm(p.priceAt),c==null?"":cls(c)))}
    if(!out.length)out.push(none("Tidak ada posisi terbuka. Bot membeli saat target membeli."));
  }else if(S.tab==="closed"){
    for(const t of q.list.slice(-50).reverse())out.push(item(t[2],t[3],"Mengikuti "+t[1],usd(t[5]),when(t[0]),cls(t[5])));
    if(!out.length)out.push(none("Belum ada trade selesai di rentang ini."));else if(q.list.length>50)out.push(el("p",{class:"note"},"Menampilkan 50 terbaru dari "+q.list.length+" trade."));
  }else if(S.tab==="wallets"){
    out.push(el("p",{class:"note"},"Dihitung sejak awal, tidak ikut pilihan waktu di atas. Untung-rugi memakai cara hitung Realistis."));
    out.push(D.wallets.length?table(["Wallet","Trade","Menang","Untung-rugi","Tanpa 3 terbaik","Saran"],D.wallets.map(w=>[w.label,String(w.real.n),pct(w.real),money(w.real.pnl),money(w.real.noTop3),judge(w.real.judgement)])):none("Belum ada trade selesai."));
    out.push(el("p",{class:"note"},"Saran muncul setelah "+D.minTrades+" trade. Buang: total rugi. Pantau: untung hanya karena beberapa trade beruntung. Dashboard tidak mengubah apa pun, keputusan tetap di kamu."));
  }else{
    out.push(el("p",{class:"note"},"Dihitung sejak awal, dari semua wallet."));
    out.push(table(["Cara hitung","Trade","Menang","Untung-rugi","Saran"],D.rules.map(r=>[VARS.find(v=>v[0]===r.rule)[1],String(r.result.n),pct(r.result),money(r.result.pnl),judge(r.result.judgement)])));
    const f=D.filter;if(f)out.push(el("h2",{style:"margin-top:22px"},"Saringan token"),table(["Kelompok","Trade","Menang","Untung-rugi","Tanpa 3 terbaik"],[["Lolos",f.passed.real],["Ditolak",f.rejected.real]].map(([k,t])=>[k,String(t.n),pct(t),money(t.pnl),money(t.noTop3)])));
  }
  P.replaceChildren(...out);
}
function draw(){
  if(!D)return;side();const q=slice(),sum=q.before+q.list.reduce((a,t)=>a+t[5],0),wins=q.list.filter(t=>t[5]>0).length,ps=q.list.map(t=>t[5]);
  $("heroT").textContent=(S.variant==="main"?"Untung-rugi uang asli, ":"Untung-rugi simulasi, ")+VAR_TXT[S.variant];$("heroV").textContent=q.list.length?usd(sum):"$0.00";$("heroV").className="v "+(q.list.length?cls(sum):"");
  const st=(t,v,c)=>el("div",{},el("b",{class:c||""},v),el("span",{},t));
  $("stats").replaceChildren(st("Trade selesai",String(ps.length)),st("Menang",ps.length?Math.round(wins/ps.length*100)+"%":"–"),st("Rata-rata",ps.length?usd(sum/ps.length):"–"),st("Terbaik",ps.length?usd(Math.max(...ps)):"–",ps.length?cls(Math.max(...ps)):""),st("Terburuk",ps.length?usd(Math.min(...ps)):"–",ps.length?cls(Math.min(...ps)):""));
  hideTip();lineChart(q);barChart(q);pane(q);
}
function side(){
  const b=D.bot,m=D.mainnet,kind=S.variant==="main"?"main":"real",fact=(k,v)=>el("div",{},el("span",{class:"mut"},k),el("b",{},v));
  $("mode").textContent=b.mainnetEnabled?"Uang asli menyala":"Mode simulasi";
  $("state").replaceChildren(el("span",{class:"dot "+(!b.alive?"bad":b.stopped?"warn":"ok")}),!b.alive?"Bot tidak terdeteksi":b.stopped?"Berhenti membeli":"Bot jalan");
  $("facts").replaceChildren(fact("Target",(b.targets||[]).join(", ")||"–"),fact("Posisi terbuka",String(openCount())),fact("Kabar terakhir",b.ageSec==null?"belum ada":b.ageSec<60?b.ageSec+" detik lalu":ago(b.ageSec*1e3)+" lalu"));
  const mg=m&&m.goal,g=kind==="main"?mg&&{goalUsd:mg.goalUsd,since:mg.since,real:mg.pnlUsd}:D.goal,G=$("goal");if(g){const p=Math.max(0,Math.min(100,g.real/g.goalUsd*100));G.replaceChildren(el("h2",{},"Target untung $"+g.goalUsd),el("div",{class:"big "+cls(g.real)},usd(g.real)),el("div",{class:"sub"},(kind==="main"?"Uang asli, sejak ":"Simulasi realistis, sejak ")+dm(Date.parse(g.since))),el("div",{class:"meter",role:"img","aria-label":p.toFixed(0)+"% dari target"},el("i",{style:"width:"+p+"%"})))}G.hidden=!g;
  const k=b.quotaPct,Q=$("quota");if(k!=null)Q.replaceChildren(el("h2",{},"Kuota Helius"),el("div",{class:"big"},k.toFixed(1)+"%"),el("div",{class:"sub"},b.quotaExhausted?"Habis, bot berhenti membeli":"terpakai bulan ini"),el("div",{class:"meter "+(b.quotaExhausted||k>=95?"bad":k>=80?"warn":"")},el("i",{style:"width:"+Math.min(100,k)+"%"})));Q.hidden=k==null;
  const M=$("main");M.replaceChildren(el("h2",{},"Uang asli hari ini"),m?el("div",{class:"big "+cls(m.pnlUsd)},usd(m.pnlUsd)):el("div",{class:"sub"},"Belum dipakai. Semua angka simulasi."),...(m?[el("div",{class:"sub"},m.trades+" trade, "+m.open.length+" posisi terbuka")]:[]));
  // aktivitas: jumlah trade realistis per hari
  const t0=new Date();t0.setHours(0,0,0,0);const days=[];for(let i=34;i>=0;i--){const d=new Date(t0);d.setDate(d.getDate()-i);days.push(d.getTime())}
  const cnt=days.map((d,i)=>D.trades.filter(t=>t[4]===kind&&t[0]>=d&&t[0]<(days[i+1]||Infinity)).length),mx=Math.max(1,...cnt),shades=["#1c4a30","#2c7a4c","#46b872","#66ff99"];
  $("heatSub").textContent=cnt.filter(Boolean).length+" dari 35 hari ada trade";
  $("heat").replaceChildren(...days.map((d,i)=>{const c=el("i",{role:"img"});if(cnt[i])c.style.background=shades[Math.ceil(cnt[i]/mx*4)-1];hover(c,cnt[i]+" trade",dt(d,{weekday:"long",day:"numeric",month:"long"}));if(!cnt[i])c.removeAttribute("tabindex");return c}));
  $("strip").replaceChildren(...D.trades.filter(t=>t[4]===kind).slice(-10).reverse().map(t=>el("span",{},(t[2]||"Tanpa nama").slice(0,18)+" ",el("b",{class:cls(t[5])},usd(t[5])))));
  const ws=[...new Set([...(b.targets||[]),...D.wallets.map(w=>w.label)])];if(S.wallet&&!ws.includes(S.wallet))S.wallet="";
  const sel=$("wallet");if(document.activeElement!==sel){sel.replaceChildren(el("option",{value:""},"Semua wallet"),...ws.map(w=>el("option",{value:w},w)));sel.value=S.wallet}
}
let lastJson="",wasLive=null;
async function load(){try{const r=await fetch("/api/overview");if(r.status===401){location.reload();return}if(!r.ok)throw 0;D=await r.json();
  // tampilan mengikuti mode bot saat mode berganti; setelah itu pilihanmu di tombol tetap dipakai
  const isLive=!!D.bot.mainnetEnabled;if(isLive!==(wasLive??false)){S.variant=isLive?"main":"real";seg("variant",VARS,"variant");lastJson=""}wasLive=isLive;side();
  // gambar ulang hanya kalau datanya berubah, supaya tooltip dan posisi baca tidak terganggu
  const j=JSON.stringify([D.trades.length,D.trades.at(-1),D.positions,D.wallets,D.mainnet,Math.floor(Date.now()/3e5)]);if(j!==lastJson){lastJson=j;draw()}
}catch(e){$("state").replaceChildren(el("span",{class:"dot bad"}),"Gagal memuat, dicoba lagi")}}
seg("range",RANGES,"range");seg("variant",VARS,"variant");$("wallet").onchange=e=>{S.wallet=e.target.value;draw()};
let rz;addEventListener("resize",()=>{clearTimeout(rz);rz=setTimeout(draw,120)});
load();setInterval(load,15000);
</script></body></html>`;
