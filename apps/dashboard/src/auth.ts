import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** Perbandingan waktu-tetap: hash dulu supaya panjangnya sama. */
export const sameSecret = (a: string, b: string): boolean => {
  const h = (x: string) => createHash("sha256").update(x).digest();
  return timingSafeEqual(h(a), h(b));
};

/** Sesi = "kadaluarsa.acak.tanda-tangan". Tidak menyimpan apa pun di server selain kunci tanda tangan. */
export class Sessions {
  constructor(private readonly secret: string, private readonly ttlMs = 12 * 3600_000, private readonly now = () => Date.now()) {}
  private sig(body: string) { return createHmac("sha256", this.secret).update(body).digest("base64url"); }
  issue(): string {
    const body = `${this.now() + this.ttlMs}.${randomBytes(12).toString("base64url")}`;
    return `${body}.${this.sig(body)}`;
  }
  valid(token: string | undefined): boolean {
    if (!token) return false;
    const i = token.lastIndexOf(".");
    if (i < 0) return false;
    const body = token.slice(0, i), sig = token.slice(i + 1);
    if (!sameSecret(sig, this.sig(body))) return false;
    return Number(body.split(".")[0]) > this.now();
  }
}

/** Batas percobaan login per alamat: `max` gagal dalam `windowMs` = diblokir sampai jendela lewat. */
export class LoginLimiter {
  private readonly fails = new Map<string, number[]>();
  constructor(private readonly max = 5, private readonly windowMs = 15 * 60_000, private readonly now = () => Date.now()) {}
  private recent(ip: string) { const t = this.now() - this.windowMs, l = (this.fails.get(ip) ?? []).filter((x) => x > t); this.fails.set(ip, l); return l; }
  blocked(ip: string): boolean { return this.recent(ip).length >= this.max; }
  fail(ip: string) { this.recent(ip).push(this.now()); }
  ok(ip: string) { this.fails.delete(ip); }
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (h ?? "").split(";")) { const i = part.indexOf("="); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
  return out;
}
