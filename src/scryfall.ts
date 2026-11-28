import { z } from "zod";
import { elapsedMs, type ScryfallOperation, type ScryfallOutcome, type TelemetrySink } from "./telemetry.js";

const API_BASE = "https://api.scryfall.com";
const USER_AGENT = "mtg-mcp/0.1.0 (+https://github.com/rip-packs/mtg-mcp)";
const REQUEST_TIMEOUT_MS = 8_000;
const QUEUE_TIMEOUT_MS = 5_000;
export const MAX_RESPONSE_BYTES = 4_000_000;
const MAX_CONCURRENT_REQUESTS = 4;
const MAX_QUEUED_REQUESTS = 16;
export const MAX_CACHE_ENTRIES = 1_000;
const CACHE_TTL_MS = 24 * 60 * 60_000;
const MIN_COOLDOWN_MS = 30_000;
const REQUEST_INTERVAL_MS = 100;
const SEARCH_INTERVAL_MS = 500;

const CardFaceSchema = z.object({
  name: z.string(),
  mana_cost: z.string().nullable().optional(),
  type_line: z.string().nullable().optional(),
  oracle_text: z.string().nullable().optional(),
  colors: z.array(z.string()).optional()
});

const CardSchema = z.object({
  object: z.literal("card"),
  id: z.uuid(),
  oracle_id: z.uuid().nullable().optional(),
  name: z.string().min(1),
  set: z.string().min(1),
  collector_number: z.string().min(1),
  scryfall_uri: z.url().refine(value => new URL(value).origin === "https://scryfall.com"),
  rulings_uri: z.url().refine(value => new URL(value).origin === API_BASE).nullable().optional(),
  mana_cost: z.string().nullable().optional(),
  type_line: z.string().nullable().optional(),
  oracle_text: z.string().nullable().optional(),
  colors: z.array(z.string()).optional(),
  color_identity: z.array(z.string()).optional(),
  card_faces: z.array(CardFaceSchema).optional(),
  prices: z.object({
    usd: z.string().nullable().optional(),
    usd_foil: z.string().nullable().optional(),
    usd_etched: z.string().nullable().optional()
  }).optional()
});

const SearchSchema = z.object({
  object: z.literal("list"),
  data: z.array(CardSchema),
  has_more: z.boolean(),
  warnings: z.array(z.string()).optional()
});

const RulingsSchema = z.object({
  object: z.literal("list"),
  data: z.array(z.object({
    oracle_id: z.uuid().nullable().optional(),
    source: z.string().min(1),
    published_at: z.iso.date(),
    comment: z.string()
  }))
});

export type ScryfallCard = z.infer<typeof CardSchema>;
export type ScryfallRuling = z.infer<typeof RulingsSchema>["data"][number];

export interface ScryfallResponse<T> {
  data: T | null;
  fetchedAt: string;
  notFound: boolean;
  warnings: string[];
}

export class ScryfallError extends Error {
  constructor(
    message: string,
    readonly code: "upstream" | "rate_limited" | "queue_full" | "timeout" | "malformed",
    readonly status: number | null = null
  ) {
    super(message);
    this.name = "ScryfallError";
  }
}

export interface CacheEntry {
  response: ScryfallResponse<unknown>;
  expiresAt: number;
}

export interface RequestBudget {
  cooldownUntil: number;
  nextRequestAt: number;
  nextSearchAt: number;
}

export interface ScryfallStore {
  getBudget(): RequestBudget;
  setBudget(budget: RequestBudget): void;
  getCache(key: string): CacheEntry | undefined;
  deleteCache(key: string): void;
  setCache(key: string, entry: CacheEntry): void;
}

class MemoryStore implements ScryfallStore {
  private budget: RequestBudget = { cooldownUntil: 0, nextRequestAt: 0, nextSearchAt: 0 };
  private cache = new Map<string, CacheEntry>();

  getBudget(): RequestBudget { return this.budget; }
  setBudget(budget: RequestBudget): void { this.budget = budget; }
  getCache(key: string): CacheEntry | undefined { return this.cache.get(key); }
  deleteCache(key: string): void { this.cache.delete(key); }
  setCache(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    while (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, entry);
  }
}

interface QueueWaiter {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface ScryfallClientOptions {
  fetcher?: typeof fetch;
  now?: () => number;
  store?: ScryfallStore;
  cacheKey?: (url: string) => string | Promise<string>;
  observe?: TelemetrySink;
}

export type ScryfallApi = Pick<ScryfallClient, "searchCards" | "getCardById" | "getCardBySetAndNumber" | "getRulings">;

export class ScryfallClient {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly store: ScryfallStore;
  private readonly cacheKey: (url: string) => string | Promise<string>;
  private readonly observe: TelemetrySink | undefined;
  private readonly inFlight = new Map<string, Promise<ScryfallResponse<unknown>>>();
  private readonly queue: QueueWaiter[] = [];
  private activeRequests = 0;
  private admission: Promise<void> = Promise.resolve();

  constructor(options: ScryfallClientOptions = {}) {
    this.fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.store = options.store ?? new MemoryStore();
    this.cacheKey = options.cacheKey ?? (url => url);
    this.observe = options.observe;
  }

