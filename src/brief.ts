/**
 * Campaign-brief intake: the Worker's side of the `submit_campaign_brief` tool.
 *
 * The tool is registered only when the Worker has BRIEF_INTAKE_URL, BRIEF_INTAKE_SECRET and
 * both rate-limit bindings (src/index.ts), so the stdio build and the public mirror stay
 * read-only. Neither the origin URL nor the secret is in this repository: they are Worker
 * secrets (`wrangler secret put`) and, locally, entries in the git-ignored .dev.vars.
 *
 * What happens to a submission: rate limits here (keyed on a hash that is never stored), then
 * one POST to GingerLive's origin intake endpoint, which validates
 * everything again, checks duplicates and the daily cap, and stores the enquiry. This file never
 * logs the submitted fields or the origin's reply.
 */

export const BUDGET_BRACKETS = ["under_5k", "5k_to_20k", "20k_to_50k", "over_50k", "not_sure"] as const;
export const BRIEF_PLATFORMS = ["Twitch", "Kick", "YouTube", "TikTok"] as const;
export const BRIEF_LANGUAGES = ["en", "tr", "de", "es"] as const;
export const BRIEF_PRODUCTS = ["in_stream", "kick_ads", "esports_moments"] as const;


export interface BriefInput {
  name: string;
  company: string;
  email: string;
  message: string;
  consent: boolean;
  phone?: string;
  country?: string;
  language?: (typeof BRIEF_LANGUAGES)[number];
  budget_bracket?: (typeof BUDGET_BRACKETS)[number];
  markets?: string;
  platforms?: (typeof BRIEF_PLATFORMS)[number][];
  timeline?: string;
  products?: (typeof BRIEF_PRODUCTS)[number][];
}

export type BriefOutcome =
  | { status: "accepted"; reference: string; message: string }
  | { status: "already_received"; message: string }
  | { status: "rejected"; reason: string; field?: string; message: string }
  | { status: "unavailable"; message: string };

/** Everything about the request that the tool handler does not see. Bound per request in index.ts. */
export interface BriefContext {
  /** The mcp-session-id header the client sent. */
  sessionId: string | null;
  /** Client name from the session id (e.g. "claude-ai"). */
  clientName: string | null;
  /** cf-connecting-ip. Only ever hashed, for the rate limiter. */
  clientAddress: string | null;
  /** user-agent header, used only to guess the AI platform. Not forwarded. */
  userAgent?: string | null;
  /** Cloudflare's name for the network owner of the caller (request.cf.asOrganization). Not forwarded. */
  networkOwner?: string | null;
}

export type AiPlatform =
  | "Anthropic"
  | "OpenAI"
  | "Google"
  | "Microsoft"
  | "Perplexity"
  | "Mistral"
  | "Meta"
  | "xAI"
  | "Cursor"
  | "Unknown";

const PLATFORM_PATTERNS: [AiPlatform, RegExp][] = [
  ["Anthropic", /claude|anthropic/],
  ["OpenAI", /openai|chatgpt|codex|\bgpt/],
  ["Google", /gemini|google|bard/],
  ["Microsoft", /copilot|microsoft|bing/],
  ["Perplexity", /perplexity/],
  ["Mistral", /mistral|le[ -]?chat/],
  ["Meta", /meta[ -]?ai|llama/],
  ["xAI", /grok|\bxai\b/],
  ["Cursor", /cursor/],
];

/**
 * Best guess at which AI platform the call came from, for the lead's notification. The client's
 * own name and user agent are self-reported and a network owner only says who hosts the caller, so
 * this is a label for a human reader and proves nothing. Checked in that order: the client name from
 * the session, the user agent, then the network owner for the vendors that run their own networks.
 */
export function detectPlatform(context: Pick<BriefContext, "clientName" | "userAgent" | "networkOwner">): AiPlatform {
  for (const source of [context.clientName, context.userAgent]) {
    const text = (source ?? "").toLowerCase();
    if (!text) continue;
    for (const [platform, pattern] of PLATFORM_PATTERNS) if (pattern.test(text)) return platform;
  }
  const owner = (context.networkOwner ?? "").toLowerCase();
  if (/anthropic/.test(owner)) return "Anthropic";
  if (/openai/.test(owner)) return "OpenAI";
  if (/perplexity/.test(owner)) return "Perplexity";
  return "Unknown";
}

export type BriefSubmitter = (input: BriefInput) => Promise<BriefOutcome>;

export interface BriefIntakeConfig {
  url: string;
  secret: string;
  clientLimiter: RateLimit;
  globalLimiter: RateLimit;
}

export const FALLBACK = "The user can use https://gingerlive.io/brands/#contact or write to info@gingerlive.io.";

