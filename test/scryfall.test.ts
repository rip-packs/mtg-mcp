import { afterEach, describe, expect, it, vi } from "vitest";
import { ScryfallClient, ScryfallError } from "../src/scryfall.js";
import type { TelemetryEvent } from "../src/telemetry.js";

const card = {
  object: "card",
  id: "00000000-0000-4000-8000-000000000001",
  oracle_id: "00000000-0000-4000-8000-000000000002",
  name: "Black Lotus",
  set: "lea",
  collector_number: "232",
  scryfall_uri: "https://scryfall.com/card/lea/232",
  rulings_uri: "https://api.scryfall.com/cards/00000000-0000-4000-8000-000000000001/rulings",
  colors: [],
  color_identity: [],
  prices: { usd: "100000.00", usd_foil: null, usd_etched: null }
};

const search = (data: unknown[], hasMore = false) => ({
  object: "list",
  data,
  has_more: hasMore,
  warnings: []
});

const searchParams = {
  query: "name:lotus",
  page: 1,
  unique: "cards" as const,
  order: "name" as const,
  direction: "auto" as const,
  includeExtras: false,
  includeMultilingual: false,
  includeVariations: false
};

afterEach(() => vi.useRealTimers());

describe("ScryfallClient", () => {
  it("reports cache, shared, and upstream requests without research data", async () => {
    const events: TelemetryEvent[] = [];
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async () => {
      await wait;
      return Response.json(search([card]));
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch, observe: event => events.push(event) });
    const params = { ...searchParams, query: "private-research-query" };
    const first = client.searchCards(params);
    const second = client.searchCards(params);
    release();
    await Promise.all([first, second]);
    await client.searchCards(params);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(3);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "scryfall_request", operation: "search", source: "miss", outcome: "success", upstream_started: true, queue_ms: expect.any(Number), upstream_ms: expect.any(Number) }),
      expect.objectContaining({ event: "scryfall_request", operation: "search", source: "shared", outcome: "success", upstream_started: false, queue_ms: null, upstream_ms: null }),
      expect.objectContaining({ event: "scryfall_request", operation: "search", source: "cache", outcome: "success", upstream_started: false, queue_ms: null, upstream_ms: null })
    ]));
    expect(JSON.stringify(events)).not.toContain("private-research-query");
    expect(JSON.stringify(events)).not.toContain(card.name);
    expect(JSON.stringify(events)).not.toContain(card.id);
  });

  it("reports rate limiting separately from upstream attempts", async () => {
    const events: TelemetryEvent[] = [];
    const fetcher = vi.fn(async () => new Response("{}", { status: 429 }));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch, observe: event => events.push(event) });
    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited" });
    await expect(client.getRulings(card.id)).rejects.toMatchObject({ code: "rate_limited" });
    expect(events).toMatchObject([
      { event: "scryfall_request", operation: "card", source: "miss", outcome: "rate_limited", upstream_started: true },
      { event: "scryfall_request", operation: "rulings", source: "miss", outcome: "rate_limited", upstream_started: false, queue_ms: null }
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports unexpected failures without logging the exception or hiding it", async () => {
    const events: TelemetryEvent[] = [];
    const error = new Error("private-exception-detail");
    const client = new ScryfallClient({
      cacheKey: () => { throw error; },
      observe: event => events.push(event)
    });
    await expect(client.getCardById(card.id)).rejects.toBe(error);
    expect(events).toMatchObject([
      { event: "scryfall_request", operation: "card", outcome: "unexpected", upstream_started: false }
    ]);
    expect(JSON.stringify(events)).not.toContain(error.message);
  });

  it("paces concurrent search starts by at least 500ms", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const fetcher = vi.fn(async () => {
      starts.push(Date.now());
      return Response.json(search([card]));
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const requests = Promise.all(Array.from({ length: 4 }, (_, page) =>
      client.searchCards({ ...searchParams, page: page + 1 })
    ));
    await vi.runAllTimersAsync();
    await requests;
    expect(starts).toHaveLength(4);
    expect(starts.slice(1).map((start, index) => start - starts[index]!)).toEqual([500, 500, 500]);
  });

  it("shares the 100ms budget across search, printing, and ruling requests", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const fetcher = vi.fn(async input => {
      starts.push(Date.now());
      const path = new URL(String(input)).pathname;
      return Response.json(path.endsWith("/rulings")
        ? { object: "list", data: [] }
        : path.endsWith("/search") ? search([card]) : card);
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const requests = Promise.all([
      client.searchCards(searchParams),
      client.getCardById(card.id),
      client.getRulings(card.id),
      client.getCardBySetAndNumber("lea", "232")
    ]);
    await vi.runAllTimersAsync();
    await requests;
    expect(starts).toHaveLength(4);
    expect(starts.slice(1).map((start, index) => start - starts[index]!)).toEqual([100, 100, 100]);
  });

  it("retains cached fetch times for 24 hours and then refreshes", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => Response.json(card));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const first = await client.getCardById(card.id);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 - 1);
    expect((await client.getCardById(card.id)).fetchedAt).toBe(first.fetchedAt);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await client.getCardById(card.id)).fetchedAt).not.toBe(first.fetchedAt);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("sets source headers, validates responses, and deduplicates equivalent concurrent requests", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Accept")).toBe("application/json");
      expect(new Headers(init?.headers).get("User-Agent")).toContain("mtg-mcp/");
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json(search([card]));
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const params = {
      query: "name:lotus",
      page: 1,
      unique: "cards" as const,
      order: "name" as const,
      direction: "auto" as const,
      includeExtras: false,
      includeMultilingual: false,
      includeVariations: false
    };

    const [first, second] = await Promise.all([client.searchCards(params), client.searchCards(params)]);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(first.data?.data[0]?.name).toBe("Black Lotus");
    expect(second.fetchedAt).toBe(first.fetchedAt);
  });

  it("returns not-found distinctly from an upstream failure", async () => {
    const fetcher = vi.fn(async () => Response.json(
      { object: "error", code: "not_found", details: "No cards found." },
      { status: 404 }
    ));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const result = await client.getCardById("00000000-0000-4000-8000-000000000099");

    expect(result.notFound).toBe(true);
    expect(result.data).toBeNull();
  });

  it("rejects malformed upstream payloads", async () => {
    const client = new ScryfallClient({
      fetcher: vi.fn(async () => Response.json({ object: "list", data: [{ name: "incomplete" }] })) as typeof fetch
    });

    await expect(client.searchCards({
      query: "name:lotus",
      page: 1,
      unique: "cards",
      order: "name",
      direction: "auto",
      includeExtras: false,
      includeMultilingual: false,
      includeVariations: false
    })).rejects.toMatchObject({ code: "malformed" });
  });

  it("rejects redirects without following them", async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { Location: "https://example.com/" } });
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "upstream", status: 302 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects upstream responses larger than the configured byte limit", async () => {
    const client = new ScryfallClient({
      fetcher: vi.fn(async () => new Response(new Uint8Array(4_000_001))) as typeof fetch
    });

    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "malformed" });
  });

  it("applies an explicit cooldown after a 429 response", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": "3" } }))
      .mockImplementation(async () => Response.json(card));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });

    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(29_999);
    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(client.getCardById(card.id)).resolves.toMatchObject({ data: { name: "Black Lotus" } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(["120", new Date(Date.UTC(2030, 0, 1, 0, 2)).toUTCString()])(
    "honors Retry-After values longer than a minute: %s",
    async retryAfter => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2030, 0, 1));
      const fetcher = vi.fn()
        .mockResolvedValueOnce(new Response("{}", { status: 429, headers: { "Retry-After": retryAfter } }))
        .mockImplementation(async () => Response.json(card));
      const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
      await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited" });
      await vi.advanceTimersByTimeAsync(119_999);
      await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "rate_limited" });
      await vi.advanceTimersByTimeAsync(1);
      await expect(client.getCardById(card.id)).resolves.toMatchObject({ data: { name: "Black Lotus" } });
    }
  );

  it("serves cached data while refusing new misses during cooldown", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json(card))
      .mockResolvedValueOnce(new Response("{}", { status: 429 }));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const first = await client.getCardById(card.id);
    const rejected = expect(client.getRulings(card.id)).rejects.toMatchObject({ code: "rate_limited" });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(await client.getCardById(card.id)).toEqual(first);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejects waiting requests after a 429 without sending them upstream", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => new Response("{}", { status: 429 }));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const results = Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      client.searchCards({ ...searchParams, page: index + 1 })
    ));
    await vi.runAllTimersAsync();
    expect((await results).every(result =>
      result.status === "rejected" && result.reason.code === "rate_limited"
    )).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("bounds the queue and total admission wait under sustained search misses", async () => {
    vi.useFakeTimers();
    const fetcher = vi.fn(async () => Response.json(search([card])));
    const events: TelemetryEvent[] = [];
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch, observe: event => events.push(event) });
    const results = Promise.allSettled(Array.from({ length: 22 }, (_, index) =>
      client.searchCards({ ...searchParams, page: index + 1 })
    ));
    await vi.runAllTimersAsync();
    const settled = await results;
    expect(settled.filter(result => result.status === "fulfilled")).toHaveLength(10);
    expect(settled.filter(result => result.status === "rejected" && result.reason.code === "queue_full")).toHaveLength(2);
    expect(settled.filter(result => result.status === "rejected" && result.reason.code === "timeout")).toHaveLength(10);
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(events.filter(event => event.event === "scryfall_request" && event.outcome === "queue_full")).toHaveLength(2);
    expect(events.filter(event => event.event === "scryfall_request" && event.outcome === "timeout")).toHaveLength(10);
    expect(events.filter(event => event.event === "scryfall_request" && event.upstream_started)).toHaveLength(10);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ queue_ms: 500, upstream_started: true })
    ]));
  });

  it("aborts stalled fetches after eight seconds and releases their queue slots", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(async (_input, init) => {
      signals.push(init!.signal!);
      return new Promise<Response>(() => {});
    });
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const result = expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(8_000);
    await result;
    expect(signals[0]?.aborted).toBe(true);

    fetcher.mockImplementation(async () => Response.json(card));
    await expect(client.getCardById(card.id)).resolves.toMatchObject({ data: { id: card.id } });
  });

  it("times out stalled response bodies and cancels the reader", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"object":')); },
      cancel
    })));
    const client = new ScryfallClient({ fetcher: fetcher as typeof fetch });
    const result = expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(8_000);
    await result;
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("reports fetch timeouts with a distinct error code", async () => {
    const client = new ScryfallClient({
      fetcher: vi.fn(async () => {
        throw new DOMException("Timed out", "TimeoutError");
      }) as typeof fetch
    });

    await expect(client.getCardById(card.id)).rejects.toBeInstanceOf(ScryfallError);
    await expect(client.getCardById(card.id)).rejects.toMatchObject({ code: "timeout" });
  });
});
