import type { Env } from "./contract";

const minute = 60_000;
const maxCallers = 4096;

// Ignore X-Forwarded-For. Missing or oversized addresses share one fallback.
export function caller(req: Request) {
  const ip = req.headers.get("CF-Connecting-IP");
  return ip && ip.length <= 45 ? ip : "unknown";
}

// Evicting an old refusal only means consulting the binding again. Health
// checks and seats have separate counters so address churn cannot evict a seat.
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size >= maxCallers) map.delete(map.keys().next().value!);
  map.set(key, value);
}

// A fixed minute from the first request, or another time, local to this isolate. No subrequests
// or storage reads on the public health or authenticated paths.
function perMinute(limit: number, window = minute) {
  const counts = new Map<string, { count: number; until: number }>();
  return (key: string, now: number) => {
    let bucket = counts.get(key);
    if (!bucket || now >= bucket.until) {
      bucket = { count: 0, until: now + window };
      remember(counts, key, bucket);
    }
    if (bucket.count >= limit) return bucket.until - now;
    bucket.count++;
    return 0;
  };
}

const deniedUntil = new Map<string, number>();
export const limits = {
  seat: perMinute(1200),
  // One bot in a loop must not use up what all zones of an account may write in a day.
  bot: perMinute(200, 60 * minute),
  health: perMinute(120),
  viewer: perMinute(120),
  async failed(key: string, now: number, env: Env) {
    const until = deniedUntil.get(key);
    if (until && now < until) return until - now;
    if ((await env.AUTH_FAILURES.limit({ key })).success) return 0;
    // The binding shares counts within a location but returns no reset time.
    // Cache only denials for one period to avoid a subrequest per flood hit.
    remember(deniedUntil, key, now + minute);
    return minute;
  },
};

let nextWarning = 0;
export async function throttle(kind: keyof typeof limits, key: string, env: Env) {
  const now = Date.now();
  let wait: number;
  try {
    wait = await limits[kind](key, now, env);
  } catch {
    if (now >= nextWarning) {
      console.error("rate_limiter_failed");
      nextWarning = now + minute;
    }
    // Keep authenticated work and liveness available. Never admit a failed
    // credential, even if the shared limiter is missing or unavailable.
    if (kind !== "failed") return;
    wait = minute;
  }
  if (wait > 0) {
    return Response.json({ error: "rate_limited" }, {
      status: 429, headers: { "Retry-After": String(Math.ceil(wait / 1000)) },
    });
  }
}
