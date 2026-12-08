// Where the Accounts page's rows come from: GET /accounts, or the demo answer (accounts.sample.json, the backend
// generator's own readout) when the Worker has no /accounts route yet or does not answer. The one place the source is
// chosen; Traces.tsx and Trace.tsx both read it.
import { api, getAll, settings, onSample } from "./api.js";
import { filterSample, type Account } from "./accounts.ts";

export type Loaded = { from: "api" | "sample"; items: Account[]; skipped: string[] };

let sample: Promise<Account[]> | null = null;
const demo = () => (sample ??= import("./accounts.sample.json").then((m: any) => m.default.items as Account[]));

export async function loadAccounts(params: Record<string, string>): Promise<Loaded> {
  try {
    return { from: "api", items: await api.allAccounts(params), skipped: [] };
  } catch (e: any) {
    if (e?.status !== 404 && e?.status !== 0 || !onSample()) throw e; // a real API error (400, 401), or her own workspace, shows as one
    return { from: "sample", ...filterSample(await demo(), params) };
  }
}

// Every account once per workspace and token, for the trace view's header.
let all: Promise<Loaded> | null = null, key = "";
export function allAccounts(): Promise<Loaded> {
  const k = settings().ws + " " + settings().token;
  if (k !== key) { key = k; all = null; }
  return (all ??= loadAccounts({}));
}

export const allDeals = (params: Record<string, string>) => getAll("/traces", { ...params, kind: "deal", sort: "-end" });
