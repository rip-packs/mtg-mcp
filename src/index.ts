import { createWorkerHandler } from "./handler.js";
import { CoordinatedScryfallClient, ScryfallCoordinator } from "./scryfall-coordinator.js";
import { elapsedMs, logTelemetry } from "./telemetry.js";

export { ScryfallCoordinator };

export interface Env {
  SCRYFALL_COORDINATOR: DurableObjectNamespace<ScryfallCoordinator>;
}

let handler: ReturnType<typeof createWorkerHandler> | undefined;

export default {
  async fetch(request, env, ctx) {
    const started = Date.now();
    let status: number | null = null;
    try {
      handler ??= createWorkerHandler(
        new CoordinatedScryfallClient(() => env.SCRYFALL_COORDINATOR.getByName("global")),
        logTelemetry
      );
      const response = await handler(request, env, ctx);
      status = response.status;
      return response;
    } finally {
      logTelemetry({
        event: "http_request", outcome: status === null ? "unexpected" : "completed", status,
        duration_ms: elapsedMs(started, Date.now())
      });
    }
  }
} satisfies ExportedHandler<Env>;
