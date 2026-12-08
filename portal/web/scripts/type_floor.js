// Type floor (owner 2026-12-07 22:47): no visible text under 14px outside badges, and grey text >= 7:1 on white.
// One page-side function expression, evaluated by routes_check.py (page.evaluate) and by hand in Aside:
//   page.evaluate(`(${src})()`) -> { small: [...], faint: [...] }
() => {
  const BADGE = ".tag, .flag, .vchip, .xl, kbd, .yours, .grade, .badge, [class*='badge'], .top nav .n, .ov-chip";
  const rgb = (s) => (s.match(/[\d.]+/g) || []).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length === 3 || c[3] > 0.5) return c.slice(0, 3); } return [255, 255, 255]; };
  const name = (el) => el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : "");
  const small = new Map(), faint = new Map();
  for (const el of document.querySelectorAll("body *")) {
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ").trim();
    if (!own || el.closest(BADGE) || el.closest("[aria-hidden='true']")) continue;
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (!r.width || !r.height || cs.visibility === "hidden" || +cs.opacity === 0) continue;
    const px = parseFloat(cs.fontSize), key = `${name(el)} ${px}px`;
    if (px < 14 && !small.has(key)) small.set(key, own.slice(0, 40));
    const fg = rgb(cs.color).slice(0, 3), bg = bgOf(el);
    const grey = Math.max(...fg) - Math.min(...fg) < 40 && Math.max(...fg) < 200;
    if (grey && !el.closest("[aria-disabled='true'], :disabled") && bg.every((v) => v === 255)) { const cr = ratio(fg, bg); if (cr < 7 && !faint.has(name(el))) faint.set(name(el), `${cr.toFixed(2)} ${cs.color} "${own.slice(0, 30)}"`); }
  }
  return { small: [...small].map(([k, t]) => `${k} "${t}"`), faint: [...faint].map(([k, t]) => `${k} ${t}`) };
}
