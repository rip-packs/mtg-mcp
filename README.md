# MTG MCP

A read-only MCP server for Magic: The Gathering card research, using [Scryfall](https://scryfall.com/docs/api) as its card-data source. It runs on Cloudflare Workers. This is an independent project and is not endorsed by Scryfall or Wizards of the Coast.

Endpoint: `https://mcp.rip-packs.app/mcp` (public, no authentication).

## Tools

- `search_cards`: search cards with Scryfall query syntax.
- `get_card`: look up a card by Scryfall ID, by name, or by set and collector number.
- `get_rulings`: get published rulings for a card, identified the same way as `get_card`.

Results are bounded and typed. They include Scryfall source links and fetch times, and keep Oracle IDs, printing IDs, card faces, and printing-specific price context. A name lookup identifies an Oracle card, not a particular printing. Give a set and collector number for a specific printing.

The server does not translate natural language into Scryfall syntax, cover the complete rules, make judge decisions, or promise live prices. It has no accounts, writes, or payments.

## Connect a client

The server uses stateless Streamable HTTP. It serves MCP revision `2026-07-28` and accepts `2025-11-25` clients such as LM Studio. It does not provide the older HTTP+SSE transport, so a `GET` to `/mcp` returns `405`.

For LM Studio (0.3.17 or newer), add this to the `mcpServers` object in `~/.lmstudio/mcp.json`:

```json
{
  "mcpServers": {
    "mtg-mcp": { "url": "https://mcp.rip-packs.app/mcp" }
  }
}
```

## Development

Requires Bun 1.4.4 or newer and Node.js 22.12+, 24.x, or 26+. Bun manages dependencies and scripts. Wrangler and Vitest use Node.js.

```sh
bun install --frozen-lockfile
bun run dev      # http://localhost:8787/mcp
bun run check    # type check and tests
bun run build    # Wrangler dry-run build
```

Tests mock Scryfall. No live API requests run in tests or CI.

## Scryfall use

- All Scryfall requests go through one shared Durable Object. It spaces requests at least 100 ms apart and searches at least 500 ms apart, which stays within [Scryfall's rate limits](https://scryfall.com/docs/api/rate-limits).
- Admission waits for up to 5 seconds. Upstream requests have an 8-second deadline. There are no automatic retries.
- After a `429`, cache misses are blocked for at least 30 seconds, or for the longer `Retry-After` interval.
- The coordinator caches up to 1,000 successful responses of up to 1 MB each for up to 24 hours. It stores only the fields the tools use. Cached responses can reveal research interests.
- The coordinator is shared within one Worker deployment only.

## Hosting

- `workers.dev` and preview URLs are disabled. The Worker is served only on `mcp.rip-packs.app`.
- Workers Logs and Issues are enabled with query-string redaction. Invocation logs and traces are off.
- Application events record HTTP, tool, and Scryfall outcomes and timings. They do not record queries or card data.
- Per-IP rate limiting is a Cloudflare WAF rule set in the dashboard, not in this repository.

## License

The code is released under the [MIT License](LICENSE). It does not cover Scryfall data or Magic: The Gathering card content, which stay under their own terms.
