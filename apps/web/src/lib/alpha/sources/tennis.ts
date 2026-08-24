import type {
  EventFeatureValue,
  FeatureSource,
  FeatureSourceInput,
} from "@polyagent/shared";
import { isNearStartTime, scoreMarketNameMatch } from "./match";

/**
 * Live Tennis event-state FeatureSource (REST, free tier).
 *
 * This source is a read-only DATA feed. It only reads live match state and
 * writes numeric extras under `features.event.tennis` so the existing
 * `event_threshold` evaluator can act on them. It never places, routes, or
 * executes anything — it is not a trading venue or executor.
 *
 * Env-gated: with `LIVETENNIS_API_KEY` unset, `enabled()` is false and the
 * source no-ops — nothing about harvest, ticks, or catalog evaluation changes.
 *
 * Free tier (no card, key at https://livetennisapi.com/subscribe/free):
 *   - live scores + live match state + players (ranking + Elo) + fixtures
 *   - 30 requests / minute, 100 requests / day
 *   - base:   https://api.livetennisapi.com/api/public/v1
 *   - header: X-API-Key
 *   - body:   { "data": [ ... ] }
 *
 * Paid (ULTRA) tier — NOT used here, documented for completeness:
 *   - a WebSocket live feed (lower-latency push of the same match state)
 *   - a model win-probability field per match
 * Neither is read on the free tier; this source stays strictly REST-only and
 * derives structural extras (rank/Elo gaps, break state) without any model
 * probability.
 *
 * Disclosure: this source targets a vendor API I maintain (the Live Tennis
 * API). It is contributed on the merits — env-gated, REST-only, mocked in CI,
 * and inert unless an operator supplies their own key.
 */

export const TENNIS_SOURCE_ID = "tennis";
export const TENNIS_API_KEY_ENV = "LIVETENNIS_API_KEY";
export const TENNIS_BASE_URL_ENV = "LIVETENNIS_API_BASE";
/** JSON map of Polymarket marketId -> Live Tennis match id (explicit binding). */
export const TENNIS_MARKET_MAP_ENV = "LIVETENNIS_MARKET_MAP";

export const TENNIS_DEFAULT_BASE_URL = "https://api.livetennisapi.com/api/public/v1";

/** Three-valued break-point flag: Yes -> 1, No -> 0, UNDEF/tiebreak -> null. */
type BreakPointFlag = 1 | 0 | null;

interface TennisPlayer {
  name?: string;
  ranking?: number | string | null;
  elo?: number | string | null;
  serving?: boolean | null;
}

interface TennisMatch {
  id?: string | number;
  status?: string;
  startTime?: string;
  /** Current game is a tiebreak. */
  tiebreak?: boolean | null;
  /** Vendor three-valued flag as a string: "Yes" | "No" | "UNDEF". */
  breakPoint?: string | null;
  /** 1 = player[0] serving, 2 = player[1] serving, null/absent = unknown. */
  server?: number | null;
  /** Sets won [player0, player1]. */
  sets?: [number, number] | number[];
  /** Games in the current set [player0, player1]. */
  games?: [number, number] | number[];
  players?: TennisPlayer[];
}

function parseMarketMap(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [marketId, matchId] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof matchId === "string" && matchId.length > 0) out[marketId] = matchId;
      else if (typeof matchId === "number" && Number.isFinite(matchId)) out[marketId] = String(matchId);
    }
    return out;
  } catch {
    return {};
  }
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Lower ranking number wins; Elo (higher) breaks ties/missing ranks. Returns 0 or 1, or null. */
function favoriteIndex(a: TennisPlayer, b: TennisPlayer): 0 | 1 | null {
  const rankA = toFiniteNumber(a.ranking);
  const rankB = toFiniteNumber(b.ranking);
  if (rankA !== null && rankB !== null && rankA !== rankB) return rankA < rankB ? 0 : 1;

  const eloA = toFiniteNumber(a.elo);
  const eloB = toFiniteNumber(b.elo);
  if (eloA !== null && eloB !== null && eloA !== eloB) return eloA > eloB ? 0 : 1;

  return null;
}

/** Normalize the vendor three-valued break-point flag; suppressed in a tiebreak. */
function normalizeBreakPoint(match: TennisMatch): BreakPointFlag {
  if (match.tiebreak === true) return null; // suppressed in tiebreaks
  if (match.server === null || match.server === undefined) return null; // server unknown -> UNDEF
  const raw = typeof match.breakPoint === "string" ? match.breakPoint.trim().toLowerCase() : "";
  if (raw === "yes") return 1;
  if (raw === "no") return 0;
  return null; // "undef", 40-40, or anything unexpected -> UNDEF
}

/**
 * Turn a live match into numeric extras keyed for `event_threshold`.
 * Booleans coerce to 0/1 downstream; `null` values are skipped by the
 * evaluator, which is how the three-valued break-point flag stays honest.
 */
