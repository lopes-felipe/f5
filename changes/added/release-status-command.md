- `bun run release:status` reports whether releases are flowing: the latest beta and stable, a
  stall by the publisher's own rule, publisher runs, the main CI red streak and waiting jobs, and
  stray drafts or tags that capture beta update checks. It exits 1 when something needs attention,
  2 when publication is stalled and 3 when the report fails.
