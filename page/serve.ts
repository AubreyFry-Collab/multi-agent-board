// Answers the browser. It only reads, and it holds the keys of the zones, which never leave it.
import { view, type Refused, type Zone } from "./view.ts";

// ZONES is a JSON list of { id, name, owner, url }. Each zone's view-only key is a secret of its own:
// zone-a has TOKEN_VIEWER_ZONE_A.
// USERS is a secret, too, because it has the addresses that people sign in with: a JSON list of
// { email, name, zones }, with the IDs of the zones that this person may see. If the name is a zone's owner,
// the zone is theirs.
export type Env = { ZONES?: string; USERS?: string } & Record<string, unknown>;
type Setting = { id: string; name: string; owner: string; url: string };
type User = { email: string; name: string; zones: string[] };
export type Access = { getIdentity(): Promise<{ email?: string } | undefined> } | undefined;

const zoneMs = 5000;
const headers = {
  "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
  "strict-transport-security": `max-age=${365 * 24 * 60 * 60}`, "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
};
const nothing = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const text = (body: string, status: number, more = {}) =>
  new Response(body, { status, headers: { ...headers, "content-type": "text/plain; charset=utf-8", "content-security-policy": nothing, ...more } });

// Null for every kind of failure. The reason could name an address, so it isn't passed on.
async function readZone({ id, name, owner, url }: Setting, env: Env, load: typeof fetch): Promise<Zone> {
  const failed = { id, name, owner, projects: null };
  try {
    const key = env[`TOKEN_VIEWER_${id.toUpperCase().replaceAll("-", "_")}`];
    const { protocol, origin, hostname } = new URL(url);
    if (typeof key !== "string" || !key || (protocol !== "https:" && !["localhost", "127.0.0.1"].includes(hostname))) return failed;
    // "manual", so that the key never follows to another address.
    const response = await load(`${origin}/api/overview`, {
      headers: { authorization: `Bearer ${key}` }, redirect: "manual", signal: AbortSignal.timeout(zoneMs),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return failed;
    }
    const data = await response.json() as { trust_zone?: unknown; projects?: unknown; refused?: unknown };
    if (data.trust_zone !== id || !Array.isArray(data.projects)) return failed;
    // A zone from before 1.7.0 doesn't count that yet.
    const refused = (Array.isArray(data.refused) ? data.refused as Refused[] : [])
      .filter(r => typeof r?.agent_id === "string" && [r.since, r.last_at, r.count].every(Number.isSafeInteger));
    return { ...failed, projects: data.projects, refused };
  } catch {
    return failed;
  }
}

// Only plain ASCII, because other characters can turn into a normal letter here: the Kelvin sign becomes a k.
const address = (email?: string) => /^[!-~]+$/.exec(email?.trim() ?? "")?.[0].toLowerCase();

// Who has signed in, if that person is on the list. Whatever goes wrong here, the answer is "nobody".
async function findUser(access: NonNullable<Access>, env: Env) {
  try {
    const email = address((await access.getIdentity())?.email);
    const user = email ? (JSON.parse(env.USERS ?? "[]") as User[]).find(user => address(user.email) === email) : undefined;
    return user && Array.isArray(user.zones) ? user : undefined;
  } catch {
    return undefined;
  }
}

export async function serve(request: Request, env: Env, access: Access, page: string, load: typeof fetch = fetch) {
  // Cloudflare sets this only for a request that has passed the sign-in. Without it, nothing is answered,
  // also if somebody has forgotten to protect the Worker.
  if (!access) return text("Sign-in required.", 403);
  // A second lock: a mistake in the rule for the sign-in alone opens nothing.
  const user = await findUser(access, env);
  if (!user) return text("You're signed in, but this page isn't set up for you.", 403);
  if (request.method !== "GET") return text("Only GET.", 405, { allow: "GET" });
  const { pathname } = new URL(request.url);
  if (pathname === "/") {
    const nonce = crypto.randomUUID();
    return new Response(page.replaceAll("NONCE", nonce), { headers: {
      ...headers, "content-type": "text/html; charset=utf-8",
      "content-security-policy": `${nothing}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'`,
    } });
  }
  if (pathname !== "/data") return text("Not found.", 404);
  let zones: Zone[];
  try {
    // The other zones aren't even asked, so nothing of them can reach this person's browser.
    const allowed = (JSON.parse(env.ZONES ?? "[]") as Setting[]).filter(zone => user.zones.includes(zone.id));
    zones = await Promise.all(allowed.map(zone => readZone(zone, env, load)));
  } catch {
    // Settings that can't be read are the operator's to fix. The page then shows no zone, and never "nothing to do".
    zones = [];
  }
  return Response.json(view(zones, user.name, Date.now()), { headers: { ...headers, "content-security-policy": nothing } });
}
