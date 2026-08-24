# Tennis FeatureSource

A read-only event-state `FeatureSource` (issue #29) built against the
`FeatureSource` interface that landed in the closed issue #32
(`packages/shared/src/types/alpha.ts`). It reads live tennis match state over
REST and writes numeric extras under `features.event.tennis`, which the
existing `event_threshold` evaluator can act on with no custom evaluator.

**This source is a DATA feed only.** It reads match state and returns numbers.
It never places, routes, sizes, or executes anything — it is not a trading
venue or executor.

## Env-gating

| Env | Default | Effect |
| --- | --- | --- |
| `LIVETENNIS_API_KEY` | _(unset)_ | Unset ⇒ `enabled()` is `false` and the source no-ops. Nothing about harvest, ticks, or catalog evaluation changes. |
| `LIVETENNIS_API_BASE` | `https://api.livetennisapi.com/api/public/v1` | Override the REST base URL. |
| `LIVETENNIS_MARKET_MAP` | `{}` | JSON map of Polymarket `marketId` → Live Tennis match id. Explicit bindings are resolved first. |

With `LIVETENNIS_API_KEY` unset the source is inert — no network call is made.

## Binding a market to a match

1. **Explicit `marketId` first.** If `LIVETENNIS_MARKET_MAP` maps the
   Polymarket `marketId`, that match id is fetched directly. This is the
   preferred, unambiguous path.
2. **Name/time fallback.** Otherwise the source lists live matches and reuses
   the shared heuristics in `match.ts` — `scoreMarketNameMatch` (requires
   **both** player names to appear in the market question) and
   `isNearStartTime` (match start near the market end date). If nothing binds
   cleanly it returns `null`.

## Extras written to `features.event.tennis`

All values are numeric or boolean (booleans coerce to `0`/`1` downstream), so
`event_threshold` can trade any of them. `null` values are dropped so an
empty result reads as "no extras".

| Key | Meaning |
| --- | --- |
| `favoriteDownBreak` | `1` when the pre-match favorite trails on current-set games (a proxy for being a break down), else `0`. |
| `favoriteGamesLead` | Favorite's current-set game lead (may be negative) — the raw field to refine on. |
| `favoriteSetsLead` | Favorite's set lead (may be negative). |
| `favoriteServing` | `1` when the favorite is serving, else `0`. |
| `favoriteRankDelta` | Opponent ranking minus favorite ranking (larger ⇒ bigger favorite). |
| `favoriteEloDelta` | Favorite Elo minus opponent Elo (a rating gap, **not** a win probability). |
| `inTiebreak` | `1` when the current game is a tiebreak. |
| `breakPoint` | Three-valued break-point flag (see below). |

The **favorite** is the player with the lower ranking number; Elo (higher
wins) breaks ties or fills in when a ranking is missing.

### Three-valued break-point flag

`breakPoint` is `Yes` / `No` / `UNDEF`:

- `Yes` → `1`, `No` → `0`.
- `UNDEF` → the key is omitted (the evaluator skips a `null` extra), which
  happens when the flag is suppressed **inside a tiebreak**, when the server
  is unknown, at **40–40**, or for any unexpected value.

## Free tier (what this source uses)

- Live scores + live match state + players (ranking + Elo) + fixtures.
- 30 requests / minute, 100 requests / day. No card.
- Key: <https://livetennisapi.com/subscribe/free>
- Base `https://api.livetennisapi.com/api/public/v1`, header `X-API-Key`,
  body shape `{ "data": [ ... ] }`.

The source stays strictly REST and issues at most one request per `enrich`
(one match fetch for an explicit binding, or one live-list fetch for the
fallback). Keep binding maps small to stay within the daily budget.

## Paid (ULTRA) tier — not used here

Documented for completeness only; this source reads neither:

- A **WebSocket live feed** — lower-latency push of the same match state.
- A **model win-probability** field per match.

On the free tier this source derives only structural extras (rank/Elo gaps,
break state) and never a model probability.

## Disclosure

I maintain the Live Tennis API. This source is contributed on the merits:
env-gated (inert without an operator's own key), REST-only, mocked in CI, and
namespaced under `features.event.tennis` like any other `FeatureSource`.
