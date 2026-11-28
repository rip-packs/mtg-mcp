import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ScryfallError, type ScryfallApi, type ScryfallCard, type ScryfallRuling } from "./scryfall.js";
import { elapsedMs, type TelemetrySink, type ToolOperation } from "./telemetry.js";

const MAX_PAGE = 10;
const MAX_SEARCH_LIMIT = 20;
const MAX_RULINGS = 50;

const SearchInput = z.object({
  query: z.string().trim().min(1).max(200).describe("A Scryfall search query; natural-language translation is not performed."),
  page: z.number().int().min(1).max(MAX_PAGE).default(1),
  offset: z.number().int().min(0).max(174).default(0),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
  unique: z.enum(["cards", "prints", "art"]).default("cards"),
  order: z.enum(["name", "set", "released", "rarity", "color", "usd", "cmc", "power", "toughness", "edhrec", "penny"]).default("name"),
  direction: z.enum(["auto", "asc", "desc"]).default("auto"),
  includeExtras: z.boolean().default(false),
  includeMultilingual: z.boolean().default(false),
  includeVariations: z.boolean().default(false)
}).strict();

const IdentityFields = {
  name: z.string().trim().min(1).max(100).optional().describe("Exact Oracle card name; does not select a specific printing."),
  id: z.uuid().optional().describe("Scryfall printing ID."),
  set: z.string().regex(/^[a-zA-Z0-9]{3,6}$/).optional().describe("Set code; must be paired with collector_number."),
  collector_number: z.string().regex(/^[a-zA-Z0-9-]{1,20}$/).optional().describe("Printing collector number; must be paired with set.")
};

function validateIdentity(
  value: { name?: string; id?: string; set?: string; collector_number?: string },
  context: z.RefinementCtx
): void {
  const hasSet = value.set !== undefined;
  const hasCollectorNumber = value.collector_number !== undefined;
  if (hasSet !== hasCollectorNumber) {
    context.addIssue({ code: "custom", message: "set and collector_number must be supplied together." });
  }
  const selectors = Number(value.name !== undefined) + Number(value.id !== undefined) + Number(hasSet && hasCollectorNumber);
  if (selectors !== 1) {
    context.addIssue({ code: "custom", message: "Provide exactly one of name, id, or the set and collector_number pair." });
  }
}

const IdentityInput = z.object(IdentityFields).strict().superRefine(validateIdentity);

const CardFaceOutput = z.object({
  name: z.string(),
  manaCost: z.string().nullable(),
  typeLine: z.string().nullable(),
  oracleText: z.string().nullable(),
  colors: z.array(z.string())
}).strict();

const CardOutput = z.object({
  printingId: z.string(),
  oracleId: z.string().nullable(),
  name: z.string(),
  setCode: z.string(),
  collectorNumber: z.string(),
  manaCost: z.string().nullable(),
  typeLine: z.string().nullable(),
  oracleText: z.string().nullable(),
  colors: z.array(z.string()),
  colorIdentity: z.array(z.string()),
  faces: z.array(CardFaceOutput),
  prices: z.object({
    usd: z.string().nullable(),
    usdFoil: z.string().nullable(),
    usdEtched: z.string().nullable()
  }).strict(),
  priceContext: z.string(),
  scryfallUri: z.url(),
  rulingsUri: z.url().nullable()
}).strict();

const ErrorOutput = z.object({
  code: z.string(),
  message: z.string()
}).strict();

const SearchOutput = z.object({
  success: z.boolean(),
  effectiveQuery: z.string(),
  results: z.array(CardOutput),
  warnings: z.array(z.string()),
  sourceUrl: z.url(),
  fetchedAt: z.iso.datetime().nullable(),
  pagination: z.object({
    page: z.number().int(),
    offset: z.number().int(),
    hasMore: z.boolean(),
    next: z.object({ page: z.number().int(), offset: z.number().int() }).strict().nullable()
  }).strict().nullable(),
  error: ErrorOutput.nullable()
}).strict();

