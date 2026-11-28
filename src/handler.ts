import { createMcpHandler } from "agents/mcp/server";
import type { McpServerFactory } from "@modelcontextprotocol/server";
import { createMcpServer } from "./tools.js";
import type { ScryfallApi } from "./scryfall.js";
import type { TelemetrySink } from "./telemetry.js";

export function createWorkerHandler(client: ScryfallApi, observe?: TelemetrySink) {
  const factory: McpServerFactory = () => createMcpServer(client, observe);
  return createMcpHandler(factory, {
    route: "/mcp",
    responseMode: "json",
    legacy: "stateless"
  });
}
