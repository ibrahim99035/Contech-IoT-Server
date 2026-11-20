/**
 * Prometheus metrics for the Contech API.
 *
 * The endpoint is scraped internally by Vector and shipped to OpenObserve.
 * Nginx explicitly denies /metrics on the public host, so it is only reachable
 * from the private Docker network / loopback interface.
 *
 * @module config/metrics
 */

const client = require('prom-client');

const register = new client.Registry();

client.collectDefaultMetrics({
  register,
  prefix: 'contech_'
});

const httpRequestsTotal = new client.Counter({
  name: 'contech_http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register]
});

const httpRequestDuration = new client.Histogram({
  name: 'contech_http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [register]
});

const httpRequestsInFlight = new client.Gauge({
  name: 'contech_http_requests_in_flight',
  help: 'Current number of HTTP requests being processed',
  registers: [register]
});

/**
 * Express middleware that records request count, duration and concurrency.
 * Uses the matched route pattern (not the raw URL) to keep label cardinality
 * bounded.
 */
function metricsMiddleware(req, res, next) {
  if (req.path === '/metrics') {
    return next();
  }

  const startedAt = process.hrtime.bigint();
  httpRequestsInFlight.inc();

  res.on('finish', () => {
    httpRequestsInFlight.dec();

    const route = req.route && req.route.path
      ? `${req.baseUrl || ''}${req.route.path}`
      : 'unmatched';
    const labels = {
      method: req.method,
      route,
      status_code: String(res.statusCode)
    };

    httpRequestsTotal.inc(labels);
    httpRequestDuration.observe(
      labels,
      Number(process.hrtime.bigint() - startedAt) / 1e9
    );
  });

  next();
}

/**
 * Express handler for GET /metrics.
 */
async function metricsHandler(req, res) {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
}

module.exports = {
  register,
  metricsMiddleware,
  metricsHandler,
  httpRequestsTotal,
  httpRequestDuration,
  httpRequestsInFlight
};
