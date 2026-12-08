// Where the Overview's and the home's $ come from: GET /channels, or the saved sample answer when the API does not answer (an older
// Worker without the route, offline). This is the one place the source is chosen; both pages read the same Model.
import { useEffect, useState } from "react";
import { api, settings, onSample } from "./api.js";
import { NOW } from "./ui.js";
import { fromApi, fromFixture, checkModel, type Model } from "./money.ts";

let cached: Promise<Model> | null = null, key = ""; // one load per workspace and token
export function loadModel(): Promise<Model> {
  const k = settings().ws + " " + settings().token;
  if (k !== key) { key = k; cached = null; }
  // The demo falls back on no route, or on a /channels shape fromApi cannot read (an older Worker). Her own workspace
  // never shows the demo's $: its error reaches the page.
  cached ??= api.channels().then((d: unknown) => fromApi(d, NOW)).catch((e: unknown) => { if (onSample()) return fromFixture(NOW); throw e; }).then((m: Model) => {
    if (import.meta.env.DEV) { const bad = checkModel(m); console.assert(!bad.length, `money check (${m.from}) failed:`, bad); }
    return m;
  });
  return cached;
}

// The raw GET /channels answer the growth heads read (lib/growth.ts), one load per workspace and token. No demo
// fallback: a head whose channels do not load shows its page title and nothing else.
let rawCached: Promise<unknown> | null = null, rawKey = "";
export function loadChannels<T = unknown>(): Promise<T> {
  const k = settings().ws + " " + settings().token;
  if (k !== rawKey) { rawKey = k; rawCached = null; }
  rawCached ??= api.channels().catch((e: unknown) => { rawCached = null; throw e; });
  return rawCached as Promise<T>;
}

export function useModel(): Model | null {
  const [m, set] = useState<Model | null>(null);
  // A failed load (her workspace, no answer) leaves m null: these blocks stay empty rather than show the demo's $.
  useEffect(() => { let on = true; loadModel().then((x) => on && set(x), () => {}); return () => { on = false; }; }, []);
  return m;
}
