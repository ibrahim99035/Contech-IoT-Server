# Public Landing Metrics

The marketing landing page shows aggregate platform totals. The endpoint is
unauthenticated, so its payload is deliberately narrow.

- Client contract: [`CLIENT_ENDPOINTS.md`](./CLIENT_ENDPOINTS.md)
- Maintainer/ops guide: [`DEVELOPER_GUIDE.md`](./DEVELOPER_GUIDE.md)

## Endpoint

`GET /api/public/site-metrics`

```json
{
  "success": true,
  "message": "Site metrics retrieved successfully",
  "data": {
    "metrics": [
      { "key": "units", "value": 1240 },
      { "key": "devices", "value": 8620 },
      { "key": "rooms", "value": 4310 },
      { "key": "portfolios", "value": 86 }
    ],
    "updatedAt": "2026-12-10T04:00:00.000Z"
  }
}
```

| Key | Count source |
|---|---|
| `units` | All `Apartment` documents |
| `devices` | All `Device` documents |
| `rooms` | All `Room` documents |
| `portfolios` | `Organization` documents with `status: active` |

The endpoint never returns names, addresses, emails, user counts, online/offline
status, alerts, or per-tenant rows.

## Flag and caching

| Variable | Default | Meaning |
|---|---|---|
| `PUBLIC_SITE_METRICS_ENABLED` | `false` | When off, the route returns `404 PUBLIC_METRICS_DISABLED` and the landing hides the strip |
| `PUBLIC_SITE_METRICS_CACHE_TTL_SECONDS` | `600` | Aggregate cache lifetime |

The route is rate-limited to 60 requests per minute per IP. Results are cached in
Redis in production. If a database read fails and this process has a previous
value, that value is served; otherwise the route returns
`503 METRICS_UNAVAILABLE`. The landing has no hardcoded fallback numbers.

## Rollout

1. Deploy with `PUBLIC_SITE_METRICS_ENABLED=false`; verify the landing hides the
   metrics strip and dashboard totals cleanly.
2. Review the raw production counts. They include any test/demo rows left in the
   database; clean those before enabling if the numbers would be misleading.
3. Set `PUBLIC_SITE_METRICS_ENABLED=true` and restart the API container.
4. Verify `GET /api/public/site-metrics` returns four numeric values and that the
   landing shows the same values in both English and Arabic.

## Plan copy

`GET /api/subscription/plans` now also returns `currency` and `descriptionAr`.
`seed:limits` fills those fields only when they are missing, so admin edits are
preserved.

## Rollout log

| Date | Backend | Landing | `PUBLIC_SITE_METRICS_ENABLED` | Notes |
|---|---|---|---|---|
| 2026-12-11 | `5f4ee6a` | `eb88de5` | `false` | Endpoint returns `404 PUBLIC_METRICS_DISABLED`. Production counts are test/demo data (5 units, 7 rooms, 2 devices, 0 active portfolios), so the strip and dashboard totals stay hidden until the data is cleaned. Plans verified with `currency` and `descriptionAr` in EN/AR. |
