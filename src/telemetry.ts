export type ToolOperation = "search_cards" | "get_card" | "get_rulings";
export type ScryfallOperation = "search" | "card" | "rulings";
export type ScryfallOutcome = "success" | "not_found" | "upstream" | "rate_limited" | "queue_full" | "timeout" | "malformed" | "unexpected";

export type TelemetryEvent =
  | {
    event: "http_request";
    outcome: "completed" | "unexpected";
    status: number | null;
    duration_ms: number;
  }
  | {
    event: "mcp_tool";
    operation: ToolOperation;
    outcome: "success" | "found" | "not_found" | "ambiguous" | "error" | "unexpected";
    duration_ms: number;
  }
  | {
    event: "scryfall_request";
    operation: ScryfallOperation;
    outcome: ScryfallOutcome;
    source: "cache" | "shared" | "miss";
    upstream_started: boolean;
    queue_ms: number | null;
    upstream_ms: number | null;
    duration_ms: number;
  };

export type TelemetrySink = (event: TelemetryEvent) => void;

export const logTelemetry: TelemetrySink = event => {
  console.log(event);
};

export function elapsedMs(start: number, now: number): number {
  return Math.max(0, now - start);
}
