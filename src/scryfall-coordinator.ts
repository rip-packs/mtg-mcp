import { DurableObject } from "cloudflare:workers";
import { logTelemetry } from "./telemetry.js";
import {
  MAX_CACHE_ENTRIES, ScryfallClient, ScryfallError,
  type CacheEntry, type RequestBudget, type ScryfallApi, type ScryfallStore
} from "./scryfall.js";

const MAX_CACHE_ENTRY_BYTES = 1_000_000;

type Result<T> = { ok: true; value: T } | {
  ok: false;
  error: { message: string; code: ScryfallError["code"]; status: number | null };
};

class SqliteStore implements ScryfallStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS budget (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cooldown_until INTEGER NOT NULL,
        next_request_at INTEGER NOT NULL,
        next_search_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO budget VALUES (1, 0, 0, 0);
      CREATE TABLE IF NOT EXISTS cache (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        response TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
  }

  getBudget(): RequestBudget {
    const row = this.sql.exec<{ cooldown_until: number; next_request_at: number; next_search_at: number }>(
      "SELECT cooldown_until, next_request_at, next_search_at FROM budget WHERE id = 1"
    ).one();
    return { cooldownUntil: row.cooldown_until, nextRequestAt: row.next_request_at, nextSearchAt: row.next_search_at };
  }

  setBudget(budget: RequestBudget): void {
    this.sql.exec(
      "UPDATE budget SET cooldown_until = ?, next_request_at = ?, next_search_at = ? WHERE id = 1",
      budget.cooldownUntil, budget.nextRequestAt, budget.nextSearchAt
    );
  }

  getCache(key: string): CacheEntry | undefined {
    const row = this.sql.exec<{ response: string; expires_at: number }>(
      "SELECT response, expires_at FROM cache WHERE key = ?", key
    ).toArray()[0];
    return row ? { response: JSON.parse(row.response), expiresAt: row.expires_at } : undefined;
  }

  deleteCache(key: string): void {
    this.sql.exec("DELETE FROM cache WHERE key = ?", key);
  }

  setCache(key: string, entry: CacheEntry): void {
    const response = JSON.stringify(entry.response);
    if (new TextEncoder().encode(response).byteLength > MAX_CACHE_ENTRY_BYTES) return;
    this.sql.exec("DELETE FROM cache WHERE key = ? OR expires_at <= ?", key, Date.now());
    this.sql.exec("INSERT INTO cache (key, response, expires_at) VALUES (?, ?, ?)", key, response, entry.expiresAt);
    this.sql.exec(
      "DELETE FROM cache WHERE sequence NOT IN (SELECT sequence FROM cache ORDER BY sequence DESC LIMIT ?)",
      MAX_CACHE_ENTRIES
    );
  }
}

export class ScryfallCoordinator extends DurableObject {
  private readonly client: ScryfallClient;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.client = new ScryfallClient({ store: new SqliteStore(ctx.storage.sql), cacheKey, observe: logTelemetry });
  }

  searchCards(params: Parameters<ScryfallApi["searchCards"]>[0]) {
    return this.invoke(() => this.client.searchCards(params));
  }

  getCardById(id: string) {
    return this.invoke(() => this.client.getCardById(id));
  }

  getCardBySetAndNumber(set: string, collectorNumber: string) {
    return this.invoke(() => this.client.getCardBySetAndNumber(set, collectorNumber));
  }

  getRulings(id: string) {
    return this.invoke(() => this.client.getRulings(id));
  }

  private async invoke<T>(operation: () => Promise<T>): Promise<Result<T>> {
    try {
      return { ok: true, value: await operation() };
    } catch (error) {
      if (!(error instanceof ScryfallError)) throw error;
      return { ok: false, error: { message: error.message, code: error.code, status: error.status } };
    }
  }
}

async function cacheKey(url: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class CoordinatedScryfallClient implements ScryfallApi {
  constructor(private readonly stub: () => DurableObjectStub<ScryfallCoordinator>) {}

  async searchCards(params: Parameters<ScryfallApi["searchCards"]>[0]): ReturnType<ScryfallApi["searchCards"]> {
    return unwrap(await this.stub().searchCards(params));
  }

  async getCardById(id: string): ReturnType<ScryfallApi["getCardById"]> {
    return unwrap(await this.stub().getCardById(id));
  }

  async getCardBySetAndNumber(set: string, collectorNumber: string): ReturnType<ScryfallApi["getCardBySetAndNumber"]> {
    return unwrap(await this.stub().getCardBySetAndNumber(set, collectorNumber));
  }

  async getRulings(id: string): ReturnType<ScryfallApi["getRulings"]> {
    return unwrap(await this.stub().getRulings(id));
  }
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new ScryfallError(result.error.message, result.error.code, result.error.status);
  return result.value;
}
