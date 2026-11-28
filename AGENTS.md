# Project instructions

This repository contains a local, read-only MCP prototype for Magic: The Gathering card research.
Scryfall is the card-data source. This project is independent and is not endorsed by Scryfall or
Wizards of the Coast.

## Scope

- Keep the prototype local. Do not deploy a public endpoint or create Cloudflare resources without
  explicit approval.
- Do not add writes, accounts, purchases, payments, deck storage, or dex storage access.
- Use only documented Scryfall API endpoints. Do not add arbitrary URL fetching.
- Keep card search, exact printing lookup, Oracle identity, and published rulings distinct.
- Do not claim natural-language query translation, complete rules coverage, judge decisions, live
  prices, Scryfall approval, or policy compliance without evidence.
- Include Scryfall source links and fetch times in card research results.
- Preserve missing fields, card faces, Oracle IDs, printing IDs, and printing-specific price context.
- Treat Scryfall policy review as an open gate for publication.

## Changes and checks

- Add mocked tests for upstream behavior. Do not make live Scryfall requests in tests or CI.
- Run `bun run check` and `bun run build` after code changes.
- Keep dependency versions pinned and check their licenses before publication.
- Update the README when project scope changes.
