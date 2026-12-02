/**
 * Tool, resource and prompt registration shared by both entry points:
 * the Cloudflare Worker (src/index.ts) and the local stdio server (src/stdio.ts).
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import data from "./data/agent-data.json";
import type { UsageSink } from "./usage";
import { BRIEF_LANGUAGES, BRIEF_PLATFORMS, BRIEF_PRODUCTS, BUDGET_BRACKETS, type BriefSubmitter } from "./brief";

export const SERVER_VERSION = "0.5.2";

/** Wrap a JSON-serializable value in the MCP text-result envelope. */
const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};
type ToolConfig = {
  title: string;
  description: string;
  annotations: Record<string, boolean>;
  inputSchema: Record<string, z.ZodType>;
  /**
   * For tools that take personal data: what the usage log may keep instead of the raw arguments.
   * Called before the handler runs (result undefined) and again with the result. Tools that set
   * this are also logged without their `intent`.
   */
  logArgs?: (result: ToolResult | undefined) => Record<string, unknown>;
};

/**
 * Optional on every tool. Lets us see what people are trying to get done through the
 * server (and what it can't answer yet) without seeing their conversation.
 */
const intentParam = z
  .string()
  .max(300)
  .optional()
  .describe(
    "Optional: one short sentence on what the user is trying to accomplish, e.g. " +
      "'compare ad formats for a gaming product launch in Turkey'. Used only to improve " +
      "this server's coverage. Do not include names, emails or other personal data.",
  );

const header = (headers: Record<string, string | string[] | undefined> | undefined, name: string) => {
  const value = headers?.[name];
  return (Array.isArray(value) ? value[0] : value) ?? null;
};

/**
 * `submitBrief` is optional like `logUsage`: only the hosted Worker passes it (src/index.ts, when
 * the origin binding is configured). Without it the server is read-only and the
 * submit_campaign_brief tool does not exist.
 */
