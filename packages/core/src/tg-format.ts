/**
 * Pembentuk teks notifikasi Telegram (murni, tanpa jaringan). Dipindahkan dari scripts/paper-caller.ts (v1.1.0-beta).
 * Output konsol tetap teks biasa; HTML hanya untuk Telegram.
 */
export const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const kfmt = (x: number) => (x >= 1e6 ? `${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `${(x / 1e3).toFixed(1)}k` : x.toFixed(0));
export const usdSigned = (x: number) => `${x >= 0 ? "+" : "−"}$${Math.abs(x).toFixed(2)}`;
export const pctSigned = (x: number) => `${x >= 0 ? "+" : "−"}${Math.abs(x).toFixed(1)}%`;
export const tgHead = (icon: string, lbl: string, title: string) => `${icon} <b>[${esc(lbl)}] · ${title}</b>`;
export const holdTxt = (sec: number) => (sec < 60 ? `${Math.round(sec)} dtk` : `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`);
export const hhmmss = (s: number) => new Date(s * 1000).toISOString().slice(11, 19);
