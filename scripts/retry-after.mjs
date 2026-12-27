// Retry-After is integral seconds or an HTTP date. Date.parse alone would
// accept malformed delays such as "-1" or "1.5" as calendar dates.
export function retryDelayMs(header, attempt = 0, now = Date.now()) {
  const value = header?.trim();
  const date = value?.endsWith(" GMT") ? new Date(value) : null;
  let delay;
  if (value && /^\d+$/.test(value)) {
    delay = Number(value) * 1000;
  } else if (date && date.toUTCString() === value) {
    delay = date.getTime() - now;
  } else {
    // 15, 30, 60, 120, 240 seconds plus up to 25% jitter.
    delay = 15_000 * 2 ** Math.min(attempt, 4) * (1 + Math.random() / 4);
  }
  return Math.min(300_000, Math.max(1000, Math.ceil(delay)));
}
