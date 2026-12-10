// Tournament field + world ranking. Called by the database (pg_cron → sync_field) every two hours while a
// tournament is coming up and its picks are still open. For each such tournament it finds the ESPN event
// (season calendar, start date within ±3 days, best name overlap), reads that event's field, looks every golfer
// up in the Official World Golf Ranking and stores the list in `fields.golfers` — the pick page reads it.
// Auth: x-announce-key header must equal the ANNOUNCE_KEY secret (same key as the announcer).
import { createClient } from "npm:@supabase/supabase-js@2";

const UA = { "User-Agent": "curl/8.4.0", "Accept": "application/json" };       // ESPN's edge rejects some default agents; curl's gets through
const CAL = (year: number) => `https://site.api.espn.com/apis/site/v2/sports/golf/pga/scoreboard?dates=${year}`;
const BOARD = (id: string) => `https://site.web.api.espn.com/apis/site/v2/sports/golf/leaderboard?league=pga&event=${id}`;
const OWGR = (page: number) => `https://apiweb.owgr.com/api/owgr/rankings/getRankings?pageSize=4000&pageNumber=${page}&regionId=0&countryId=0&sortString=Rank+ASC`;
const UNRANKED = 5000;          // OWGR parks everyone with no points on a shared rank past this — shown as unranked

