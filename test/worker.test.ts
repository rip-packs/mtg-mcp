import { describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport, type ClientOptions } from "@modelcontextprotocol/client";
import { createWorkerHandler } from "../src/handler.js";
import { ScryfallClient } from "../src/scryfall.js";
import type { TelemetryEvent } from "../src/telemetry.js";

const sampleCard = {
  object: "card",
  id: "00000000-0000-4000-8000-000000000001",
  oracle_id: "00000000-0000-4000-8000-000000000002",
  name: "Black Lotus",
  set: "lea",
  collector_number: "232",
  mana_cost: null,
  type_line: "Artifact",
  oracle_text: "{T}, Sacrifice Black Lotus: Add three mana of any one color.",
  colors: [],
  color_identity: [],
  card_faces: [],
  prices: { usd: "100000.00", usd_foil: null, usd_etched: null },
  scryfall_uri: "https://scryfall.com/card/lea/232",
  rulings_uri: "https://api.scryfall.com/cards/00000000-0000-4000-8000-000000000001/rulings"
};

async function withClient<T>(
  handler: ReturnType<typeof createWorkerHandler>,
  run: (client: Client) => Promise<T>,
  options: ClientOptions = { capabilities: {}, versionNegotiation: { mode: "auto" } }
): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost:8787/mcp"), {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Host", "localhost:8787");
      return handler(new Request(input, { ...init, headers }), {}, {} as ExecutionContext);
    }
  });
  const client = new Client(
    { name: "prototype-test", version: "1.0.0" },
    options
  );
  try {
    await client.connect(transport);
    return await run(client);
  } finally {
    await client.close();
  }
}