const CardLookupOutput = z.object({
  status: z.enum(["found", "not_found", "ambiguous", "error"]),
  card: CardOutput.nullable(),
  candidates: z.array(CardOutput),
  warnings: z.array(z.string()),
  fetchedAt: z.iso.datetime().nullable(),
  message: z.string().nullable(),
  error: ErrorOutput.nullable()
}).strict();

const RulingOutput = z.object({
  oracleId: z.string().nullable(),
  source: z.string(),
  publishedAt: z.iso.date(),
  comment: z.string()
}).strict();

const RulingsOutput = z.object({
  status: z.enum(["found", "not_found", "ambiguous", "error"]),
  card: CardOutput.nullable(),
  candidates: z.array(CardOutput),
  rulings: z.array(RulingOutput),
  rulingsSourceUrl: z.url().nullable(),
  warnings: z.array(z.string()),
  fetchedAt: z.iso.datetime().nullable(),
  message: z.string().nullable(),
  error: ErrorOutput.nullable()
}).strict();

const RulingsInput = z.object({
  ...IdentityFields,
  limit: z.number().int().min(1).max(MAX_RULINGS).default(MAX_RULINGS)
}).strict().superRefine(validateIdentity);

type SearchInputValue = z.infer<typeof SearchInput>;
type IdentityValue = z.infer<typeof IdentityInput>;
type RulingsInputValue = z.infer<typeof RulingsInput>;