export function tennisMatchToExtras(match: TennisMatch): Record<string, EventFeatureValue> {
  const players = Array.isArray(match.players) ? match.players : [];
  const [p0, p1] = players;
  const extras: Record<string, EventFeatureValue> = {};

  // Live flags that stand alone regardless of who the favorite is.
  extras.inTiebreak = match.tiebreak === true ? 1 : 0;
  const breakPoint = normalizeBreakPoint(match);
  extras.breakPoint = breakPoint; // null when UNDEF/tiebreak -> evaluator skips it

  if (!p0 || !p1) return extras;

  const fav = favoriteIndex(p0, p1);
  if (fav === null) return extras;

  const favPlayer = fav === 0 ? p0 : p1;
  const oppPlayer = fav === 0 ? p1 : p0;

  const favRank = toFiniteNumber(favPlayer.ranking);
  const oppRank = toFiniteNumber(oppPlayer.ranking);
  if (favRank !== null && oppRank !== null) extras.favoriteRankDelta = oppRank - favRank;

  const favElo = toFiniteNumber(favPlayer.elo);
  const oppElo = toFiniteNumber(oppPlayer.elo);
  if (favElo !== null && oppElo !== null) extras.favoriteEloDelta = favElo - oppElo;

  if (typeof match.server === "number") extras.favoriteServing = match.server === fav + 1 ? 1 : 0;

  const sets = Array.isArray(match.sets) ? match.sets : undefined;
  if (sets && sets.length >= 2) {
    const favSets = toFiniteNumber(sets[fav]);
    const oppSets = toFiniteNumber(sets[fav === 0 ? 1 : 0]);
    if (favSets !== null && oppSets !== null) extras.favoriteSetsLead = favSets - oppSets;
  }

  const games = Array.isArray(match.games) ? match.games : undefined;
  if (games && games.length >= 2) {
    const favGames = toFiniteNumber(games[fav]);
    const oppGames = toFiniteNumber(games[fav === 0 ? 1 : 0]);
    if (favGames !== null && oppGames !== null) {
      const lead = favGames - oppGames;
      extras.favoriteGamesLead = lead;
      // Proxy for "favorite is a break down": trailing on current-set games.
      // A precise break count is not on the free tier; favoriteGamesLead is
      // exposed raw so an author can refine this.
      extras.favoriteDownBreak = lead < 0 ? 1 : 0;
    }
  }

  return extras;
}

function isTruthy(value: EventFeatureValue): boolean {
  return value !== null && value !== undefined;
}

/** Drop null/undefined so an all-empty result reads as "no extras". */
function compact(extras: Record<string, EventFeatureValue>): Record<string, EventFeatureValue> {
  const out: Record<string, EventFeatureValue> = {};
  for (const [key, value] of Object.entries(extras)) {
    if (isTruthy(value)) out[key] = value;
  }
  return out;
}

interface TennisFeatureSourceOptions {
  apiKey?: string;
  baseUrl?: string;
  /** Explicit Polymarket marketId -> Live Tennis match id bindings. */
  bindings?: Record<string, string>;
  fetchFn?: typeof fetch;
}

export class TennisFeatureSource implements FeatureSource {
  readonly id = TENNIS_SOURCE_ID;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly bindings: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(options: TennisFeatureSourceOptions = {}) {
    this.apiKey = options.apiKey ?? process.env[TENNIS_API_KEY_ENV] ?? "";
    this.baseUrl = options.baseUrl ?? process.env[TENNIS_BASE_URL_ENV] ?? TENNIS_DEFAULT_BASE_URL;
    this.bindings = options.bindings ?? parseMarketMap(process.env[TENNIS_MARKET_MAP_ENV]);
    this.fetchFn = options.fetchFn ?? fetch;
  }

  enabled(): boolean {
    return this.apiKey.trim().length > 0;
  }

  async enrich(input: FeatureSourceInput): Promise<Record<string, EventFeatureValue> | null> {
    // Defensive: the registry already checks enabled(), but never assume it.
    if (!this.enabled()) return null;

    try {
      const match = await this.resolveMatch(input);
      if (!match) return null;
      const extras = compact(tennisMatchToExtras(match));
      return Object.keys(extras).length > 0 ? extras : null;
    } catch {
      // A DATA feed must never block harvest, ticks, or catalog evaluation.
      return null;
    }
  }

  /** Explicit marketId binding first; fall back to a name/time heuristic. */
  private async resolveMatch(input: FeatureSourceInput): Promise<TennisMatch | null> {
    const bound = this.bindings[input.market.id];
    if (bound) return this.fetchMatchById(bound);
    return this.matchByNameAndTime(input);
  }

  private async fetchMatchById(matchId: string): Promise<TennisMatch | null> {
    const url = new URL(`${this.trimmedBase()}/matches/${encodeURIComponent(matchId)}`);
    const rows = await this.getData(url);
    return rows[0] ?? null;
  }

  private async matchByNameAndTime(input: FeatureSourceInput): Promise<TennisMatch | null> {
    const url = new URL(`${this.trimmedBase()}/matches/live`);
    const rows = await this.getData(url);

    let best: TennisMatch | null = null;
    let bestScore = 0;
    for (const match of rows) {
      const names = (Array.isArray(match.players) ? match.players : [])
        .map((player) => (typeof player.name === "string" ? player.name : ""))
        .filter((name) => name.length > 0);
      // Require both players present in the question to avoid a false bind.
      if (names.length < 2) continue;
      const hits = scoreMarketNameMatch(input.market.question, names);
      if (hits < 2) continue;
      // If both carry a start time, keep it near the market end date.
      if (match.startTime && input.market.endDate) {
        if (!isNearStartTime(input.market.endDate, new Date(match.startTime))) continue;
      }
      if (hits > bestScore) {
        bestScore = hits;
        best = match;
      }
    }
    return best;
  }

  private trimmedBase(): string {
    return this.baseUrl.replace(/\/+$/, "");
  }

  private async getData(url: URL): Promise<TennisMatch[]> {
    const response = await this.fetchFn(url.toString(), {
      headers: { "X-API-Key": this.apiKey, Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`Live Tennis API error: ${response.status}`);
    const body = (await response.json()) as unknown;
    const data = (body as { data?: unknown } | null)?.data;
    if (!Array.isArray(data)) return [];
    return data.filter((row): row is TennisMatch => !!row && typeof row === "object");
  }
}
