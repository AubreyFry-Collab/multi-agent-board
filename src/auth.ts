import { AGENT_IDS, isBot, type Bot } from "./rules.mjs";

export type AgentId = typeof AGENT_IDS[number] | Bot;
// The viewer is optional. It can only read the zone's overview.
const identities = [...AGENT_IDS, "admin", "poller", "viewer"] as const;
export type Identity = typeof identities[number] | Bot;
export type Secrets = Partial<Record<`TOKEN_${string}`, string>>;

export function isAgent(identity: Identity): identity is AgentId {
  return (AGENT_IDS as readonly string[]).includes(identity) || isBot(identity);
}

async function digest(token: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
}

// Reuse only completed digests of configured credentials, never a caller's
// bearer or a pending Promise from another request. Check for rotation even
// if the runtime reuses the same environment object.
const configuredHashes = new WeakMap<Secrets, { tokens: string[]; hashes: Uint8Array[] }>();
async function tokenHashes(env: Secrets, tokens: string[]) {
  const cached = configuredHashes.get(env);
  if (cached && tokens.length === cached.tokens.length && tokens.every((t, i) => t === cached.tokens[i])) {
    return cached.hashes;
  }
  const hashes = await Promise.all(tokens.map(digest));
  configuredHashes.set(env, { tokens, hashes });
  return hashes;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function bearerToken(req: Request) {
  const token = /^Bearer +([!-~]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  return token?.includes(",") ? undefined : token;
}

export async function authenticate(bearer: string | undefined, env: Secrets): Promise<Identity | Response> {
  let invalid = false;
  const bots = Object.keys(env).map(key => /^TOKEN_([A-Z0-9]+)$/.exec(key)?.[1]?.toLowerCase()).filter(isBot);
  const configured = [...identities, ...bots].flatMap(id => {
    const token = env[`TOKEN_${id.toUpperCase()}`];
    if (!token) return [];
    // A token with any whitespace, a comma, or a non-printable character can never match a bearer credential.
    if (!/^[!-~]+$/.test(token) || token.includes(",")) {
      // A bot's locks out only this bot.
      if (isBot(id)) return [];
      invalid = true;
    }
    return token.trim() ? [{ id, token }] : [];
  });
  const ids = configured.map(c => c.id);
  invalid ||= !ids.includes("admin") || !ids.includes("poller") || !ids.some(isAgent);
  const [candidate, hashes] = await Promise.all([
    bearer ? digest(bearer) : undefined, tokenHashes(env, configured.map(c => c.token)),
  ]);

  // Always check every digest, including pairs of configured credentials.
  let identity: Identity | undefined;
  for (const [i, hash] of hashes.entries()) {
    if (candidate && equal(hash, candidate)) identity = ids[i];
    for (let j = 0; j < i; j++) {
      if (equal(hash, hashes[j]!)) invalid = true;
    }
  }
  if (invalid) return Response.json({ error: "auth_misconfigured" }, { status: 503 });
  return identity ?? Response.json({ error: "unauthorized" }, {
    status: 401, headers: { "www-authenticate": "Bearer" },
  });
}
