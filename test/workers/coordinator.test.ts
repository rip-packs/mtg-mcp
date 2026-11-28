import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { setupNetwork } from "@msw/cloudflare";
import { http, HttpResponse } from "msw";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CoordinatedScryfallClient } from "../../src/scryfall-coordinator.js";
import { MAX_CACHE_ENTRIES, ScryfallClient } from "../../src/scryfall.js";

const card = {
  object: "card",
  id: "00000000-0000-4000-8000-000000000001",
  name: "Black Lotus",
  set: "lea",
  collector_number: "232",
  scryfall_uri: "https://scryfall.com/card/lea/232"
};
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
const network = setupNetwork();

beforeAll(() => network.enable());
beforeEach(() => {
  network.use(http.all("*", () => { throw new Error("Unexpected outbound request"); }));
});
afterEach(() => {
  network.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => network.disable());

function clients() {
  const stub = env.SCRYFALL_COORDINATOR.get(env.SCRYFALL_COORDINATOR.newUniqueId());
  return { stub, first: new CoordinatedScryfallClient(() => stub), second: new CoordinatedScryfallClient(() => stub) };
}

describe("shared Scryfall coordinator", () => {
  it("calls the default Workers fetch with its required global receiver", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(function (this: unknown) {
      if (this !== globalThis) throw new TypeError("Illegal invocation");
      return Promise.resolve(HttpResponse.json(card));
    });
    const client = new ScryfallClient();
    const result = await client.getCardBySetAndNumber("lea", "232");
    expect(result.data).toMatchObject({ id: card.id });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("deduplicates across clients and recovers cached data after eviction", async () => {
    let requests = 0;
    network.use(http.get("https://api.scryfall.com/cards/:id", async () => {
      requests++;
      await new Promise(resolve => setTimeout(resolve, 25));
      return HttpResponse.json({ ...card, legalities: { vintage: "restricted" } });
    }));
    const { stub, first, second } = clients();
    const [a, b] = await Promise.all([first.getCardById(card.id), second.getCardById(card.id)]);
    expect(a).toEqual(b);
    expect(requests).toBe(1);
    const stored = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ key: string; response: string; expires_at: number }>("SELECT key, response, expires_at FROM cache").one()
    );
    expect(stored.key).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.response).not.toContain("legalities");
    expect(stored.expires_at - Date.parse(a.fetchedAt)).toBeGreaterThanOrEqual(86_400_000);
    await evictDurableObject(stub);
    expect(await second.getCardById(card.id)).toEqual(a);
    expect(requests).toBe(1);
  });

  it("persists cooldown across eviction while serving cached hits", async () => {
    let requests = 0;
    network.use(http.get("https://api.scryfall.com/cards/:id", ({ params: path }) => {
      requests++;
      return path.id === card.id ? HttpResponse.json(card) :
        HttpResponse.json({}, { status: 429, headers: { "Retry-After": "120" } });
    }));
    const { stub, first, second } = clients();
    const cached = await first.getCardById(card.id);
    await expect(second.getCardById("00000000-0000-4000-8000-000000000099"))
      .rejects.toMatchObject({ code: "rate_limited", status: 429 });
    const budget = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ cooldown_until: number }>("SELECT cooldown_until FROM budget").one()
    );
    expect(budget.cooldown_until - Date.now()).toBeGreaterThan(119_000);
    await evictDurableObject(stub);
    expect(await second.getCardById(card.id)).toEqual(cached);
    await expect(first.getRulings(card.id)).rejects.toMatchObject({ code: "rate_limited" });
    expect(requests).toBe(2);
  });

  it("paces searches across clients and restores request deadlines after eviction", async () => {
    const starts: number[] = [];
    network.use(http.get("https://api.scryfall.com/cards/search", () => {
      starts.push(Date.now());
      return HttpResponse.json({ object: "list", data: [card], has_more: false });
    }));
    const { stub, first, second } = clients();
    await first.searchCards(params);
    await evictDurableObject(stub);
    await second.searchCards({ ...params, page: 2 });
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(500);
  });

  it("refreshes expired cache entries after eviction", async () => {
    let requests = 0;
    network.use(http.get("https://api.scryfall.com/cards/:id", () => {
      requests++;
      return HttpResponse.json(card);
    }));
    const { stub, first } = clients();
    await first.getCardById(card.id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE cache SET expires_at = 0");
    });
    await evictDurableObject(stub);
    await first.getCardById(card.id);
    expect(requests).toBe(2);
  });

  it("rejects a budget wait over five seconds without making an upstream request", async () => {
    const { stub, first } = clients();
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE budget SET next_request_at = ? WHERE id = 1", Date.now() + 6_000);
    });
    await expect(first.getCardById(card.id)).rejects.toMatchObject({ code: "timeout", status: 503 });
  });

  it("keeps different coordinator identities independent", async () => {
    let requests = 0;
    network.use(http.get("https://api.scryfall.com/cards/:id", () => {
      requests++;
      return HttpResponse.json(card);
    }));
    const one = clients();
    const two = clients();
    await Promise.all([one.first.getCardById(card.id), two.first.getCardById(card.id)]);
    expect(requests).toBe(2);
  });

  it("bounds persistent cache entries and removes the oldest under pressure", async () => {
    network.use(http.get("https://api.scryfall.com/cards/:id", () => HttpResponse.json(card)));
    const { stub, first } = clients();
    await runInDurableObject(stub, (_instance, state) => {
      for (let index = 0; index < MAX_CACHE_ENTRIES; index++) {
        state.storage.sql.exec(
          "INSERT INTO cache (key, response, expires_at) VALUES (?, ?, ?)",
          `seed-${index}`, "{}", Date.now() + 86_400_000
        );
      }
    });
    await first.getCardById(card.id);
    const rows = await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ key: string }>("SELECT key FROM cache ORDER BY sequence").toArray()
    );
    expect(rows).toHaveLength(MAX_CACHE_ENTRIES);
    expect(rows.some(row => row.key === "seed-0")).toBe(false);
    expect(rows.at(-1)?.key).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects redirects in the Workers runtime", async () => {
    let redirected = false;
    network.use(
      http.get("https://api.scryfall.com/cards/:id", () =>
        new HttpResponse(null, { status: 302, headers: { Location: "https://example.com/redirected" } })
      ),
      http.get("https://example.com/redirected", () => {
        redirected = true;
        return HttpResponse.json(card);
      })
    );
    const { first } = clients();
    await expect(first.getCardById(card.id)).rejects.toMatchObject({ code: "upstream", status: 302 });
    expect(redirected).toBe(false);
  });

  it("routes separate MCP requests through the same shared object", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    let requests = 0;
    network.use(http.get("https://api.scryfall.com/cards/:id", async () => {
      requests++;
      await new Promise(resolve => setTimeout(resolve, 25));
      return HttpResponse.json(card);
    }));
    async function call() {
      const client = new Client({ name: "coordinator-test", version: "1" }, {
        capabilities: {}, versionNegotiation: { mode: "auto" }
      });
      const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("Host", "localhost");
          return exports.default.fetch(new Request(input, { ...init, headers }));
        }
      });
      await client.connect(transport);
      try {
        return await client.callTool({ name: "get_card", arguments: { id: card.id } });
      } finally {
        await client.close();
      }
    }
    const [a, b] = await Promise.all([call(), call()]);
    expect(a.structuredContent).toMatchObject({ status: "found", card: { printingId: card.id } });
    expect(b.structuredContent).toMatchObject({ status: "found", card: { printingId: card.id } });
    expect(requests).toBe(1);
    const events = logs.mock.calls.map(call => call[0]);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "http_request", outcome: "completed", status: 200, duration_ms: expect.any(Number) }),
      expect.objectContaining({ event: "mcp_tool", operation: "get_card", outcome: "found", duration_ms: expect.any(Number) }),
      expect.objectContaining({ event: "scryfall_request", operation: "card", source: "miss", outcome: "success", upstream_started: true }),
      expect.objectContaining({ event: "scryfall_request", operation: "card", source: "shared", outcome: "success", upstream_started: false })
    ]));
    const telemetry = JSON.stringify(events);
    expect(telemetry).not.toContain(card.id);
    expect(telemetry).not.toContain(card.name);
    expect(telemetry).not.toContain("scryfall.com");
  });

  it("does not include a search query or request URL in emitted application events", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    network.use(http.get("https://api.scryfall.com/cards/search", () =>
      HttpResponse.json({ object: "list", data: [card], has_more: false })
    ));
    const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp?token=private-token"), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("Host", "localhost");
        return exports.default.fetch(new Request(input, { ...init, headers }));
      }
    });
    const client = new Client({ name: "privacy-test", version: "1" }, {
      capabilities: {}, versionNegotiation: { mode: "auto" }
    });
    await client.connect(transport);
    try {
      await client.callTool({ name: "search_cards", arguments: { query: "private-research-query" } });
    } finally {
      await client.close();
    }
    const events = logs.mock.calls.map(call => call[0]);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "mcp_tool", operation: "search_cards", outcome: "success" }),
      expect.objectContaining({ event: "scryfall_request", operation: "search", upstream_started: true })
    ]));
    const telemetry = JSON.stringify(events);
    expect(telemetry).not.toContain("private-research-query");
    expect(telemetry).not.toContain("private-token");
    expect(telemetry).not.toContain(card.id);
    expect(telemetry).not.toContain(card.name);
  });

  it("records non-MCP HTTP failures without logging the requested path", async () => {
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    const response = await exports.default.fetch("http://localhost/private-path?token=private-token");
    expect(response.status).toBe(404);
    const events = logs.mock.calls.map(call => call[0]);
    expect(events).toEqual([
      expect.objectContaining({ event: "http_request", outcome: "completed", status: 404 })
    ]);
    expect(JSON.stringify(events)).not.toContain("private-path");
    expect(JSON.stringify(events)).not.toContain("private-token");
  });
});