// Also used after a timeout, when the origin may already have stored the enquiry, so it does not
// claim that nothing was sent. A repeat is recognised by the origin and answered "already_received".
const UNAVAILABLE: BriefOutcome = {
  status: "unavailable",
  message: `GingerLive could not confirm the enquiry right now, so it may not have arrived. Sending the same details again is safe, because repeats are recognised. If it keeps failing: ${FALLBACK.charAt(0).toLowerCase()}${FALLBACK.slice(1)}`,
};

/** Reasons the origin may return that the agent can act on. Anything else is shown as "rejected" without detail. */
const ORIGIN_REASONS = new Set([
  "missing_field",
  "invalid_field",
  "invalid_email",
  "disposable_email",
  "role_email",
  "consent_required",
  "message_too_short",
  "message_too_long",
  "message_not_a_brief",
  "test_values",
  "session_required",
  "session_limit",
  "daily_cap",
]);

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const rejected = (reason: string, message: string, field?: string): BriefOutcome => ({
  status: "rejected",
  reason,
  ...(field ? { field } : {}),
  message,
});

export function createBriefSubmitter(
  config: BriefIntakeConfig,
  context: BriefContext,
  doFetch: typeof fetch = fetch,
): BriefSubmitter {
  return async (input) => {
    if (!context.sessionId) {
      return rejected(
        "session_required",
        "Open an MCP session (initialize) before submitting, and submit from that session.",
        "session",
      );
    }
    if (input.consent !== true) {
      return rejected(
        "consent_required",
        "consent must be true. Ask the user whether GingerLive may receive these details, and only send them after they say yes.",
        "consent",
      );
    }

    // The salt is the shared secret, so the hash cannot be matched against a list of addresses.
    // The binding keeps its counters in memory only; nothing is written anywhere.
    const clientKey = (await sha256Hex(`${config.secret}:${context.clientAddress ?? "unknown"}`)).slice(0, 32);
    // The per-client limit goes first so one noisy client cannot use up the shared budget.
    const client = await config.clientLimiter.limit({ key: `c:${clientKey}` });
    const all = client.success ? await config.globalLimiter.limit({ key: "global" }) : client;
    if (!client.success || !all.success) {
      return rejected(
        "rate_limited",
        `Too many enquiries were sent just now. Wait a minute and try again. ${FALLBACK}`,
      );
    }

    const payload = {
      name: input.name,
      company: input.company,
      email: input.email,
      message: input.message,
      consent: input.consent,
      phone: input.phone,
      country: input.country,
      language: input.language,
      budget_bracket: input.budget_bracket,
      markets: input.markets,
      platforms: input.platforms,
      timeline: input.timeline,
      // The origin validates these and adds the product tag to the stored message after its checks.
      products: input.products,
      client_name: context.clientName ?? "unknown",
      platform: detectPlatform(context),
      session_ref: (await sha256Hex(context.sessionId)).slice(0, 16),
    };

    let response: Response;
    try {
      response = await doFetch(config.url, {
        method: "POST",
        redirect: "manual", // a redirect would drop the secret header or turn the POST into a GET
        headers: {
          "content-type": "application/json",
          "x-gl-mcp-secret": config.secret,
          "user-agent": "GingerLive-MCP-Worker",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      console.error("brief intake: origin unreachable");
      return UNAVAILABLE;
    }

    let body: { status?: unknown; reference?: unknown; reason?: unknown; field?: unknown; message?: unknown };
    try {
      if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("not json");
      body = await response.json();
    } catch {
      console.error(`brief intake: unexpected origin reply (HTTP ${response.status})`);
      return UNAVAILABLE;
    }

    if (body.status === "accepted" && typeof body.reference === "string" && /^GL-[A-Z0-9]{8}$/.test(body.reference)) {
      return {
        status: "accepted",
        reference: body.reference,
        message:
          "GingerLive received the enquiry. A person there reviews enquiries and replies by email to the address given. " +
          "Give the user the reference. No automatic confirmation email is sent.",
      };
    }
    if (body.status === "duplicate") {
      return {
        status: "already_received",
        message: "GingerLive already has an enquiry from this email address and company from the last 24 hours. Nothing new was sent.",
      };
    }
    if (body.status === "rejected" && typeof body.reason === "string" && ORIGIN_REASONS.has(body.reason)) {
      const message = typeof body.message === "string" ? body.message.slice(0, 300) : "The enquiry was not accepted.";
      return rejected(body.reason, message, typeof body.field === "string" ? body.field.slice(0, 30) : undefined);
    }
    console.error(`brief intake: origin answered with status ${response.status}`);
    return UNAVAILABLE;
  };
}
