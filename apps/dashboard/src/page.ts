/** Halaman dashboard (satu berkas HTML, tanpa library luar). Khusus layar desktop. */
const css = `
:root{--bg:#f4f3ef;--card:#fff;--ink:#1d1f1c;--mut:#6b6f68;--line:#dcdad2;--up:#17683a;--down:#b3261e;--warn:#8a5a00;--accent:#1f4d5c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 "Segoe UI",system-ui,sans-serif;min-width:1100px}
header{display:flex;align-items:center;gap:16px;padding:14px 28px;background:var(--card);border-bottom:1px solid var(--line)}
h1{font-size:17px;margin:0;font-weight:650;letter-spacing:.2px}h2{font-size:13px;margin:0 0 10px;color:var(--mut);font-weight:600;text-transform:none}
main{max-width:1320px;margin:0 auto;padding:22px 28px 60px;display:grid;gap:18px}
.chips{display:flex;gap:8px;margin-left:auto;align-items:center}
.chip{padding:3px 10px;border-radius:999px;border:1px solid var(--line);font-size:12.5px;background:#fafaf7}
.chip.ok{color:var(--up);border-color:#b9d8c4}.chip.bad{color:var(--down);border-color:#e6b9b5}.chip.warn{color:var(--warn);border-color:#e3cf9d}
.tiles{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px 18px}
.tile .v{font-size:26px;font-weight:650;font-variant-numeric:tabular-nums}.tile .s{color:var(--mut);font-size:12.5px;margin-top:2px}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{padding:8px 10px;text-align:right;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--mut);font-weight:600}th:first-child,td:first-child{text-align:left}tr:last-child td{border-bottom:0}
.up{color:var(--up)}.down{color:var(--down)}.mut{color:var(--mut)}
.tag{display:inline-block;padding:1px 8px;border-radius:4px;font-size:12px;border:1px solid var(--line)}
.tag.buang{color:var(--down);border-color:#e6b9b5;background:#fdf3f2}.tag.pertahankan{color:var(--up);border-color:#b9d8c4;background:#f1f9f4}.tag.pantau{color:var(--warn);border-color:#e3cf9d;background:#fcf8ec}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:18px}.note{color:var(--mut);font-size:12.5px;margin-top:10px}
button.link{background:none;border:0;color:var(--accent);cursor:pointer;font:inherit;padding:0}
form.login{max-width:340px;margin:12vh auto;display:grid;gap:12px}input{padding:9px 10px;border:1px solid var(--line);border-radius:6px;font:inherit}
button.pri{padding:9px 12px;border:0;border-radius:6px;background:var(--accent);color:#fff;font:inherit;cursor:pointer}.err{color:var(--down)}
`;
const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const loginPage = (msg = "") => `<!doctype html><html lang="id"><meta charset="utf-8"><title>Masuk · Pemantau Bot</title><style>${css}</style>
<body><form class="login card" method="post" action="/login"><h1>Pemantau Bot</h1><p class="mut" style="margin:0">Masukkan password dashboard.</p>
<input type="password" name="password" autocomplete="current-password" autofocus required>
${msg ? `<div class="err">${esc(msg)}</div>` : ""}<button class="pri">Masuk</button></form></body></html>`;