export function createMcpServer(client: ScryfallApi, observe?: TelemetrySink): McpServer {
  const server = new McpServer({
    name: "mtg-card-research",
    version: "0.1.0"
  });

  server.registerTool("search_cards", {
    title: "Search Magic cards",
    description: "Search Scryfall using its documented query syntax. Returns bounded results, the effective query, warnings, source links, and a continuation cursor. Natural-language query translation is not performed.",
    inputSchema: SearchInput,
    outputSchema: SearchOutput,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (input) => measureTool("search_cards", observe, async () => {
    const options = input as SearchInputValue;
    const sourceUrl = `https://scryfall.com/search?q=${encodeURIComponent(options.query)}`;
    try {
      const response = await client.searchCards({
        query: options.query,
        page: options.page,
        unique: options.unique,
        order: options.order,
        direction: options.direction,
        includeExtras: options.includeExtras,
        includeMultilingual: options.includeMultilingual,
        includeVariations: options.includeVariations
      });
      const cards = response.data?.data ?? [];
      const results = cards.slice(options.offset, options.offset + options.limit).map(toCardOutput);
      const endOffset = options.offset + results.length;
      const next = endOffset < cards.length
        ? { page: options.page, offset: endOffset }
        : response.data?.has_more && options.page < MAX_PAGE
          ? { page: options.page + 1, offset: 0 }
          : null;
      const warnings = [...response.warnings];
      if (response.data?.has_more && options.page === MAX_PAGE) {
        warnings.push(`Pagination is capped at ${MAX_PAGE} upstream pages.`);
      }
      return toolResult({
        success: true,
        effectiveQuery: options.query,
        results,
        warnings,
        sourceUrl,
        fetchedAt: response.fetchedAt,
        pagination: {
          page: options.page,
          offset: options.offset,
          hasMore: next !== null,
          next
        },
        error: null
      });
    } catch (error) {
      if (!(error instanceof ScryfallError)) throw error;
      return toolResult({
        success: false,
        effectiveQuery: options.query,
        results: [],
        warnings: [],
        sourceUrl,
        fetchedAt: null,
        pagination: null,
        error: errorOutput(error)
      }, true);
    }
  }));

  server.registerTool("get_card", {
    title: "Identify a Magic card",
    description: "Resolve an exact card name, Scryfall printing ID, or set plus collector number. Name lookups identify Oracle cards, not a chosen printing; ambiguous names return candidates instead of guessing.",
    inputSchema: IdentityInput,
    outputSchema: CardLookupOutput,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (input) => measureTool("get_card", observe, async () => {
    const selector = input as IdentityValue;
    try {
      const resolution = await resolveCard(client, selector);
      if (resolution.kind === "not_found") {
        return toolResult({
          status: "not_found",
          card: null,
          candidates: [],
          warnings: resolution.warnings,
          fetchedAt: resolution.fetchedAt,
          message: "No matching card was found.",
          error: null
        });
      }
      if (resolution.kind === "ambiguous") {
        const candidates = resolution.cards.slice(0, 5);
        return toolResult({
          status: "ambiguous",
          card: null,
          candidates: candidates.map(toCardOutput),
          warnings: resolution.cards.length > candidates.length
            ? [...resolution.warnings, `Showing ${candidates.length} of ${resolution.cards.length} matching Oracle cards.`]
            : resolution.warnings,
          fetchedAt: resolution.fetchedAt,
          message: "More than one Oracle card has this exact name. Choose a candidate by printing ID or set and collector number.",
          error: null
        });
      }
      return toolResult({
        status: "found",
        card: toCardOutput(resolution.card),
        candidates: [],
        warnings: resolution.warnings,
        fetchedAt: resolution.fetchedAt,
        message: selector.name ? "Name lookup identifies the Oracle card; the displayed printing is representative only." : null,
        error: null
      });
    } catch (error) {
      if (!(error instanceof ScryfallError)) throw error;
      return toolResult({
        status: "error",
        card: null,
        candidates: [],
        warnings: [],
        fetchedAt: null,
        message: null,
        error: errorOutput(error)
      }, true);
    }
  }));

  server.registerTool("get_rulings", {
    title: "Get published card rulings",
    description: "Return published rulings for an identified card with dates and source information. An empty list is a successful result and does not replace the complete rules or a judge decision.",
    inputSchema: RulingsInput,
    outputSchema: RulingsOutput,
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, async (input) => measureTool("get_rulings", observe, async () => {
    const options = input as RulingsInputValue;
    const { limit, ...selector } = options;
    try {
      const resolution = await resolveCard(client, selector);
      if (resolution.kind === "not_found") {
        return toolResult({
          status: "not_found",
          card: null,
          candidates: [],
          rulings: [],
          rulingsSourceUrl: null,
          warnings: resolution.warnings,
          fetchedAt: resolution.fetchedAt,
          message: "No matching card was found.",
          error: null
        });
      }
      if (resolution.kind === "ambiguous") {
        const candidates = resolution.cards.slice(0, 5);
        return toolResult({
          status: "ambiguous",
          card: null,
          candidates: candidates.map(toCardOutput),
          rulings: [],
          rulingsSourceUrl: null,
          warnings: resolution.cards.length > candidates.length
            ? [...resolution.warnings, `Showing ${candidates.length} of ${resolution.cards.length} matching Oracle cards.`]
            : resolution.warnings,
          fetchedAt: resolution.fetchedAt,
          message: "More than one Oracle card has this exact name. Choose a candidate by printing ID or set and collector number.",
          error: null
        });
      }

      const response = await client.getRulings(resolution.card.id);
      if (response.notFound) {
        throw new ScryfallError("Scryfall could not find rulings for the identified printing.", "upstream", 404);
      }
      const allRulings = response.data?.data ?? [];
      const rulings = allRulings.slice(0, limit).map(toRulingOutput);
      const warnings = [...resolution.warnings, ...response.warnings];
      if (allRulings.length > limit) warnings.push(`Showing ${limit} of ${allRulings.length} published rulings.`);
      if (rulings.length === 0) warnings.push("Scryfall reports no published rulings for this printing.");
      return toolResult({
        status: "found",
        card: toCardOutput(resolution.card),
        candidates: [],
        rulings,
        rulingsSourceUrl: `https://api.scryfall.com/cards/${encodeURIComponent(resolution.card.id)}/rulings`,
        warnings,
        fetchedAt: response.fetchedAt,
        message: "Published rulings only; these do not replace the complete rules or a judge decision.",
        error: null
      });
    } catch (error) {
      if (!(error instanceof ScryfallError)) throw error;
      return toolResult({
        status: "error",
        card: null,
        rulings: [],
        rulingsSourceUrl: null,
        warnings: [],
        fetchedAt: null,
        message: null,
        error: errorOutput(error)
      }, true);
    }
  }));

  return server;
}

async function measureTool<T extends { structuredContent: object; isError?: boolean }>(
  operation: ToolOperation,
  observe: TelemetrySink | undefined,
  run: () => Promise<T>
): Promise<T> {
  const started = Date.now();
  let outcome: "success" | "found" | "not_found" | "ambiguous" | "error" | "unexpected" = "unexpected";
  try {
    const result = await run();
    const output = result.structuredContent;
    if (result.isError) outcome = "error";
    else if ("status" in output && (output.status === "found" || output.status === "not_found" || output.status === "ambiguous")) {
      outcome = output.status;
    } else outcome = "success";
    return result;
  } finally {
    observe?.({ event: "mcp_tool", operation, outcome, duration_ms: elapsedMs(started, Date.now()) });
  }
}

type ResolvedCard =
  | { kind: "found"; card: ScryfallCard; fetchedAt: string; warnings: string[] }
  | { kind: "not_found"; fetchedAt: string; warnings: string[] }
  | { kind: "ambiguous"; cards: ScryfallCard[]; fetchedAt: string; warnings: string[] };

async function resolveCard(client: ScryfallApi, selector: IdentityValue): Promise<ResolvedCard> {
  if (selector.id) {
    const response = await client.getCardById(selector.id);
    return response.data
      ? { kind: "found", card: response.data, fetchedAt: response.fetchedAt, warnings: response.warnings }
      : { kind: "not_found", fetchedAt: response.fetchedAt, warnings: response.warnings };
  }
  if (selector.set && selector.collector_number) {
    const response = await client.getCardBySetAndNumber(selector.set.toLowerCase(), selector.collector_number);
    return response.data
      ? { kind: "found", card: response.data, fetchedAt: response.fetchedAt, warnings: response.warnings }
      : { kind: "not_found", fetchedAt: response.fetchedAt, warnings: response.warnings };
  }

  const name = selector.name!;
  const response = await client.searchCards({
    query: `!"${name.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
    page: 1,
    unique: "cards",
    order: "name",
    direction: "auto",
    includeExtras: false,
    includeMultilingual: false,
    includeVariations: false
  });
  const wanted = name.toLocaleLowerCase("en-US");
  const matches = (response.data?.data ?? []).filter(card =>
    [card.name, ...(card.card_faces ?? []).map(face => face.name)]
      .some(candidate => candidate.toLocaleLowerCase("en-US") === wanted)
  );
  if (matches.length === 0) {
    return { kind: "not_found", fetchedAt: response.fetchedAt, warnings: response.warnings };
  }
  if (matches.length > 1) {
    return { kind: "ambiguous", cards: matches, fetchedAt: response.fetchedAt, warnings: response.warnings };
  }
  return { kind: "found", card: matches[0]!, fetchedAt: response.fetchedAt, warnings: response.warnings };
}

function toCardOutput(card: ScryfallCard) {
  return {
    printingId: card.id,
    oracleId: card.oracle_id ?? null,
    name: card.name,
    setCode: card.set,
    collectorNumber: card.collector_number,
    manaCost: card.mana_cost ?? null,
    typeLine: card.type_line ?? null,
    oracleText: card.oracle_text ?? null,
    colors: card.colors ?? [],
    colorIdentity: card.color_identity ?? [],
    faces: (card.card_faces ?? []).map(face => ({
      name: face.name,
      manaCost: face.mana_cost ?? null,
      typeLine: face.type_line ?? null,
      oracleText: face.oracle_text ?? null,
      colors: face.colors ?? []
    })),
    prices: {
      usd: card.prices?.usd ?? null,
      usdFoil: card.prices?.usd_foil ?? null,
      usdEtched: card.prices?.usd_etched ?? null
    },
    priceContext: "Scryfall printing-specific price estimates; not a quote.",
    scryfallUri: card.scryfall_uri,
    rulingsUri: card.rulings_uri ?? null
  };
}

function toRulingOutput(ruling: ScryfallRuling) {
  return {
    oracleId: ruling.oracle_id ?? null,
    source: ruling.source,
    publishedAt: ruling.published_at,
    comment: ruling.comment
  };
}

function errorOutput(error: ScryfallError): z.infer<typeof ErrorOutput> {
  return { code: error.code, message: error.message };
}

function toolResult<T extends object>(output: T, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(output) }],
    structuredContent: output,
    ...(isError ? { isError: true } : {})
  };
}