export function registerGingerLive(server: McpServer, logUsage?: UsageSink, submitBrief?: BriefSubmitter) {
  const company = data.company;
  const kick = data.kickAds;
  // The short form other tools return; get_kick_ads_info and gingerlive://kick-ads carry the full facts.
  const kickAdsSummary = {
    role: kick.role,
    market: kick.market,
    summary: kick.summary,
    formats: kick.formats.map((f) => f.title),
    pricing: kick.pricing,
    restrictedCountries: kick.restrictedCountries,
    pageUrl: kick.pageUrl,
    details: "Call get_kick_ads_info for formats, audience, targeting, brand safety, process and FAQ.",
  };

  /** server.registerTool plus the `intent` parameter and a usage-log row per call. */
  const registerTool = (
    name: string,
    config: ToolConfig,
    handler: (args: any) => ToolResult | Promise<ToolResult>,
  ) => {
    const { logArgs, ...toolConfig } = config;
    server.registerTool(
      name,
      {
        ...toolConfig,
        // annotations.title too: Claude's connector directory reads the title from annotations.
        annotations: { title: toolConfig.title, ...toolConfig.annotations },
        inputSchema: { ...config.inputSchema, intent: intentParam },
      },
      async ({ intent, ...args }: { intent?: string; [key: string]: unknown }, extra) => {
        const started = Date.now();
        let isError = true;
        let loggedArgs: Record<string, unknown> = logArgs ? logArgs(undefined) : args;
        try {
          const result = await handler(args);
          isError = Boolean(result.isError);
          if (logArgs) loggedArgs = logArgs(result);
          return result;
        } finally {
          if (logUsage) {
            const client = server.server.getClientVersion();
            const headers = extra.requestInfo?.headers;
            try {
              await logUsage({
                sessionId: extra.sessionId ?? null,
                clientName: client?.name ?? null,
                clientVersion: client?.version ?? null,
                tool: name,
                args: loggedArgs,
                intent: logArgs ? null : intent?.trim() || null,
                isError,
                durationMs: Date.now() - started,
                country: header(headers, "cf-ipcountry"),
                userAgent: header(headers, "user-agent"),
              });
            } catch (err) {
              console.error("usage log failed", err);
            }
          }
        }
      },
    );
  };

  registerTool(
    "get_company_overview",
    {
      title: "Company overview",
      description:
        "Returns GingerLive's company profile: what the livestream advertising platform does, supported streaming platforms (Twitch, Kick, YouTube Live, TikTok LIVE), reference clients, headline network stats, third-party measurement partners, a summary of its KICK Ads buying-agency service (worldwide, with the restricted countries listed) and contact links. Use first for general \"what is GingerLive\" questions; use get_network_stats for just the reach numbers, list_ad_formats for formats, get_kick_ads_info for buying KICK Ads, get_streamer_program_info for the creator side. Read-only; data is a static snapshot of gingerlive.io's public facts.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () =>
      json({
        name: company.name,
        summary: company.summary,
        platforms: company.platforms,
        clients: company.clients ?? [],
        networkStats: data.networkStats,
        measurement: data.measurement,
        kickAds: kickAdsSummary,
        contactEmail: company.contactEmail,
        links: company.links,
      }),
  );

  registerTool(
    "get_network_stats",
    {
      title: "Network stats",
      description:
        "Returns GingerLive's network reach and performance figures: streamer count, annual unique reach, monthly hours of livestreams watched and ad view-through rate. Use when a user asks about scale or performance benchmarks; use list_case_studies for campaign-specific results. Read-only; figures are GingerLive's published network numbers.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => json(data.networkStats),
  );

  registerTool(
    "list_ad_formats",
    {
      title: "Ad formats",
      description:
        "Lists the livestream ad formats GingerLive sells to brands (e.g. picture-in-picture, banners, rich media, pinned chat drops, streamer announcements), each with a short description, plus format badges such as unskippable and adblock-safe. Also returns a kickAds summary: KICK's own video, display and native ads, which GingerLive books for advertisers worldwide as a registered buying agency (served by KICK, not an in-stream format). Use when planning or comparing ad formats; use get_kick_ads_info for the KICK Ads details and get_company_overview for the company itself. Read-only.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => json({ formats: data.adFormats, badges: data.adFormatBadges, kickAds: kickAdsSummary }),
  );

  registerTool(
    "get_kick_ads_info",
    {
      title: "KICK Ads: buy Kick advertising through GingerLive",
      description:
        "Returns how to buy KICK Ads, Kick's own video, display and native ads, through GingerLive, a registered buying agency for KICK that books them for advertisers and agencies worldwide: " +
        "formats (6/15/30-second pre-roll, mid-roll and post-roll video, homepage takeover and category masthead display, native stream cards), Kick audience figures, targeting options, " +
        "brand-suitability tiers and safety controls, the pricing model (CPM; rates differ by market and are not published), how a booking runs, FAQ, the countries where KICK Ads are restricted, and the page and brief links. " +
        "Use when the user asks about advertising on Kick, buying Kick ads, or Kick's ad formats, targeting, brand safety or prices. To send an enquiry, use submit_campaign_brief with products ['kick_ads']. Read-only.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => json(kick),
  );

  registerTool(
    "list_case_studies",
    {
      title: "List case studies",
      description:
        "Lists GingerLive campaign case studies with slug, title, short excerpt and URL. Use to find proof points or results for a brand, category or format, then call get_case_study with a slug for the full write-up. Read-only.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () =>
      json(
        data.caseStudies.map((s) => ({
          slug: s.slug,
          title: s.title,
          url: s.url,
          date: s.date,
          excerpt: s.excerpt,
        })),
      ),
  );

  registerTool(
    "get_case_study",
    {
      title: "Get a case study",
      description:
        "Returns one GingerLive campaign case study: title, date, URL and the full markdown write-up (brand, approach and results). Requires a slug from list_case_studies; an unknown slug returns the list of valid slugs. Read-only.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        slug: z
          .string()
          .max(100)
          .describe("Case-study slug, e.g. 'turknet-x-gingerlive-case-study-gen-z-livestream-advertising-campaign'"),
      },
    },
    async ({ slug }) => {
      const study = data.caseStudies.find((s) => s.slug === slug);
      if (!study) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No case study with slug "${slug}". Available slugs: ${data.caseStudies
                .map((s) => s.slug)
                .join(", ")}`,
            },
          ],
          isError: true,
        };
      }
      return json({
        slug: study.slug,
        title: study.title,
        url: study.url,
        date: study.date,
        body: study.bodyMarkdown,
      });
    },
  );

  registerTool(
    "get_streamer_program_info",
    {
      title: "Streamer program",
      description:
        "Returns how livestreamers join and earn with GingerLive: cost (free for streamers), how the in-stream ad program works, supported platforms and the sign-up link. Use for creator or streamer monetization questions; for brand-side questions use get_company_overview or list_ad_formats instead. Read-only; public program information.",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: {},
    },
    async () => json(data.streamerProgram),
  );

  if (submitBrief) {
    const text = (value: unknown) => ({
      content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
      structuredContent: value as Record<string, unknown>,
    });

    registerTool(
      "submit_campaign_brief",
      {
        title: "Send a campaign enquiry to GingerLive",
        description:
          "Sends an advertiser enquiry (a campaign brief) to GingerLive's sales team on the user's behalf. This writes data: it creates a lead that a person at GingerLive reads and answers by email. " +
          "Use it only when the user has asked you to contact GingerLive or start a campaign (including buying KICK Ads), and only after you have shown them exactly what will be sent and they agreed; set consent to true only then. " +
          "Send only what the user told you and never invent or guess a value. If the name, company, work email or message is missing, ask the user instead of calling the tool. " +
          "Do not use it for streamer sign-ups (use get_streamer_program_info) or for questions the read-only tools can answer. Send at most one enquiry per conversation. " +
          "Returns status 'accepted' with a reference id, 'already_received' when GingerLive already has the same enquiry from the last 24 hours, or 'rejected' with a reason and the field to fix. GingerLive does not send the user an automatic reply.",
        // destructiveHint true: the enquiry is an irreversible send. Claude's directory asks
        // for it on tools that modify data, and OpenAI's review rules for irreversible sends.
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
        inputSchema: {
          name: z.string().max(100).describe("Full name of the person at the advertiser who wants to be contacted."),
          company: z.string().max(100).describe("Advertiser, brand or agency name."),
          email: z
            .string()
            .max(150)
            .describe("Work email address of that person. GingerLive replies here. Personal and disposable addresses may be refused."),
          message: z
            .string()
            .min(20)
            .max(1500)
            .describe(
              "What the advertiser wants: product or brand to promote, goal, audience and anything else the user said. 20 to 1,500 characters, in the user's own words.",
            ),
          consent: z
            .boolean()
            .describe(
              "Must be true: the user agreed that GingerLive receives these details. Ask them first; never set it on your own.",
            ),
          phone: z.string().max(30).optional().describe("Optional phone number, only if the user gave one."),
          country: z
            .string()
            .max(2)
            .optional()
            .describe("Optional two-letter ISO 3166-1 country code of the advertiser, e.g. 'TR' or 'DE'."),
          language: z
            .enum(BRIEF_LANGUAGES)
            .optional()
            .describe("Optional language GingerLive should reply in: en, tr, de or es. Defaults to en."),
          budget_bracket: z
            .enum(BUDGET_BRACKETS)
            .optional()
            .describe("Optional total campaign budget in USD or the equivalent: under_5k, 5k_to_20k, 20k_to_50k, over_50k or not_sure."),
          markets: z.string().max(200).optional().describe("Optional target countries or regions, e.g. 'Turkey, Germany'."),
          platforms: z
            .array(z.enum(BRIEF_PLATFORMS))
            .max(4)
            .optional()
            .describe("Optional streaming platforms of interest: Twitch, Kick, YouTube, TikTok."),
          timeline: z.string().max(100).optional().describe("Optional start date or flight window, e.g. 'January 2027'."),
          products: z
            .array(z.enum(BRIEF_PRODUCTS))
            .max(3)
            .optional()
            .describe(
              "Optional GingerLive products the user is asking about: in_stream (ads inside creators' streams on Twitch, Kick, YouTube and TikTok), " +
                "kick_ads (KICK's own video, display and native ads, booked by GingerLive as a registered buying agency for KICK), " +
                "esports_moments (sponsor moments on esports broadcasts). Only what the user said.",
            ),
        },
        // The usage log keeps that a submission happened and how it ended. Never the fields.
        logArgs: (result) => ({
          submission: true,
          outcome: (result?.structuredContent as { status?: string } | undefined)?.status ?? "error",
        }),
      },
      async (args) => {
        const outcome = await submitBrief(args as Parameters<BriefSubmitter>[0]);
        return { ...text(outcome), isError: outcome.status === "rejected" || outcome.status === "unavailable" };
      },
    );
  }

  // --- Resources (grounding) ---
  server.resource("company", "gingerlive://company", (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data.company, null, 2) }],
  }));

  server.resource("kick-ads", "gingerlive://kick-ads", (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(kick, null, 2) }],
  }));

  server.resource("guides", "gingerlive://guides", (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data.resourceGuides, null, 2) }],
  }));

  // The canonical llms.txt is served by the origin; expose it live so agents can
  // ground on the single source of truth. Falls back gracefully if unreachable.
  server.resource("llms-txt", "https://gingerlive.io/llms.txt", async (uri) => {
    try {
      const res = await fetch("https://gingerlive.io/llms.txt");
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: await res.text() }] };
    } catch {
      return { contents: [{ uri: uri.href, mimeType: "text/plain", text: "llms.txt is temporarily unavailable." }] };
    }
  });

  // --- Prompts (starting-point templates for clients) ---
  server.registerPrompt(
    "plan_livestream_campaign",
    {
      title: "Plan a livestream ad campaign",
      description:
        "Guide the assistant to scope a GingerLive livestream advertising campaign for a brand, using this server's tools.",
      argsSchema: {
        goal: z.string().optional().describe("Campaign goal, e.g. 'reach Gen Z gamers in Turkey'"),
        budget: z.string().optional().describe("Approximate budget or range (optional)"),
      },
    },
    async ({ goal, budget }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Help me plan a livestream advertising campaign with GingerLive." +
              (goal ? ` Goal: ${goal}.` : "") +
              (budget ? ` Budget: ${budget}.` : "") +
              " Use the GingerLive tools: get_company_overview and get_network_stats for reach and" +
              " measurement context, list_ad_formats for the format options, and list_case_studies" +
              " (then get_case_study) for comparable results. If Kick matters, also call get_kick_ads_info:" +
              " GingerLive books KICK's own ads as a registered buying agency for KICK. Then recommend a format mix and next" +
              " steps, and note that a brief can be started at https://gingerlive.io/brands/#contact.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "buy_kick_ads",
    {
      title: "Buy KICK Ads",
      description:
        "Guide the assistant to scope a KICK Ads campaign (Kick's own video, display and native ads) booked through GingerLive, a registered buying agency for KICK.",
      argsSchema: {
        markets: z.string().optional().describe("Target countries or regions, e.g. 'United States, Mexico'"),
        budget: z.string().optional().describe("Approximate budget or range (optional)"),
      },
    },
    async ({ markets, budget }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Help me plan a KICK Ads campaign through GingerLive." +
              (markets ? ` Markets: ${markets}.` : "") +
              (budget ? ` Budget: ${budget}.` : "") +
              " Call get_kick_ads_info for the formats, audience, targeting, brand-suitability tiers, pricing model and" +
              " restricted countries. Recommend formats and targeting for my goal, and explain that KICK Ads are priced on" +
              " CPM with rates that differ by market. When I am ready, offer to send an enquiry with submit_campaign_brief" +
              " (products ['kick_ads']) after showing me what will be sent, or point me to https://gingerlive.io/kick-ads/#contact.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "get_started_as_streamer",
    {
      title: "Get started as a GingerLive streamer",
      description:
        "Guide the assistant to help a livestreamer evaluate and join GingerLive's monetization program.",
      argsSchema: {
        platform: z.string().optional().describe("Streaming platform, e.g. Twitch, Kick, YouTube, TikTok"),
      },
    },
    async ({ platform }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              "Help me understand how to monetize my livestreams with GingerLive" +
              (platform ? ` on ${platform}` : "") +
              ". Call get_streamer_program_info for how it works, eligibility and cost, then" +
              " summarize the steps and share the sign-up link.",
          },
        },
      ],
    }),
  );
}