describe("Worker MCP endpoint", () => {
  it("accepts LM Studio's 2025-11-25 initialization request", async () => {
    const fetcher = vi.fn(async () => Response.json(sampleCard));
    const handler = createWorkerHandler(new ScryfallClient({ fetcher: fetcher as typeof fetch }));
    await withClient(handler, async client => {
      expect(fetcher).not.toHaveBeenCalled();
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name)).toEqual(["search_cards", "get_card", "get_rulings"]);
      const result = await client.callTool({
        name: "get_card",
        arguments: { set: "lea", collector_number: "232" }
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: "found",
        card: {
          name: "Black Lotus",
          printingId: sampleCard.id,
          oracleId: sampleCard.oracle_id,
          scryfallUri: sampleCard.scryfall_uri
        },
        fetchedAt: expect.any(String)
      });
    }, {
      capabilities: {},
      versionNegotiation: { mode: "legacy" },
      supportedProtocolVersions: ["2025-11-25"]
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("records tool outcomes without logging queries, card data, or error messages", async () => {
    const events: TelemetryEvent[] = [];
    const client = new ScryfallClient({
      fetcher: vi.fn(async input => String(input).includes("/search")
        ? Response.json({ object: "list", data: [sampleCard], has_more: false })
        : Response.json({ object: "error", code: "not_found" }, { status: 404 })) as typeof fetch
    });
    const handler = createWorkerHandler(client, event => events.push(event));
    await withClient(handler, async mcpClient => {
      await mcpClient.callTool({ name: "search_cards", arguments: { query: "private-search" } });
      await mcpClient.callTool({ name: "get_card", arguments: { id: sampleCard.id } });
    });
    expect(events).toMatchObject([
      { event: "mcp_tool", operation: "search_cards", outcome: "success", duration_ms: expect.any(Number) },
      { event: "mcp_tool", operation: "get_card", outcome: "not_found", duration_ms: expect.any(Number) }
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("private-search");
    expect(serialized).not.toContain(sampleCard.name);
    expect(serialized).not.toContain(sampleCard.id);
  });

  it("records MCP tool errors even when HTTP succeeds", async () => {
    const events: TelemetryEvent[] = [];
    const client = new ScryfallClient({
      fetcher: vi.fn(async () => Response.json({ bad: "private-upstream-error" })) as typeof fetch
    });
    const handler = createWorkerHandler(client, event => events.push(event));
    await withClient(handler, async mcpClient => {
      const result = await mcpClient.callTool({ name: "get_card", arguments: { id: sampleCard.id } });
      expect(result.isError).toBe(true);
    });
    expect(events).toMatchObject([{ event: "mcp_tool", operation: "get_card", outcome: "error" }]);
    expect(JSON.stringify(events)).not.toContain("private-upstream-error");
  });

  it("initializes and advertises the three read-only tools", async () => {
    const handler = createWorkerHandler(new ScryfallClient({
      fetcher: vi.fn(async () => Response.json({ object: "list", data: [], has_more: false })) as typeof fetch
    }));
    await withClient(handler, async client => {
      const listed = await client.listTools();
      expect(listed.tools.map(tool => tool.name)).toEqual(["search_cards", "get_card", "get_rulings"]);
    });
  });

  it("returns bounded search results and a continuation cursor", async () => {
    const cards = Array.from({ length: 3 }, (_, index) => ({
      ...sampleCard,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      collector_number: String(index + 1),
      name: `Card ${index + 1}`
    }));
    const client = new ScryfallClient({
      fetcher: vi.fn(async () => Response.json({ object: "list", data: cards, has_more: true })) as typeof fetch
    });
    const handler = createWorkerHandler(client);
    await withClient(handler, async mcpClient => {
      const result = await mcpClient.callTool({
        name: "search_cards",
        arguments: { query: "type:artifact", limit: 2 }
      });
      const output = result.structuredContent as { success: boolean; results: unknown[]; pagination: unknown };
      expect(output.success).toBe(true);
      expect(output.results).toHaveLength(2);
      expect(output.pagination).toMatchObject({ hasMore: true, next: { page: 1, offset: 2 } });
    });
  });

  it("returns no-match and ambiguity results without choosing a card", async () => {
    const client = new ScryfallClient({
      fetcher: vi.fn(async input => {
        const url = new URL(String(input));
        if (url.searchParams.get("q")?.includes("Missing")) {
          return Response.json({ object: "error", code: "not_found" }, { status: 404 });
        }
        return Response.json({
          object: "list",
          data: [
            { ...sampleCard, name: "Ambiguous Name" },
            { ...sampleCard, id: "00000000-0000-4000-8000-000000000003", oracle_id: "00000000-0000-4000-8000-000000000004", name: "Ambiguous Name" }
          ],
          has_more: false
        });
      }) as typeof fetch
    });
    const handler = createWorkerHandler(client);
    await withClient(handler, async mcpClient => {
      const missing = await mcpClient.callTool({
        name: "get_card",
        arguments: { name: "Missing Card" }
      });
      const ambiguous = await mcpClient.callTool({
        name: "get_card",
        arguments: { name: "Ambiguous Name" }
      });
      expect((missing.structuredContent as { status: string }).status).toBe("not_found");
      expect(ambiguous.structuredContent).toMatchObject({
        status: "ambiguous",
        candidates: expect.arrayContaining([expect.any(Object)])
      });
    });
  });

  it("finds a double-faced card by its front face name", async () => {
    const delver = {
      ...sampleCard,
      name: "Delver of Secrets // Insectile Aberration",
      card_faces: [
        { name: "Delver of Secrets", mana_cost: "{U}", type_line: "Creature", oracle_text: "Front", colors: ["U"] },
        { name: "Insectile Aberration", mana_cost: "", type_line: "Creature", oracle_text: "Flying", colors: ["U"] }
      ]
    };
    const handler = createWorkerHandler(new ScryfallClient({
      fetcher: vi.fn(async () => Response.json({ object: "list", data: [delver], has_more: false })) as typeof fetch
    }));
    await withClient(handler, async client => {
      const result = await client.callTool({ name: "get_card", arguments: { name: "delver of secrets" } });
      expect(result.structuredContent).toMatchObject({ status: "found", card: { name: delver.name } });
    });
  });

  it("preserves Oracle and printing identity, card faces, and missing price fields", async () => {
    const doubleFacedCard = {
      ...sampleCard,
      mana_cost: null,
      type_line: null,
      oracle_text: null,
      prices: undefined,
      card_faces: [
        { name: "Front Face", mana_cost: "{1}{U}", type_line: "Creature", oracle_text: "Front text", colors: ["U"] },
        { name: "Back Face", mana_cost: null, type_line: "Creature", oracle_text: "Back text", colors: ["U"] }
      ]
    };
    const handler = createWorkerHandler(new ScryfallClient({
      fetcher: vi.fn(async () => Response.json(doubleFacedCard)) as typeof fetch
    }));

    await withClient(handler, async client => {
      const result = await client.callTool({
        name: "get_card",
        arguments: { id: sampleCard.id }
      });
      const card = (result.structuredContent as { card: Record<string, unknown> }).card;
      expect(card).toMatchObject({
        printingId: sampleCard.id,
        oracleId: sampleCard.oracle_id,
        faces: [{ name: "Front Face" }, { name: "Back Face" }],
        prices: { usd: null, usdFoil: null, usdEtched: null },
        priceContext: expect.stringContaining("not a quote")
      });
    });
  });

  it("rejects invalid identity input and reports malformed data as an explicit tool error", async () => {
    const fetcher = vi.fn(async () => Response.json({
      object: "list",
      data: [{ object: "card", name: "broken" }],
      has_more: false
    }));
    const handler = createWorkerHandler(new ScryfallClient({ fetcher: fetcher as typeof fetch }));
    await withClient(handler, async client => {
      const invalid = await client.callTool({
        name: "get_card",
        arguments: { name: "Black Lotus", id: sampleCard.id }
      });
      expect(invalid.isError).toBe(true);
      expect(invalid.content[0]).toMatchObject({ text: expect.stringContaining("Input validation error") });
      const excessivePage = await client.callTool({
        name: "search_cards",
        arguments: { query: "type:artifact", page: 11 }
      });
      expect(excessivePage.isError).toBe(true);
      expect(fetcher).not.toHaveBeenCalled();

      const malformed = await client.callTool({
        name: "search_cards",
        arguments: { query: "type:artifact" }
      });
      expect(malformed.isError).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
  });

  it("distinguishes an empty rulings list from an upstream failure", async () => {
    let callCount = 0;
    const handler = createWorkerHandler(new ScryfallClient({
      fetcher: vi.fn(async input => {
        callCount += 1;
        if (String(input).endsWith("/rulings")) {
          return Response.json({ object: "list", data: [] });
        }
        return Response.json(sampleCard);
      }) as typeof fetch
    }));
    await withClient(handler, async client => {
      const result = await client.callTool({
        name: "get_rulings",
        arguments: { id: sampleCard.id }
      });
      const output = result.structuredContent as { status: string; rulings: unknown[]; warnings: string[] };
      expect(output.status).toBe("found");
      expect(output.rulings).toEqual([]);
      expect(output.warnings.join(" ")).toContain("no published rulings");
      expect(callCount).toBe(2);
    });
  });

  it("treats a missing rulings endpoint as an upstream error, not an empty ruling list", async () => {
    const handler = createWorkerHandler(new ScryfallClient({
      fetcher: vi.fn(async input => String(input).endsWith("/rulings")
        ? Response.json({ object: "error", code: "not_found" }, { status: 404 })
        : Response.json(sampleCard)) as typeof fetch
    }));

    await withClient(handler, async client => {
      const result = await client.callTool({
        name: "get_rulings",
        arguments: { id: sampleCard.id }
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining("Scryfall could not find rulings")
      });
    });
  });
});