  searchCards(params: {
    query: string;
    page: number;
    unique: "cards" | "prints" | "art";
    order: "name" | "set" | "released" | "rarity" | "color" | "usd" | "cmc" | "power" | "toughness" | "edhrec" | "penny";
    direction: "auto" | "asc" | "desc";
    includeExtras: boolean;
    includeMultilingual: boolean;
    includeVariations: boolean;
  }): Promise<ScryfallResponse<z.infer<typeof SearchSchema>>> {
    const query = new URLSearchParams({
      q: params.query,
      page: String(params.page),
      unique: params.unique,
      order: params.order,
      dir: params.direction,
      include_extras: String(params.includeExtras),
      include_multilingual: String(params.includeMultilingual),
      include_variations: String(params.includeVariations)
    });
    return this.request(`${API_BASE}/cards/search?${query}`, SearchSchema, "search");
  }

  getCardById(id: string): Promise<ScryfallResponse<ScryfallCard>> {
    return this.request(`${API_BASE}/cards/${encodeURIComponent(id)}`, CardSchema, "card");
  }

  getCardBySetAndNumber(set: string, collectorNumber: string): Promise<ScryfallResponse<ScryfallCard>> {
    return this.request(`${API_BASE}/cards/${encodeURIComponent(set)}/${encodeURIComponent(collectorNumber)}`, CardSchema, "card");
  }

  getRulings(id: string): Promise<ScryfallResponse<z.infer<typeof RulingsSchema>>> {
    return this.request(`${API_BASE}/cards/${encodeURIComponent(id)}/rulings`, RulingsSchema, "rulings");
  }

  private async request<T extends object>(
    url: string,
    schema: z.ZodType<T>,
    operation: ScryfallOperation
  ): Promise<ScryfallResponse<T>> {
    const started = this.now();
    let source: "cache" | "shared" | "miss" = "miss";
    let outcome: ScryfallOutcome = "unexpected";
    let admissionStarted: number | null = null;
    let queueMs: number | null = null;
    let upstreamStarted = false;
    let upstreamMs: number | null = null;
    try {
      const keyOrPromise = this.cacheKey(url);
      const key = typeof keyOrPromise === "string" ? keyOrPromise : await keyOrPromise;
      const cached = this.store.getCache(key);
      if (cached && cached.expiresAt > this.now()) {
        source = "cache";
        outcome = cached.response.notFound ? "not_found" : "success";
        return cached.response as ScryfallResponse<T>;
      }
      if (cached) this.store.deleteCache(key);

      const pending = this.inFlight.get(key);
      if (pending) {
        source = "shared";
        const response = await pending as ScryfallResponse<T>;
        outcome = response.notFound ? "not_found" : "success";
        return response;
      }

      const { cooldownUntil } = this.store.getBudget();
      if (cooldownUntil > this.now()) {
        throw new ScryfallError(
          `Scryfall rate limit cooldown is active for ${cooldownUntil - this.now()}ms.`,
          "rate_limited",
          429
        );
      }

      const admissionStart = this.now();
      admissionStarted = admissionStart;
      const deadline = admissionStart + QUEUE_TIMEOUT_MS;
      const promise = this.withQueueSlot(async () => {
        await this.waitForBudget(url, deadline);
        queueMs = elapsedMs(admissionStart, this.now());
        this.checkCooldown();
        upstreamStarted = true;
        const upstreamStart = this.now();
        try {
          return await this.fetchAndValidate(url, schema);
        } finally {
          upstreamMs = elapsedMs(upstreamStart, this.now());
        }
      })
        .then((response) => {
          if (response.data !== null) this.store.setCache(key, { response, expiresAt: this.now() + CACHE_TTL_MS });
          return response;
        })
        .finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, promise as Promise<ScryfallResponse<unknown>>);
      const response = await promise;
      outcome = response.notFound ? "not_found" : "success";
      return response;
    } catch (error) {
      if (error instanceof ScryfallError) outcome = error.code;
      throw error;
    } finally {
      if (admissionStarted !== null && queueMs === null) {
        queueMs = elapsedMs(admissionStarted, this.now());
      }
      this.observe?.({
        event: "scryfall_request", operation, outcome, source,
        upstream_started: upstreamStarted, queue_ms: queueMs, upstream_ms: upstreamMs,
        duration_ms: elapsedMs(started, this.now())
      });
    }
  }

