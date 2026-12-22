# FLOP Testnet · Network Heartbeat

A static GitHub Pages dashboard: chain telemetry, a Leaflet world map, and a searchable validator table. Click a pin or row to inspect a validator, or share the resulting `?val=<SS58 address>` URL. Operator applications without a confirmed validator stay visible without being counted in network totals.

## Refresh and preview

```bash
npm ci
node scripts/collect_data.mjs
python3 -m http.server 8000
```

Serve the repository root over HTTP; no front-end build is required. Leaflet, basemap tiles, and fonts load from external CDNs. The Actions workflow refreshes both JSON files hourly. For a branch-based Pages site, configure the optional `PAGES_PUBLISH_TOKEN` repository secret with a maintainer token scoped to this repository and Contents write access. This lets the scheduled pushes trigger a Pages publish; pushes made with the default Actions token update the branch but do not rebuild Pages.

## Reading the dashboard

- **Chain pulse:** best and finalized heads and recent block author/timestamp data are collected from the FLOP testnet RPC. This is the latest scheduled observation, not a browser WebSocket stream. RPC failures do not block GitHub, Flopscan, or GeoIP updates; cached telemetry is marked when used.
- **Heartbeat matrix:** each square represents a collected status (`1` active, `2` waiting/inactive, `0` jailed/slashed); there are at most 48 per validator. Grey slots are unobserved. The strip is not the source of the uptime percentage.
- **Uptime and grades:** uptime comes from Flopscan, falling back to successful/eligible samples, then produced/(produced + missed) where counters exist. `Risk` means jailed/slashed or measured uptime under 85%. Measured waiting validators and active validators below 95% are capped at `C`. Active grades are `B` from 95%, `A` from 98%, and `A+` from 99.9%. Without a usable measurement, non-penalized validators remain ungraded.
- **Concentration:** reported coefficients count the fewest observed country, provider, or ASN groups exceeding 33% or 50% of the full active roster by validator count, not by stake. Missing assignments are not assumed independent; group coverage is shown beside the rankings. If known groups cannot clear a threshold, the coefficient is unavailable. Locations are rounded to city-level and come from public operator submissions and ip-api, not on-chain proofs.

## License

MIT
