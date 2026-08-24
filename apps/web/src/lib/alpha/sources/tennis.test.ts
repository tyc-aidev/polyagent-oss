import { describe, expect, it, vi } from "vitest";
import type { FeatureSourceInput, MarketFeatures } from "@polyagent/shared";
import { TennisFeatureSource, tennisMatchToExtras } from "./tennis";

function features(overrides: Partial<MarketFeatures> = {}): MarketFeatures {
  return {
    marketId: "m1",
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    yesPrice: 0.4,
    noPrice: 0.6,
    volume24h: 1_000,
    complementaryGap: 0,
    lookbackReturn: null,
    momentum: null,
    volatility: null,
    volumeZScore: null,
    distanceFromFair: -0.1,
    meanReversionResidual: null,
    sampleSize: 1,
    ...overrides,
  };
}

function input(overrides: Partial<FeatureSourceInput["market"]> = {}): FeatureSourceInput {
  return {
    market: {
      id: "m1",
      slug: "m1",
      question: "Will Djokovic beat Alcaraz?",
      ...overrides,
    },
    features: features(),
  } satisfies FeatureSourceInput;
}

/** Fake fetch that returns a `{ data: [...] }` body and records the call. */
function fakeFetch(rows: unknown[], calls: { url: string; init?: RequestInit }[] = []) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ data: rows }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
}

const twoPlayers = {
  id: "match-1",
  status: "live",
  server: 2,
  tiebreak: false,
  breakPoint: "Yes",
  sets: [1, 0],
  games: [2, 4],
  players: [
    { name: "Djokovic", ranking: 1, elo: 2200 },
    { name: "Alcaraz", ranking: 3, elo: 2150 },
  ],
};

describe("TennisFeatureSource.enabled", () => {
  it("is disabled when no api key is present", () => {
    const source = new TennisFeatureSource({ apiKey: "", fetchFn: fakeFetch([]) });
    expect(source.enabled()).toBe(false);
  });

  it("is enabled when an api key is supplied", () => {
    const source = new TennisFeatureSource({ apiKey: "k", fetchFn: fakeFetch([]) });
    expect(source.enabled()).toBe(true);
  });

  it("does not call the network when disabled", async () => {
    const fetchFn = fakeFetch([twoPlayers]);
    const source = new TennisFeatureSource({ apiKey: "", fetchFn, bindings: { m1: "match-1" } });
    expect(await source.enrich(input())).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("TennisFeatureSource.enrich via explicit binding", () => {
  it("resolves by marketId first and sends the X-API-Key header to the base URL", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const source = new TennisFeatureSource({
      apiKey: "secret",
      baseUrl: "https://api.livetennisapi.com/api/public/v1",
      bindings: { m1: "match-1" },
      fetchFn: fakeFetch([twoPlayers], calls),
    });

    const extras = await source.enrich(input());
    expect(extras).not.toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.livetennisapi.com/api/public/v1/matches/match-1");
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBe("secret");
  });

  it("fills numeric favorite extras the event_threshold evaluator can trade on", async () => {
    const source = new TennisFeatureSource({
      apiKey: "k",
      bindings: { m1: "match-1" },
      fetchFn: fakeFetch([twoPlayers]),
    });
    const extras = await source.enrich(input());
    // Djokovic (rank 1) is the favorite, trailing 2-4 in games -> a break down.
    expect(extras).toMatchObject({
      favoriteRankDelta: 2,
      favoriteEloDelta: 50,
      favoriteSetsLead: 1,
      favoriteGamesLead: -2,
      favoriteDownBreak: 1,
      favoriteServing: 0,
      inTiebreak: 0,
      breakPoint: 1,
    });
    for (const value of Object.values(extras!)) {
      expect(typeof value === "number" || typeof value === "boolean").toBe(true);
    }
  });
});

describe("TennisFeatureSource name/time fallback", () => {
  it("binds a live match by both player names when no explicit id is set", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const source = new TennisFeatureSource({
      apiKey: "k",
      fetchFn: fakeFetch([twoPlayers], calls),
    });
    const extras = await source.enrich(input());
    expect(calls[0]!.url).toContain("/matches/live");
    expect(extras).toMatchObject({ favoriteRankDelta: 2 });
  });

  it("returns null when only one player name matches the question", async () => {
    const source = new TennisFeatureSource({
      apiKey: "k",
      fetchFn: fakeFetch([twoPlayers]),
    });
    const extras = await source.enrich(input({ question: "Will Djokovic win the title?" }));
    expect(extras).toBeNull();
  });
});

describe("three-valued break-point flag", () => {
  it("suppresses the flag inside a tiebreak", () => {
    const extras = tennisMatchToExtras({ ...twoPlayers, tiebreak: true });
    expect(extras.breakPoint).toBeNull();
    expect(extras.inTiebreak).toBe(1);
  });

  it("is UNDEF (null) when the server is unknown", () => {
    const { server, ...noServer } = twoPlayers;
    void server;
    const extras = tennisMatchToExtras(noServer);
    expect(extras.breakPoint).toBeNull();
  });

  it("maps No -> 0 and Yes -> 1", () => {
    expect(tennisMatchToExtras({ ...twoPlayers, breakPoint: "No" }).breakPoint).toBe(0);
    expect(tennisMatchToExtras({ ...twoPlayers, breakPoint: "Yes" }).breakPoint).toBe(1);
  });

  it("treats an unexpected string as UNDEF (null)", () => {
    expect(tennisMatchToExtras({ ...twoPlayers, breakPoint: "40-40" }).breakPoint).toBeNull();
  });
});

describe("favorite selection", () => {
  it("uses ranking first (lower is better)", () => {
    const extras = tennisMatchToExtras(twoPlayers);
    expect(extras.favoriteRankDelta).toBe(2);
    expect(extras.favoriteEloDelta).toBe(50);
  });

  it("falls back to Elo when rankings are absent", () => {
    const extras = tennisMatchToExtras({
      ...twoPlayers,
      players: [
        { name: "A", elo: 1900 },
        { name: "B", elo: 2000 },
      ],
    });
    // B has the higher Elo -> favorite; games [2,4] means favorite leads by 2.
    expect(extras.favoriteEloDelta).toBe(100);
    expect(extras.favoriteGamesLead).toBe(2);
    expect(extras.favoriteDownBreak).toBe(0);
  });
});

describe("TennisFeatureSource never throws into ticks", () => {
  it("returns null when the upstream fetch rejects", async () => {
    const source = new TennisFeatureSource({
      apiKey: "k",
      bindings: { m1: "match-1" },
      fetchFn: vi.fn(async () => {
        throw new Error("upstream down");
      }) as unknown as typeof fetch,
    });
    expect(await source.enrich(input())).toBeNull();
  });

  it("returns null on a non-2xx response", async () => {
    const source = new TennisFeatureSource({
      apiKey: "k",
      bindings: { m1: "match-1" },
      fetchFn: vi.fn(async () => new Response("nope", { status: 429 })) as unknown as typeof fetch,
    });
    expect(await source.enrich(input())).toBeNull();
  });

  it("returns null when the payload has no data array", async () => {
    const source = new TennisFeatureSource({
      apiKey: "k",
      bindings: { m1: "match-1" },
      fetchFn: vi.fn(
        async () => new Response(JSON.stringify({ nope: true }), { status: 200 }),
      ) as unknown as typeof fetch,
    });
    expect(await source.enrich(input())).toBeNull();
  });
});
