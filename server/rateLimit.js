/**
 * In-memory limits for the routes that cost money: a sliding one-minute window plus a cap
 * on requests in flight. Enough for a single local process; not shared between processes.
 *
 * @param {{ perMinute?: number, maxConcurrent?: number, now?: () => number }} [options]
 */
export function createRateLimiter({ perMinute = 30, maxConcurrent = 6, now = Date.now } = {}) {
  let recent = [];
  let inFlight = 0;

  return function rateLimit(_req, res, next) {
    const time = now();
    recent = recent.filter((t) => time - t < 60_000);

    const tooMany = recent.length >= perMinute;
    if (tooMany || inFlight >= maxConcurrent) {
      const retryAfter = tooMany ? Math.ceil((recent[0] + 60_000 - time) / 1000) : 1;
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({
        ok: false,
        code: 'LOCAL_RATE_LIMITED',
        error: `Too many AI requests. Try again in ${retryAfter}s.`,
        retryable: true,
      });
    }

    recent.push(time);
    inFlight++;
    res.once('close', () => {
      inFlight--;
    });
    return next();
  };
}
