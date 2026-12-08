// Jargon check (owner 2026-12-07 23:45 "yes cut jargon", briefs/ten-second-rule.md): no internal word in visible text on
// the first screen (top of the page, viewport height). Nav labels are exempt, and so is a page heading that is exactly
// a nav label ("Evaluators"); "trace(s)" is allowed on the Accounts page (/traces). Words may live behind details.
// One page-side function expression, evaluated by routes_check.py (page.evaluate) and by hand in Aside:
//   page.evaluate(`(${src})()`) -> { hits: [...] }
() => {
  const WORDS = /(?<![\w-])(evaluators?|grader|verdict|replay|dataset|spans?|traces?|signal fired|significance|p-value|n=|token|api|endpoint|workspace|schema|ingest|mcp|judge model|llm)(?![\w-])/gi;
  const NAV = new Set([...document.querySelectorAll("nav a")].map((a) => a.childNodes[0]?.textContent?.trim().toLowerCase()).filter(Boolean));
  const accounts = location.pathname.startsWith("/traces");
  const name = (el) => el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : "");
  const hits = new Map();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = n.textContent.trim(), el = n.parentElement;
    if (!text || !el || el.closest("nav, script, style, [aria-hidden='true']")) continue;
    const shut = el.closest("details:not([open])"); // a closed disclosure shows only its summary
    if (shut && !el.closest("summary")) continue;
    if (/^h[1-3]$/i.test(el.tagName) && NAV.has(el.textContent.trim().toLowerCase())) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || +cs.opacity === 0) continue;
    const r = document.createRange(); r.selectNodeContents(n);
    const b = r.getBoundingClientRect();
    if (!b.width || !b.height || b.bottom <= 0 || b.top >= innerHeight) continue; // the first screen only
    for (const m of text.matchAll(WORDS)) {
      const w = m[1].toLowerCase();
      if (accounts && /^traces?$/.test(w)) continue;
      const key = `${name(el)} "${w}"`;
      if (!hits.has(key)) hits.set(key, text.slice(Math.max(0, m.index - 30), m.index + 40));
    }
  }
  return { hits: [...hits].map(([k, t]) => `${k} in "${t}"`) };
}