  private async withQueueSlot<T>(task: () => Promise<T>): Promise<T> {
    if (this.activeRequests < MAX_CONCURRENT_REQUESTS) {
      this.activeRequests += 1;
    } else {
      if (this.queue.length >= MAX_QUEUED_REQUESTS) {
        throw new ScryfallError("Scryfall request queue is full.", "queue_full", 503);
      }
      await new Promise<void>((resolve, reject) => {
        const waiter: QueueWaiter = {
          resolve,
          timer: setTimeout(() => {
            const index = this.queue.indexOf(waiter);
            if (index !== -1) this.queue.splice(index, 1);
            reject(new ScryfallError("Timed out waiting for an upstream request slot.", "timeout", 503));
          }, QUEUE_TIMEOUT_MS)
        };
        this.queue.push(waiter);
      });
    }

    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve();
      } else {
        this.activeRequests -= 1;
      }
    }
  }

  private async waitForBudget(url: string, deadline: number): Promise<void> {
    const previous = this.admission;
    let release!: () => void;
    this.admission = new Promise<void>(resolve => { release = resolve; });
    try {
      await previous;
      this.checkCooldown();
      const isSearch = new URL(url).pathname === "/cards/search";
      const budget = this.store.getBudget();
      const startAt = Math.max(this.now(), budget.nextRequestAt, isSearch ? budget.nextSearchAt : 0);
      if (startAt >= deadline) {
        throw new ScryfallError("Timed out waiting for the upstream request budget.", "timeout", 503);
      }
      const delay = startAt - this.now();
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      this.checkCooldown();
      if (this.now() >= deadline) {
        throw new ScryfallError("Timed out waiting for the upstream request budget.", "timeout", 503);
      }
      const current = this.store.getBudget();
      this.store.setBudget({
        ...current,
        nextRequestAt: this.now() + REQUEST_INTERVAL_MS,
        nextSearchAt: isSearch ? this.now() + SEARCH_INTERVAL_MS : current.nextSearchAt
      });
    } finally {
      release();
    }
  }

  private checkCooldown(): void {
    if (this.store.getBudget().cooldownUntil > this.now()) {
      throw new ScryfallError("Scryfall rate limit cooldown is active.", "rate_limited", 429);
    }
  }

  private async fetchAndValidate<T extends object>(url: string, schema: z.ZodType<T>): Promise<ScryfallResponse<T>> {
    this.checkCooldown();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ScryfallError("Scryfall request timed out.", "timeout"));
      }, REQUEST_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.fetchResponse(url, schema, controller.signal), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }

  private async fetchResponse<T extends object>(
    url: string,
    schema: z.ZodType<T>,
    signal: AbortSignal
  ): Promise<ScryfallResponse<T>> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT
        },
        signal,
        redirect: "manual"
      });
    } catch (error) {
      const timedOut = signal.aborted || (error instanceof DOMException && error.name === "TimeoutError");
      throw new ScryfallError(
        timedOut ? "Scryfall request timed out." : "Unable to reach Scryfall.",
        timedOut ? "timeout" : "upstream"
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new ScryfallError("Scryfall returned an unexpected redirect.", "upstream", response.status);
    }

    if (response.status === 429) {
      const budget = this.store.getBudget();
      this.store.setBudget({
        ...budget,
        cooldownUntil: Math.max(budget.cooldownUntil, this.now() + this.cooldownDuration(response.headers.get("Retry-After")))
      });
      await response.body?.cancel();
      throw new ScryfallError("Scryfall rate limited the request.", "rate_limited", 429);
    }

    const text = await this.readBoundedBody(response, signal);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new ScryfallError("Scryfall returned invalid JSON.", "malformed", response.status);
    }

    if (response.status === 404 && isNotFound(body)) {
      return {
        data: null,
        fetchedAt: new Date(this.now()).toISOString(),
        notFound: true,
        warnings: []
      };
    }
    if (!response.ok) {
      throw new ScryfallError(`Scryfall returned HTTP ${response.status}.`, "upstream", response.status);
    }

    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      throw new ScryfallError("Scryfall returned data that did not match the expected schema.", "malformed", response.status);
    }
    return {
      data: parsed.data,
      fetchedAt: new Date(this.now()).toISOString(),
      notFound: false,
      warnings: "warnings" in parsed.data && Array.isArray(parsed.data.warnings)
        ? parsed.data.warnings
        : []
    };
  }

  private async readBoundedBody(response: Response, signal: AbortSignal): Promise<string> {
    const length = response.headers.get("Content-Length");
    if (length !== null && Number(length) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel();
      throw new ScryfallError("Scryfall response exceeded the size limit.", "malformed", response.status);
    }
    if (!response.body) throw new ScryfallError("Scryfall returned an empty response.", "malformed", response.status);

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new ScryfallError("Scryfall response timed out.", "timeout"));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new ScryfallError("Scryfall response exceeded the size limit.", "malformed", response.status);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof ScryfallError) throw error;
      throw new ScryfallError("Unable to read the Scryfall response.", "upstream", response.status);
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) await reader.cancel();
      reader.releaseLock();
    }

    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new ScryfallError("Scryfall response was not valid UTF-8.", "malformed", response.status);
    }
  }

  private cooldownDuration(header: string | null): number {
    if (header === null) return MIN_COOLDOWN_MS;
    const seconds = Number(header);
    const duration = Number.isFinite(seconds)
      ? seconds * 1_000
      : Date.parse(header) - this.now();
    return Number.isFinite(duration) ? Math.max(MIN_COOLDOWN_MS, duration) : MIN_COOLDOWN_MS;
  }
}

function isNotFound(value: unknown): boolean {
  return typeof value === "object" && value !== null &&
    "object" in value && value.object === "error" &&
    "code" in value && value.code === "not_found";
}