export const appPage = () => `<!doctype html><html lang="id"><meta charset="utf-8"><title>Pemantau Bot</title><style>${css}</style>
<body><header><h1>Pemantau Bot</h1><div class="chips" id="chips"></div><form method="post" action="/logout" style="margin:0"><button class="link">Keluar</button></form></header>
<main>
<section class="tiles" id="tiles"></section>
<section class="card"><h2>Hasil per wallet <span class="mut">· angka utama: model realistis (sudah termasuk delay, biaya, slippage)</span></h2><div id="wallets"></div>
<div class="note" id="walletNote"></div></section>
<div class="cols">
<section class="card"><h2>Hasil per aturan jual</h2><div id="rules"></div></section>
<section class="card"><h2>Saringan: lolos vs ditolak</h2><div id="filter"></div></section>
</div>
<section class="card"><h2>Posisi uang asli yang sedang terbuka</h2><div id="open"></div></section>
</main>
<script>
const $=id=>document.getElementById(id);
const usd=x=>(x>=0?"+":"−")+"$"+Math.abs(x).toFixed(2);
const cls=x=>x>0?"up":x<0?"down":"mut";
function el(tag,attrs,...kids){const e=document.createElement(tag);for(const[k,v]of Object.entries(attrs||{}))e.setAttribute(k,v);for(const c of kids)e.append(c instanceof Node?c:document.createTextNode(String(c)));return e}
function table(head,rows){const t=el("table");const th=el("tr");head.forEach(h=>th.append(el("th",{},h)));t.append(th);rows.forEach(r=>t.append(r));return t}
function row(cells){const tr=el("tr");cells.forEach(c=>tr.append(c instanceof Node?c:el("td",{},c)));return tr}
const money=(v)=>el("td",{class:cls(v)},usd(v));
const judge=(j)=>el("td",{},el("span",{class:"tag "+(j==="belum cukup data"?"":j)},j));
function render(d){
  const b=d.bot,chips=$("chips");chips.replaceChildren();
  chips.append(el("span",{class:"chip "+(b.alive?"ok":"bad")},b.alive?"Bot hidup":"Bot tidak terdeteksi"));
  if(b.mode)chips.append(el("span",{class:"chip "+(b.mode==="live"?"warn":"")},b.mode==="live"?"Mode: UANG ASLI diizinkan":"Mode: simulasi"));
  if(b.mode==="live")chips.append(el("span",{class:"chip "+(b.mainnetEnabled?"warn":"")},b.mainnetEnabled?"Uang asli MENYALA":"Uang asli mati"));
  if(b.stopped)chips.append(el("span",{class:"chip bad"},"Dihentikan (darurat)"));
  if(b.quotaPct!=null)chips.append(el("span",{class:"chip "+(b.quotaExhausted||b.quotaPct>=95?"bad":b.quotaPct>=80?"warn":"")},"Kuota Helius "+b.quotaPct.toFixed(1)+"%"));
  const w=d.wallets,real=w.reduce((a,x)=>a+x.real.pnl,0),n=w.reduce((a,x)=>a+x.real.n,0),wins=w.reduce((a,x)=>a+x.real.wins,0);
  const tiles=$("tiles");tiles.replaceChildren();
  const tile=(t,v,s,c)=>el("div",{class:"card tile"},el("div",{class:"mut"},t),el("div",{class:"v "+(c||"")},v),el("div",{class:"s"},s));
  tiles.append(tile("Untung-rugi simulasi (realistis)",usd(real),n+" trade tertutup",cls(real)));
  tiles.append(tile("Menang",n?Math.round(wins/n*100)+"%":"–",wins+" dari "+n+" trade"));
  const m=d.mainnet;
  tiles.append(tile("Uang asli hari ini",m?usd(m.pnlUsd):"–",m?m.trades+" trade · "+m.day:"belum ada data",m?cls(m.pnlUsd):""));
  tiles.append(tile("Target wallet",String((b.targets||[]).length||w.length),(b.targets||[]).join(", ")||"dari file hasil"));
  const wt=$("wallets");wt.replaceChildren(w.length?table(["Wallet","Trade","Menang","Untung realistis","Tanpa 3 terbaik","Ideal","Cicil","Saran"],w.map(x=>row([x.label,String(x.real.n),x.real.n?Math.round(x.real.wins/x.real.n*100)+"%":"–",money(x.real.pnl),money(x.real.noTop3),money(x.ideal.pnl),money(x.cicil.pnl),judge(x.real.judgement)]))):el("p",{class:"mut"},"Belum ada trade tertutup."));
  $("walletNote").textContent="Saran hanya berlaku setelah "+d.minTrades+" trade tertutup. 'buang' = total rugi; 'pantau' = untung hanya karena beberapa trade beruntung. Dashboard tidak mematikan apa pun sendiri: keputusan tetap di kamu.";
  $("rules").replaceChildren(table(["Aturan","Trade","Untung-rugi","Saran"],d.rules.map(r=>row([r.rule,String(r.result.n),money(r.result.pnl),judge(r.result.judgement)]))),el("div",{class:"note"},d.rules.map(r=>r.rule+": "+r.description).join(" · ")));
  const f=d.filter,fe=$("filter");fe.replaceChildren();
  if(!f)fe.append(el("p",{class:"mut"},"Belum ada data saringan."));else{
    const g=(k,t)=>row([k,String(t.n),t.n?Math.round(t.wins/t.n*100)+"%":"–",money(t.pnl),money(t.noTop3)]);
    fe.append(table(["Kelompok (realistis)","Trade","Menang","Untung-rugi","Tanpa 3 terbaik"],[g("Lolos saringan",f.passed.real),g("Ditolak saringan",f.rejected.real)]),el("div",{class:"note"},"Lolos "+f.counts.lolos+" · ditolak "+f.counts.ditolak+" · tidak teruji "+f.counts["tidak teruji"]));}
  const o=$("open");o.replaceChildren();
  o.append(m&&m.open.length?table(["Wallet","Token","Status","Modal"],m.open.map(p=>row([p.label,p.name||"(tanpa nama)",p.state,"$"+p.usd.toFixed(2)]))):el("p",{class:"mut"},"Tidak ada posisi uang asli terbuka."));
}
async function load(){try{const r=await fetch("/api/overview");if(r.status===401){location.reload();return}render(await r.json())}catch(e){$("chips").replaceChildren(el("span",{class:"chip bad"},"Gagal memuat"))}}
load();setInterval(load,15000);
</script></body></html>`;