// ---- name matching (ESPN display name → OWGR full name) ----
const SUFFIX = new Set(["jr", "sr", "ii", "iii", "iv"]);
const LETTERS: Record<string, string> = { "ø": "o", "æ": "ae", "ß": "ss", "ð": "d", "þ": "th", "ł": "l", "đ": "d" };
const ALIAS: Record<string, string> = { "kevin yu": "chun an yu", "s h kim": "seonghyeon kim" };      // ESPN name → OWGR name, for the ones no rule can guess
const toks = (s: string) => s.toLowerCase().replace(/[øæßðþłđ]/g, (c) => LETTERS[c]).normalize("NFD").replace(/[̀-ͯ]/g, "")
  .replace(/[.\-']/g, " ").replace(/[^a-z ]/g, "").split(/\s+/).filter((t) => t && !SUFFIX.has(t));
type Cand = { given: string[]; rank: number };
type Index = { full: Map<string, number>; compact: Map<string, number>; byLast: Map<string, Cand[]> };

function rankIndex(list: { name: string; rank: number }[]): Index {
  const full = new Map<string, number>(), compact = new Map<string, number>(), byLast = new Map<string, Cand[]>();
  for (const r of list) {
    const t = toks(r.name); if (!t.length) continue;
    const k = t.join(" "), c = t.join("");
    if (!full.has(k)) full.set(k, r.rank);
    if (!compact.has(c)) compact.set(c, r.rank);
    const last = t[t.length - 1];
    if (!byLast.has(last)) byLast.set(last, []);
    byLast.get(last)!.push({ given: t.slice(0, -1), rank: r.rank });
  }
  return { full, compact, byLast };
}

function findRank(ix: Index, name: string): number | null {
  let t = toks(name); if (!t.length) return null;
  const alias = ALIAS[t.join(" ")]; if (alias) t = alias.split(" ");
  const hit = ix.full.get(t.join(" ")) ?? ix.compact.get(t.join(""));
  if (hit != null) return hit;
  const given = t.slice(0, -1), cands = ix.byLast.get(t[t.length - 1]) ?? [];
  if (!given.length || !cands.length) return null;
  const one = (a: Cand[]) => (a.length === 1 ? a[0].rank : null);          // only ever accept an unambiguous match
  if (given.every((g) => g.length === 1)) {                                  // "S.Y. Noh", "K.H. Lee": initials
    const ini = given.join("");
    const byWord = cands.filter((c) => c.given.map((g) => g[0]).join("") === ini);                    // Kyoung-Hoon
    if (byWord.length) return one(byWord);
    return one(cands.filter((c) => {                                                                  // Seungyul
      const w = c.given.join(""); if (!w || w[0] !== ini[0]) return false;
      let p = 0; for (const ch of ini.slice(1)) { p = w.indexOf(ch, p + 1); if (p < 0) return false; }
      return true;
    }));
  }
  const g0 = given[0];
  const strict = cands.filter((c) => c.given.includes(g0) || (c.given[0] && (c.given[0].startsWith(g0) || g0.startsWith(c.given[0]))));   // Cam / Cameron, Carl / Yechun Carl
  if (strict.length) return one(strict);
  return one(cands.filter((c) => c.given[0] && g0.length >= 3 && c.given[0].slice(0, 3) === g0.slice(0, 3)));                               // Rico / Richard
}

async function worldRanks(): Promise<Index> {
  const list: { name: string; rank: number }[] = [];
  for (let page = 1, pages = 1; page <= pages && page <= 4; page++) {
    const r = await fetch(OWGR(page), { headers: UA });
    if (!r.ok) throw new Error("owgr " + r.status);
    const d = await r.json();
    pages = Number(d.totalNumberOfPages) || 1;
    // deno-lint-ignore no-explicit-any
    for (const x of d.rankingsList ?? []) if (x.rank <= UNRANKED && x.player?.fullName) list.push({ name: x.player.fullName, rank: x.rank });
    if (!(d.rankingsList ?? []).length || d.rankingsList[d.rankingsList.length - 1].rank > UNRANKED) break;   // the rest is the unranked tail
  }
  if (list.length < 200) throw new Error("owgr returned only " + list.length + " players");
  return rankIndex(list);
}

const words = (s: string) => new Set(toks(s).filter((w) => w.length > 1 && !["the", "of", "by", "presented", "pres", "test"].includes(w)));
const overlap = (a: string, b: string) => { const x = words(a), y = words(b); let n = 0; x.forEach((w) => { if (y.has(w)) n++; }); return n; };

Deno.serve(async (req) => {
  if (req.headers.get("x-announce-key") !== Deno.env.get("ANNOUNCE_KEY")) return new Response("unauthorized", { status: 401 });
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const now = new Date(), soon = new Date(now.getTime() + 8 * 864e5).toISOString().slice(0, 10);

  const { data: ts, error } = await sb.from("tournaments").select("id,name,start_date").gt("lock_at", now.toISOString()).lte("start_date", soon).order("start_date");
  if (error) return new Response("tournaments: " + error.message, { status: 500 });
  if (!ts?.length) return Response.json([]);

  const calendars = new Map<number, { id: string; label: string; start: number }[]>();
  let ranks: Index | null = null;
  const out: unknown[] = [];
  for (const t of ts) {
    try {
      const start = new Date(t.start_date + "T12:00:00Z").getTime(), year = Number(t.start_date.slice(0, 4));
      if (!calendars.has(year)) {
        const r = await fetch(CAL(year), { headers: UA });
        if (!r.ok) throw new Error("espn calendar " + r.status);
        const d = await r.json();
        // deno-lint-ignore no-explicit-any
        calendars.set(year, (d.leagues?.[0]?.calendar ?? []).map((c: any) => ({ id: String(c.id), label: String(c.label ?? ""), start: new Date(c.startDate).getTime() })));
      }
      // same week (±3 days); when the Tour plays two events that week, the one whose name looks like ours wins
      const ev = calendars.get(year)!.filter((c) => Math.abs(c.start - start) <= 3 * 864e5)
        .sort((a, b) => overlap(b.label, t.name) - overlap(a.label, t.name) || Math.abs(a.start - start) - Math.abs(b.start - start))[0];
      if (!ev) { out.push({ tournament: t.name, matched: null }); continue; }

      const r = await fetch(BOARD(ev.id), { headers: UA });
      if (!r.ok) throw new Error("espn field " + r.status);
      const d = await r.json();
      // deno-lint-ignore no-explicit-any
      const names: string[] = [...new Set<string>((d.events?.[0]?.competitions?.[0]?.competitors ?? []).map((c: any) => String(c.athlete?.displayName ?? "").trim()).filter(Boolean))];
      if (!names.length) { out.push({ tournament: t.name, matched: ev.label, players: 0 }); continue; }      // field not posted yet — keep whatever we had

      // The ranking only changes on Mondays: reuse the stored ranks for a day unless a new name has appeared.
      const { data: prev } = await sb.from("fields").select("ranks_at,golfers").eq("tournament_id", t.id).maybeSingle();
      // deno-lint-ignore no-explicit-any
      const known = new Map<string, number | null>((prev?.golfers ?? []).map((g: any) => [g.name, g.rank ?? null]));
      const fresh = prev?.ranks_at && now.getTime() - new Date(prev.ranks_at).getTime() < 20 * 36e5 && names.every((n) => known.has(n));
      let ranksAt = prev?.ranks_at ?? null;
      let golfers: { name: string; rank: number | null }[];
      if (fresh) golfers = names.map((n) => ({ name: n, rank: known.get(n) ?? null }));
      else {
        ranks ??= await worldRanks();
        golfers = names.map((n) => ({ name: n, rank: findRank(ranks!, n) }));
        ranksAt = now.toISOString();
      }
      golfers.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.name.localeCompare(b.name));

      const { error: e2 } = await sb.from("fields").upsert({ tournament_id: t.id, event_id: ev.id, event_name: ev.label, fetched_at: now.toISOString(), ranks_at: ranksAt, golfers });
      if (e2) throw new Error("fields: " + e2.message);
      out.push({ tournament: t.name, matched: ev.label, players: golfers.length, ranked: golfers.filter((g) => g.rank != null).length, reused_ranks: !!fresh });
    } catch (e) {
      out.push({ tournament: t.name, error: String((e as Error).message ?? e) });
    }
  }
  return Response.json(out);
});
