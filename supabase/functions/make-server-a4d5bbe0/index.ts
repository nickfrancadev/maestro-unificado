import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { logger } from "npm:hono/logger";
import { createClient } from "npm:@supabase/supabase-js@2";
import { Resvg, initWasm } from "npm:@resvg/resvg-wasm@2.6.2";
import * as kv from "./kv_store.ts";
import {
  decideTokenAction,
  mergeRefreshedTokens,
  isRefreshLocked,
} from "./tokenLifecycle.ts";
import {
  buildOverlaySvg,
  AD_FORMAT_SIZE,
  type AdFormat,
  type SvgTextLayer,
  type SvgLogoLayer,
  type SvgLogoPair,
} from "./overlaySvg.ts";
import {
  copyProblems,
  cleanModelText,
  impliesPartnership,
  sanitizeBrandBrief,
  sanitizeBrandVoice,
  joinPt,
  imageDimensions,
  needsImageNormalization,
  LINKEDIN_HEADLINE_MAX,
  LINKEDIN_INTRO_MAX,
} from "./aiGuards.ts";
import {
  validateUpdateRequest,
  buildCampaignPatch,
  buildGroupPatch,
  liveCampaignProblem,
  todayIso,
  type UpdateRequest,
  type CampaignUpdateInput,
  type GroupUpdateInput,
  type CampaignProblems,
} from "./campaignEditGuards.ts";
import { registerBrandBookRoute, geminiPdfRequestBody } from "./brandBook.ts";
import {
  CREATIVE_BUCKET,
  SIGNED_URL_TTL_SECONDS,
  storagePathFromUrl,
  isSafeStoragePath,
} from "./creativeStorage.ts";
import {
  toUrn,
  urnId,
  resolveCampaignGroupUrn,
  effectiveCampaignStatus,
  withDefaultLocation,
  audienceProblem,
  budgetDateProblem,
  creativeProblems,
  creativeMessage,
} from "./publishRules.ts";
import { objectiveFor, resolveCostType, copyObjectiveBlock } from "./objectives.ts";
import { analyticsWindowStart } from "./analyticsRange.ts";
import { checkRateLimit, rateLimitConfigFrom, rateLimitKey, rateLimitMessage } from "./aiRateLimit.ts";
import { fetchWithRetry as fetchWithRetryPure, translateLinkedInError, RECONNECT_MESSAGE } from "./linkedinHttp.ts";

const RESVG_WASM_URL = "https://unpkg.com/@resvg/resvg-wasm@2.6.2/index_bg.wasm";

// Supabase client for Storage operations
const supabaseAdmin = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);
const LOGO_DEV_KEY = Deno.env.get("LOGO_DEV_PUBLIC_KEY") ?? "pk_MnyWFrunT_GidypWnkvVJg";

const app = new Hono();

// Enable logger
app.use('*', logger((msg: string, ...rest: string[]) => { console.log(msg, ...rest); }));

// Enable CORS for all routes and methods
app.use(
  "/*",
  cors({
    origin: "*",
    allowHeaders: ["Content-Type", "Authorization", "x-maestro-company-id", "x-maestro-user-id"],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    exposeHeaders: ["Content-Length", "Retry-After", "X-RateLimit-Remaining"],
    maxAge: 600,
  }),
);

// Limite de uso da IA por empresa e usuário (F085) nas rotas que custam.
// A identificação vem dos cabeçalhos que o app manda; autenticação de verdade
// é decisão à parte e não muda esta regra.
const AI_LIMITED_ROUTES = new Set([
  "/make-server-a4d5bbe0/ai/brand-brief",
  "/make-server-a4d5bbe0/ai/extract-brand-voice",
  "/make-server-a4d5bbe0/ai/generate-copy",
  "/make-server-a4d5bbe0/ai/generate-base-image",
]);
const AI_RATE_LIMIT = rateLimitConfigFrom({
  max: Deno.env.get("AI_RATE_LIMIT_MAX"),
  windowMin: Deno.env.get("AI_RATE_LIMIT_WINDOW_MIN"),
});
app.use("/make-server-a4d5bbe0/ai/*", async (c, next) => {
  if (c.req.method !== "POST" || !AI_LIMITED_ROUTES.has(c.req.path)) return next();
  const key = rateLimitKey(c.req.header("x-maestro-company-id"), c.req.header("x-maestro-user-id"));
  const now = Date.now();
  try {
    const decision = checkRateLimit(await kv.get(key), now, AI_RATE_LIMIT);
    if (!decision.allowed) {
      c.header("Retry-After", String(decision.retryAfterSeconds));
      return c.json({
        error: rateLimitMessage(decision.retryAfterSeconds, now, AI_RATE_LIMIT),
        retry_after_seconds: decision.retryAfterSeconds,
      }, 429);
    }
    await kv.set(key, decision.timestamps);
    c.header("X-RateLimit-Remaining", String(decision.remaining));
  } catch (err: any) {
    // Contador indisponível não derruba a IA.
    console.log(`[AI Rate Limit] contador indisponível: ${err.message}`);
  }
  return next();
});

// Health check endpoint
app.get("/make-server-a4d5bbe0/health", (c) => {
  return c.json({ status: "ok" });
});

// ================================================
// Logo Proxy — bypasses CORS by fetching server-side
// ================================================
app.get("/make-server-a4d5bbe0/logo-proxy", async (c) => {
  const domain = c.req.query("domain") || "";
  if (!domain) {
    return c.json({ error: "domain param required" }, 400);
  }
  // Cada provedor no seu próprio try: uma falha de REDE (DNS morto, timeout)
  // lança em vez de responder não-ok, e um catch único em volta da cadeia
  // inteira encerrava tudo com 500 sem nunca tentar o fallback — foi
  // exatamente o que aconteceu quando a Clearbit desligou a Logo API (o
  // domínio saiu do DNS e TODO logo passou a falhar). A Clearbit saiu da
  // cadeia por isso; logo.dev entra primeiro por ser o provedor que o resto
  // do servidor já usa, com o favicon do Google como último recurso.
  const providers = [
    `https://img.logo.dev/${encodeURIComponent(domain)}?token=${LOGO_DEV_KEY}`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`,
  ];
  for (const url of providers) {
    try {
      const res = await fetch(url, { redirect: "follow" });
      if (res.ok && res.headers.get("content-type")?.startsWith("image")) {
        const body = await res.arrayBuffer();
        return new Response(body, {
          headers: {
            "Content-Type": res.headers.get("content-type") || "image/png",
            "Cache-Control": "public, max-age=86400",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
    } catch (e) {
      console.log(`[logo-proxy] provedor falhou (${url.split("/")[2]}):`, (e as Error)?.message);
    }
  }
  return new Response(null, { status: 404 });
});

// ================================================
// LinkedIn OAuth — Gera URL de autorização
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/auth-url", async (c) => {
  try {
    const clientId = Deno.env.get("LINKEDIN_CLIENT_ID");
    if (!clientId) {
      return c.json({ error: "LINKEDIN_CLIENT_ID não configurado no servidor" }, 500);
    }

    const { redirect_uri, state } = await c.req.json();
    const scopes = "r_ads r_ads_reporting rw_ads r_organization_social";

    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect_uri || "",
      scope: scopes,
      state: state || crypto.randomUUID(),
    });

    const authUrl = `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
    return c.json({ auth_url: authUrl, state: params.get("state") });
  } catch (err: any) {
    console.log("[LinkedIn Auth URL] Erro:", err.message);
    return c.json({ error: `Erro ao gerar auth URL: ${err.message}` }, 500);
  }
});

// ================================================
// LinkedIn — Renovação automática do access_token
// ================================================

// Troca o refresh_token por um access_token novo. Só é chamada quando
// decideTokenAction pediu 'refresh', ou seja, já sabemos que há refresh_token.
async function refreshLinkedInToken(integration: any, nowMs: number) {
  const clientId = Deno.env.get("LINKEDIN_CLIENT_ID");
  const clientSecret = Deno.env.get("LINKEDIN_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    throw new Error("LINKEDIN_CLIENT_ID/LINKEDIN_CLIENT_SECRET não configurados");
  }

  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: integration.refresh_token,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });

  if (!res.ok) {
    throw new Error(`LinkedIn refresh ${res.status}: ${await res.text()}`);
  }

  return mergeRefreshedTokens(integration, await res.json(), nowMs);
}

// Ponto único de leitura da integração para quem vai chamar a API do LinkedIn.
// Renova o token sozinho quando ele entra na margem de expiração, então
// nenhuma rota precisa saber que renovação existe.
//
// Nunca lança: em qualquer falha devolve a integração como está e deixa quem
// chamou aplicar o próprio tratamento de 401. Um token perto de vencer ainda
// é um token válido — derrubar o request aqui seria pior que tentar usá-lo.
async function getLinkedInIntegration(): Promise<any> {
  // Leitura crua de propósito: este é o único ponto que fala direto com o KV.
  const integration = await kv.get("linkedin:integration");
  const now = Date.now();

  if (decideTokenAction(integration, now).action !== "refresh") {
    return integration;
  }

  // Requisições paralelas (typeahead + audience count + analytics saem juntas)
  // não podem disparar várias trocas do mesmo refresh_token: ele pode ser de
  // uso único. Quem perde a corrida usa o token atual, que ainda vale.
  const lock = await kv.get("linkedin:refresh_lock");
  if (isRefreshLocked(lock?.locked_at_ms, now)) {
    return integration;
  }
  await kv.set("linkedin:refresh_lock", { locked_at_ms: now });

  try {
    const renovada = await refreshLinkedInToken(integration, now);
    await kv.set("linkedin:integration", renovada);
    console.log("[LinkedIn Refresh] Token renovado; expira em", renovada.expires_at);
    return renovada;
  } catch (err: any) {
    console.log("[LinkedIn Refresh] Falhou:", err.message);
    // Registra a falha para o /status pedir reconexão, mas devolve a
    // integração atual: se o token ainda não venceu, as chamadas seguem.
    await kv.set("linkedin:integration", {
      ...integration,
      refresh_error: err.message,
      refresh_failed_at: new Date(now).toISOString(),
    });
    return integration;
  } finally {
    await kv.del("linkedin:refresh_lock");
  }
}

// ================================================
// LinkedIn OAuth — Troca code por access_token
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/oauth-callback", async (c) => {
  try {
    const clientId = Deno.env.get("LINKEDIN_CLIENT_ID");
    const clientSecret = Deno.env.get("LINKEDIN_CLIENT_SECRET");

    if (!clientId || !clientSecret) {
      return c.json({ error: "LinkedIn credentials não configuradas no servidor (CLIENT_ID ou CLIENT_SECRET)" }, 500);
    }

    const { code, redirect_uri } = await c.req.json();
    if (!code) {
      return c.json({ error: "Authorization code é obrigatório" }, 400);
    }

    // Exchange code for token
    const tokenResponse = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect_uri || "",
        client_id: clientId,
        client_secret: clientSecret,
      }),
    });

    if (!tokenResponse.ok) {
      const errText = await tokenResponse.text();
      console.log("[LinkedIn OAuth] Token exchange failed:", errText);
      return c.json({ error: `LinkedIn token exchange falhou: ${errText}` }, tokenResponse.status);
    }

    const tokenData = await tokenResponse.json();

    // Persist token in KV
    const integrationData = {
      provider: "linkedin",
      status: "connected",
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || null,
      expires_at: tokenData.expires_in
        ? new Date(Date.now() + tokenData.expires_in * 1000).toISOString()
        : null,
      // Prazo do próprio refresh_token (~365 dias). Quando ele vence não há
      // renovação possível e a reconexão passa a ser manual — guardar a data
      // permite avisar antes, em vez de descobrir pela integração caindo.
      refresh_token_expires_at: tokenData.refresh_token_expires_in
        ? new Date(Date.now() + tokenData.refresh_token_expires_in * 1000).toISOString()
        : null,
      scopes: tokenData.scope?.split(",") || [],
      connected_at: new Date().toISOString(),
    };
    await kv.set("linkedin:integration", integrationData);

    return c.json({
      access_token: tokenData.access_token,
      refresh_token: tokenData.refresh_token || null,
      expires_in: tokenData.expires_in,
    });
  } catch (err: any) {
    console.log("[LinkedIn OAuth Callback] Erro:", err.message);
    return c.json({ error: `Erro no OAuth callback: ${err.message}` }, 500);
  }
});

// ================================================
// LinkedIn — Status da integração
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/status", async (c) => {
  try {
    const data = await kv.get("linkedin:integration");
    if (!data) {
      return c.json({ status: "disconnected", provider: "linkedin" });
    }
    // Leitura sem efeito colateral: o /status não renova nada. A renovação
    // acontece nas rotas que de fato usam o token.
    const decisao = decideTokenAction(data, Date.now());

    // Don't leak tokens to frontend
    return c.json({
      status: data.status,
      provider: "linkedin",
      connected_at: data.connected_at,
      expires_at: data.expires_at,
      scopes: data.scopes,
      account_name: data.account_name || null,
      account_id: data.account_id || null,
      selected_ad_account_id: data.selected_ad_account_id || null,
      selected_ad_account_name: data.selected_ad_account_name || null,
      selected_ad_account_currency: data.selected_ad_account_currency || null,

      // Diagnóstico do ciclo de vida do token — booleano, nunca o token em si.
      // `has_refresh_token: false` significa que o LinkedIn não emitiu
      // refresh_token para este app: a reconexão só pode ser manual.
      has_refresh_token: Boolean(data.refresh_token),
      refresh_token_expires_at: data.refresh_token_expires_at || null,
      needs_reconnect: decisao.action === "reconnect",
      reconnect_reason: decisao.action === "reconnect" ? decisao.reason : null,
      last_refresh_error: data.refresh_error || null,
      refreshed_at: data.refreshed_at || null,
    });
  } catch (err: any) {
    console.log("[LinkedIn Status] Erro:", err.message);
    return c.json({ status: "error", error: err.message });
  }
});

// ================================================
// LinkedIn — Desconectar
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/disconnect", async (c) => {
  try {
    await kv.del("linkedin:integration");
    await kv.del("linkedin:ad_accounts");
    return c.json({ success: true });
  } catch (err: any) {
    console.log("[LinkedIn Disconnect] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================
// LinkedIn — Selecionar Ad Account
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/select-ad-account", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const { ad_account_id, ad_account_name, ad_account_currency } = await c.req.json();
    if (!ad_account_id || !ad_account_name) {
      return c.json({ error: "ad_account_id e ad_account_name são obrigatórios" }, 400);
    }

    // Update integration data with selected account
    const updatedIntegration = {
      ...integration,
      selected_ad_account_id: ad_account_id,
      selected_ad_account_name: ad_account_name,
      selected_ad_account_currency: ad_account_currency || null,
    };
    await kv.set("linkedin:integration", updatedIntegration);

    return c.json({ success: true });
  } catch (err: any) {
    console.log("[LinkedIn Select Ad Account] Erro:", err.message);
    return c.json({ error: "Não foi possível selecionar a conta de anúncios. Tente de novo." }, 500);
  }
});

// ================================================
// LinkedIn — Listar Ad Accounts
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/ad-accounts", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    // Try cached first
    const cached = await kv.get("linkedin:ad_accounts");
    if (cached && Array.isArray(cached) && cached.length > 0) {
      return c.json({ accounts: cached });
    }

    // Fetch from LinkedIn API
    const response = await fetch(
      "https://api.linkedin.com/v2/adAccountsV2?q=search&search=(type:(values:List(BUSINESS)))&count=50",
      {
        headers: {
          Authorization: `Bearer ${integration.access_token}`,
          "X-Restli-Protocol-Version": "2.0.0",
          "LinkedIn-Version": "202602",
        },
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      console.log("[LinkedIn Ad Accounts] API error:", errText);
      return c.json({ error: `LinkedIn API error: ${response.status}`, details: errText }, response.status);
    }

    const data = await response.json();
    const accounts = (data.elements || []).map((el: any) => ({
      id: el.id || el["*"]?.split(":").pop(),
      name: el.name,
      currency: el.currency,
      status: el.status,
      type: el.type,
    }));

    // Cache accounts
    await kv.set("linkedin:ad_accounts", accounts);

    return c.json({ accounts });
  } catch (err: any) {
    console.log("[LinkedIn Ad Accounts] Erro:", err.message);
    return c.json({ error: "Não foi possível buscar as contas de anúncios. Tente de novo." }, 500);
  }
});

// ================================================
// LinkedIn — Typeahead Search via adTargetingEntities (v202504)
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/typeahead", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado", results: [] }, 401);
    }

    const { query, facet_type } = await c.req.json();
    if (!query || !facet_type) {
      return c.json({ error: "query e facet_type são obrigatórios", results: [] }, 400);
    }

    const accessToken = integration.access_token;
    const apiHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Restli-Protocol-Version": "2.0.0",
      "LinkedIn-Version": "202602",
    };

    let results: any[] = [];

    if (facet_type === "companies") {
      // adTargetingEntities — typeahead for employers
      const facetUrn = encodeURIComponent("urn:li:adTargetingFacet:employers");
      const endpoint = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=${facetUrn}&query=${encodeURIComponent(query)}&queryVersion=QUERY_USES_URNS&entityType=(value:COMPANY)&locale=(language:pt,country:BR)`;
      console.log(`[LinkedIn Typeahead companies] Calling adTargetingEntities: ${endpoint}`);

      const response = await fetch(endpoint, { headers: apiHeaders });

      if (!response.ok) {
        const errText = await response.text();
        console.log(`[LinkedIn Typeahead companies] API error ${response.status}:`, errText);
        return c.json({ results: [], error: `LinkedIn API: ${response.status} — ${errText}` });
      }

      const data = await response.json();
      console.log(`[LinkedIn Typeahead companies] Got ${(data.elements || []).length} results`);
      results = (data.elements || []).map((el: any) => ({
        urn: el.urn || "",
        name: el.name || "",
        facetUrn: el.facetUrn || "",
      }));

    } else if (facet_type === "locations") {
      const facetUrn = encodeURIComponent("urn:li:adTargetingFacet:locations");
      const endpoint = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=${facetUrn}&query=${encodeURIComponent(query)}&queryVersion=QUERY_USES_URNS&locale=(language:pt,country:BR)`;
      console.log(`[LinkedIn Typeahead locations] Calling: ${endpoint}`);

      const response = await fetch(endpoint, { headers: apiHeaders });

      if (!response.ok) {
        const errText = await response.text();
        console.log(`[LinkedIn Typeahead locations] API error ${response.status}:`, errText);
        return c.json({ results: [], error: `LinkedIn API: ${response.status}` });
      }

      const data = await response.json();
      console.log(`[LinkedIn Typeahead locations] Got ${(data.elements || []).length} results`);
      results = (data.elements || []).map((el: any) => ({
        urn: el.urn || "",
        name: el.name || "",
      }));

    } else if (facet_type === "titles") {
      const facetUrn = encodeURIComponent("urn:li:adTargetingFacet:titles");
      const endpoint = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=${facetUrn}&query=${encodeURIComponent(query)}&queryVersion=QUERY_USES_URNS&locale=(language:pt,country:BR)`;
      console.log(`[LinkedIn Typeahead titles] Calling: ${endpoint}`);

      const response = await fetch(endpoint, { headers: apiHeaders });

      if (!response.ok) {
        const errText = await response.text();
        console.log(`[LinkedIn Typeahead titles] API error ${response.status}:`, errText);
        return c.json({ results: [], error: `LinkedIn API: ${response.status}` });
      }

      const data = await response.json();
      console.log(`[LinkedIn Typeahead titles] Got ${(data.elements || []).length} results`);
      results = (data.elements || []).map((el: any) => ({
        urn: el.urn || "",
        name: el.name || "",
      }));

    } else if (facet_type === "industries") {
      const facetUrn = encodeURIComponent("urn:li:adTargetingFacet:industries");
      const endpoint = `https://api.linkedin.com/rest/adTargetingEntities?q=typeahead&facet=${facetUrn}&query=${encodeURIComponent(query)}&queryVersion=QUERY_USES_URNS&locale=(language:pt,country:BR)`;
      console.log(`[LinkedIn Typeahead industries] Calling: ${endpoint}`);

      const response = await fetch(endpoint, { headers: apiHeaders });

      if (!response.ok) {
        const errText = await response.text();
        console.log(`[LinkedIn Typeahead industries] API error ${response.status}:`, errText);
        return c.json({ results: [], error: `LinkedIn API: ${response.status}` });
      }

      const data = await response.json();
      console.log(`[LinkedIn Typeahead industries] Got ${(data.elements || []).length} results`);
      results = (data.elements || []).map((el: any) => ({
        urn: el.urn || "",
        name: el.name || "",
      }));

    } else {
      return c.json({ error: `facet_type '${facet_type}' não suportado`, results: [] }, 400);
    }

    return c.json({ results });
  } catch (err: any) {
    console.log("[LinkedIn Typeahead] Erro:", err.message);
    return c.json({ results: [], error: err.message });
  }
});

// ================================================
// LinkedIn — Similar Entities (empresas similares)
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/similar-entities", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado", results: [] }, 401);
    }

    const { entity_urns } = await c.req.json();
    if (!entity_urns || !Array.isArray(entity_urns) || entity_urns.length === 0) {
      return c.json({ error: "entity_urns (array) é obrigatório", results: [] }, 400);
    }

    const accessToken = integration.access_token;
    const apiHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Restli-Protocol-Version": "2.0.0",
      "LinkedIn-Version": "202602",
    };

    const facetUrn = encodeURIComponent("urn:li:adTargetingFacet:employers");
    const entitiesList = entity_urns.map((u: string) => encodeURIComponent(u)).join(",");
    const endpoint = `https://api.linkedin.com/rest/adTargetingEntities?q=similarEntities&facet=${facetUrn}&queryVersion=QUERY_USES_URNS&entities=List(${entitiesList})&locale=(language:pt,country:BR)`;
    console.log(`[LinkedIn Similar Entities] Calling: ${endpoint}`);

    const response = await fetch(endpoint, { headers: apiHeaders });

    if (!response.ok) {
      const errText = await response.text();
      console.log(`[LinkedIn Similar Entities] API error ${response.status}:`, errText);
      return c.json({ results: [], error: `LinkedIn API: ${response.status} — ${errText}` });
    }

    const data = await response.json();
    console.log(`[LinkedIn Similar Entities] Got ${(data.elements || []).length} results`);
    const results = (data.elements || []).map((el: any) => ({
      urn: el.urn || "",
      name: el.name || "",
      facetUrn: el.facetUrn || "",
    }));

    return c.json({ results });
  } catch (err: any) {
    console.log("[LinkedIn Similar Entities] Erro:", err.message);
    return c.json({ results: [], error: err.message });
  }
});

// ================================================
// LinkedIn — Organization Logos (batch: organizationsLookup + images)
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/org-logos", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ logos: {}, error: "LinkedIn não conectado" }, 401);
    }

    const { org_ids } = await c.req.json();
    if (!org_ids || !Array.isArray(org_ids) || org_ids.length === 0) {
      return c.json({ logos: {} });
    }

    const accessToken = integration.access_token;
    const apiHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Restli-Protocol-Version": "2.0.0",
      "LinkedIn-Version": "202602",
    };

    // Batch lookup via organizationsLookup to get domains for favicon URLs
    const idsList = org_ids.join(",");
    const lookupUrl = `https://api.linkedin.com/rest/organizationsLookup?ids=List(${idsList})`;
    console.log(`[LinkedIn Org Logos] organizationsLookup batch: ${idsList}`);

    const logos: Record<string, string | null> = {};
    org_ids.forEach((id: string) => { logos[`urn:li:organization:${id}`] = null; });

    const lookupResponse = await fetch(lookupUrl, { headers: apiHeaders });
    if (!lookupResponse.ok) {
      console.log(`[LinkedIn Org Logos] lookup error ${lookupResponse.status}`);
      return c.json({ logos });
    }

    const lookupData = await lookupResponse.json();
    const orgResults = lookupData.results || {};

    for (const [orgId, orgData] of Object.entries(orgResults) as [string, any][]) {
      const website: string | null = orgData?.localizedWebsite || orgData?.website?.localized?.["en_US"] || null;
      let domain: string | null = null;

      if (website) {
        try {
          domain = new URL(website.startsWith("http") ? website : `https://${website}`).hostname.replace(/^www\./, "");
        } catch { /* ignore malformed */ }
      }
      // Sem site, sem logo: "<vanity>.com" é palpite e pode ser outra marca.

      if (domain) {
        // Sem a chave NÃO monta URL. Montar com `token=undefined` produz 401
        // no logo.dev, e como a string é truthy ela vence qualquer fallback do
        // cliente — o resultado é um logo quebrado renderizado dentro do
        // anúncio. Ausência é melhor que URL envenenada.
        if (LOGO_DEV_KEY) {
          logos[`urn:li:organization:${orgId}`] = `https://img.logo.dev/${domain}?token=${LOGO_DEV_KEY}`;
        }
      }
    }

    console.log(`[LinkedIn Org Logos] Resolved ${Object.values(logos).filter(Boolean).length}/${org_ids.length} logos`);
    return c.json({ logos });
  } catch (err: any) {
    console.log("[LinkedIn Org Logos] Erro:", err.message);
    return c.json({ logos: {}, error: err.message });
  }
});

// ================================================
// LinkedIn — Enrich Organization (website, domain, vanityName, logo)
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/enrich-organization", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const { org_id, force_refresh } = await c.req.json();
    if (!org_id) {
      return c.json({ error: "org_id é obrigatório" }, 400);
    }

    const urn = `urn:li:organization:${org_id}`;
    const cacheKey = `enriched_org:${org_id}`;

    // Cache only entries that produced meaningful data — don't pin nulls.
    if (!force_refresh) {
      const cached = await kv.get(cacheKey);
      if (cached?.enriched_at && (cached.name || cached.domain || cached.logo_url)) {
        console.log(`[Enrich Org] Cache hit for org ${org_id}`);
        return c.json(cached);
      }
    }

    const accessToken = integration.access_token;
    const apiHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "X-Restli-Protocol-Version": "2.0.0",
      "LinkedIn-Version": "202602",
    };

    // organizationsLookup (with capital L) is the public endpoint that works
    // for any organization without admin role. The plain /organizations/{id}
    // endpoint requires the caller to be an Admin of that page.
    const lookupUrl = `https://api.linkedin.com/rest/organizationsLookup?ids=List(${org_id})`;
    console.log(`[Enrich Org] GET ${lookupUrl}`);
    const lookupRes = await fetch(lookupUrl, { headers: apiHeaders });

    const result: any = {
      urn,
      org_id,
      name: null,
      website: null,
      domain: null,
      vanity_name: null,
      logo_url: null,
      linkedin_url: null,
      location: null,
      enriched_at: new Date().toISOString(),
    };

    if (!lookupRes.ok) {
      const errText = await lookupRes.text();
      console.log(`[Enrich Org] organizationsLookup error ${lookupRes.status}: ${errText}`);
      result.error = `LinkedIn API ${lookupRes.status}`;
      return c.json(result);
    }

    const lookupData = await lookupRes.json();
    const orgData = lookupData?.results?.[String(org_id)];
    if (!orgData) {
      console.log(`[Enrich Org] No data for ${org_id}; statuses=${JSON.stringify(lookupData?.statuses)}`);
      result.error = "Organization not found in lookup response";
      return c.json(result);
    }

    result.name = orgData.localizedName || null;

    if (orgData.vanityName) {
      result.vanity_name = orgData.vanityName;
      result.linkedin_url = `https://www.linkedin.com/company/${orgData.vanityName}`;
    }

    if (orgData.localizedWebsite) {
      result.website = orgData.localizedWebsite;
      try {
        const websiteStr: string = orgData.localizedWebsite;
        const urlObj = new URL(websiteStr.startsWith("http") ? websiteStr : `https://${websiteStr}`);
        result.domain = urlObj.hostname.replace(/^www\./, "");
      } catch (_e) {
        result.domain = orgData.localizedWebsite
          .replace(/^https?:\/\//, "")
          .replace(/^www\./, "")
          .split("/")[0];
      }
    }

    // Prefer HEADQUARTERS location, fall back to first available.
    if (Array.isArray(orgData.locations) && orgData.locations.length > 0) {
      const hq = orgData.locations.find((l: any) => l?.locationType === "HEADQUARTERS");
      const chosen = hq || orgData.locations[0];
      const city = chosen?.address?.city || null;
      const country = chosen?.address?.country || null;
      if (city || country) {
        result.location = [city, country].filter(Boolean).join(", ");
      }
    }

    if (result.domain) {
      result.logo_url = `https://img.logo.dev/${result.domain}?token=${LOGO_DEV_KEY}`;
    }

    await kv.set(cacheKey, result);
    console.log(`[Enrich Org] Cached enriched data for ${result.name || org_id}`);

    return c.json(result);
  } catch (err: any) {
    console.log("[Enrich Org] Erro:", err.message);
    return c.json({
      error: err.message,
      name: null,
      website: null,
      domain: null,
      vanity_name: null,
      logo_url: null,
      linkedin_url: null,
      location: null,
      enriched_at: new Date().toISOString(),
    });
  }
});

// ================================================
// LinkedIn — Audience Count Estimate
// ================================================
// Serialize a JSON targeting criteria into LinkedIn's Rest.li 2.0.0 Pegasus
// query string format, e.g.:
//   { include: { and: [ { or: { "urn:li:adTargetingFacet:locations": ["urn:li:geo:106057199"] } } ] } }
// becomes:
//   (include:(and:List((or:(urn%3Ali%3AadTargetingFacet%3Alocations:List(urn%3Ali%3Ageo%3A106057199))))))
// URNs are URL-encoded as required by the docs.
function serializeTargetingCriteriaV2(criteria: any): string {
  const enc = (s: string) => encodeURIComponent(s);

  const renderOrClause = (orObj: Record<string, string[]>): string => {
    // "or" is an object: { <facetUrn>: [urn, urn, ...], <facetUrn2>: [...] }
    const facetEntries = Object.entries(orObj).map(([facetUrn, urns]) => {
      const urnList = urns.map(enc).join(",");
      return `${enc(facetUrn)}:List(${urnList})`;
    });
    return `(or:(${facetEntries.join(",")}))`;
  };

  const renderInclude = (include: any): string => {
    const andList = (include.and || []).map((clause: any) => renderOrClause(clause.or || {}));
    return `include:(and:List(${andList.join(",")}))`;
  };

  const renderExclude = (exclude: any): string => {
    // exclude.or is { facetUrn: [urns] } (flat, no List wrapper around ors)
    return `exclude:${renderOrClause(exclude.or || {})}`;
  };

  const parts: string[] = [];
  if (criteria.include) parts.push(renderInclude(criteria.include));
  if (criteria.exclude) parts.push(renderExclude(criteria.exclude));
  return `(${parts.join(",")})`;
}

// Estimativa de público do LinkedIn. `total` é 0 abaixo de 300 (piso de
// privacidade) e null quando a API não respondeu.
async function fetchAudienceCount(accessToken: string, criteria: any): Promise<{ total: number | null; active: number | null; error?: string }> {
  // LinkedIn audienceCounts is a Rest.li 2.0.0 FINDER: GET with the criteria
  // serialized into the query string (not a POST body). Finder name is
  // targetingCriteriaV2 for the current include/exclude schema.
  const serialized = serializeTargetingCriteriaV2(criteria);
  const url = `https://api.linkedin.com/rest/audienceCounts?q=targetingCriteriaV2&targetingCriteria=${serialized}`;
  console.log(`[LinkedIn Audience Count] GET ${url}`);
  try {
    const response = await fetchWithRetry(url, { method: "GET", headers: linkedInHeaders(accessToken) }, "Audience Count");
    if (!response.ok) {
      const errText = await response.text();
      console.log(`[LinkedIn Audience Count] API error ${response.status}: ${errText}`);
      return { total: null, active: null, error: "Não foi possível estimar o público no LinkedIn agora." };
    }
    // Response shape: { elements: [{ active: N, total: M }], paging: {...} }
    const data = await response.json();
    const element = data.elements?.[0] || {};
    console.log(`[LinkedIn Audience Count] Response: total=${element.total} active=${element.active}`);
    return { total: element.total ?? null, active: element.active ?? null };
  } catch (err: any) {
    console.log(`[LinkedIn Audience Count] Erro: ${err.message}`);
    return { total: null, active: null, error: "Não foi possível estimar o público no LinkedIn agora." };
  }
}

app.post("/make-server-a4d5bbe0/linkedin/audience-count", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const { targeting_criteria } = await c.req.json();
    if (!targeting_criteria) {
      return c.json({ count: null, error: "targeting_criteria é obrigatório" }, 400);
    }

    // Sem localização, o servidor completa com Brasil (F052) — a mesma regra
    // da criação do conjunto, para a estimativa contar o que vai ao ar.
    const { criteria, defaulted } = withDefaultLocation(targeting_criteria);
    const result = await fetchAudienceCount(integration.access_token, criteria);
    if (result.error) return c.json({ count: null, error: result.error, default_location: defaulted });
    return c.json({ count: result.total, active_count: result.active, default_location: defaulted });
  } catch (err: any) {
    console.log("[LinkedIn Audience Count] Erro:", err.message);
    return c.json({ count: null, error: err.message });
  }
});

// ================================================
// LinkedIn — Campaign Lifecycle (4 discrete actions)
// ================================================
// Each action is idempotent (KV dedup), has retry with
// exponential backoff, and persists audit trail in KV.
// ================================================

// Nova tentativa com espera (500 ms, 1 s) em 5xx e erro de rede, em TODAS as
// chamadas da publicação (F140). Lógica pura em `linkedinHttp.ts`, testada.
function fetchWithRetry(url: string, opts: RequestInit, label: string): Promise<Response> {
  return fetchWithRetryPure(url, opts, label);
}

// LinkedIn REST API headers (consistent v202602)
function linkedInHeaders(accessToken: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "X-Restli-Protocol-Version": "2.0.0",
    "LinkedIn-Version": "202602",
    ...(extra || {}),
  };
}

// Resposta de erro de uma chamada ao LinkedIn: frase em português que diz o
// que fazer (F140). O texto cru da API fica só no log e na auditoria.
function linkedInErrorResponse(c: any, status: number, errText: string, action: string) {
  const t = translateLinkedInError(status, errText, action);
  console.log(`[LinkedIn] ${action}: ${status} → ${t.kind}`);
  return c.json({ success: false, error: t.message, error_kind: t.kind }, t.status);
}

// Validate integration, return access token or throw
async function requireLinkedIn(): Promise<{ accessToken: string; integration: any }> {
  const integration = await getLinkedInIntegration();
  if (!integration || integration.status !== "connected") {
    throw new Error("UNAUTHORIZED");
  }
  return { accessToken: integration.access_token, integration };
}

// Persist audit entry in KV
async function auditLog(campaignId: string, action: string, result: any) {
  const key = `audit:${campaignId}:${action}:${Date.now()}`;
  await kv.set(key, { campaign_id: campaignId, action, result, timestamp: new Date().toISOString() });
}

// ---- Main Campaign Actions Router ----
app.post("/make-server-a4d5bbe0/linkedin/campaigns", async (c) => {
  try {
    const body = await c.req.json();
    const { action } = body;

    if (!action) {
      return c.json({ error: "action é obrigatório (create-campaign-group | create-campaign | upload-image | create-creative | activate | pause | archive)" }, 400);
    }

    switch (action) {
      case "validate-launch":
        return await handleValidateLaunch(c, body);
      case "create-campaign-group":
        return await handleCreateCampaignGroup(c, body);
      case "create-campaign":
        return await handleCreateCampaign(c, body);
      case "upload-image":
        return await handleUploadImage(c, body);
      case "create-creative":
        return await handleCreateCreative(c, body);
      case "activate":
        return await handleActivate(c, body);
      case "pause":
        return await handlePause(c, body);
      case "archive":
        return await handleArchive(c, body);
      default:
        return c.json({ error: `Action '${action}' não suportada` }, 400);
    }
  } catch (err: any) {
    if (err.message === "UNAUTHORIZED") {
      return c.json({ success: false, error: RECONNECT_MESSAGE, error_kind: "reconnect" }, 424);
    }
    console.log("[LinkedIn Campaigns] Erro não tratado:", err.message);
    // Rede caiu em todas as tentativas, ou falha nossa: nunca o texto cru.
    return c.json({ success: false, error: "Não foi possível falar com o LinkedIn agora. Tente de novo em instantes; o que já foi criado não será duplicado." }, 502);
  }
});

// ACTION 0: Validate Launch — confere TODAS as empresas antes de criar
// qualquer coisa no LinkedIn. Recusa com 422 e a lista do que impede, por
// empresa, em português. A tela chama antes do primeiro passo da publicação.
async function handleValidateLaunch(c: any, body: any) {
  const adSets: any[] = Array.isArray(body.ad_sets) ? body.ad_sets : [];
  if (!adSets.length) return c.json({ success: false, error: "Nenhuma empresa para publicar." }, 400);
  const dateProblem = budgetDateProblem({ budgetType: body.budget_type, startDate: body.start_date, endDate: body.end_date });
  if (dateProblem) return c.json({ success: false, error: dateProblem, field: "end_date" }, 422);
  const { accessToken } = await requireLinkedIn();

  const problems: { company_name: string; messages: string[] }[] = [];
  const defaultedLocation: string[] = [];
  for (const a of adSets) {
    const company = String(a.company_name || "Empresa");
    const messages: string[] = [];
    // Criativo (F138): texto de erro da IA, título vazio, imagem ausente,
    // variável sem preencher e limite de caracteres depois da troca do nome.
    const creative = creativeProblems({
      headline: a.headline,
      description: a.description,
      hasImage: !!(a.image_url || a.image_path),
      landingPageUrl: a.landing_page_url,
    });
    if (creative.length) messages.push(creativeMessage(company, creative));
    const { criteria, defaulted } = withDefaultLocation(a.targeting_criteria);
    if (defaulted) defaultedLocation.push(company);
    const audience = await fetchAudienceCount(accessToken, criteria);
    const tooSmall = audienceProblem(company, audience.total);
    if (tooSmall) messages.push(tooSmall);
    if (messages.length) problems.push({ company_name: company, messages });
  }

  if (problems.length) {
    const first = problems[0];
    const more = problems.length > 1 ? ` (e mais ${problems.length - 1} empresa${problems.length > 2 ? "s" : ""})` : "";
    return c.json({ success: false, error: `${first.messages[0]}${more}`, problems, default_location: defaultedLocation }, 422);
  }
  return c.json({ success: true, default_location: defaultedLocation });
}

// ACTION 1: Create Campaign Group
async function handleCreateCampaignGroup(c: any, body: any) {
  const { campaign_id, ad_account_id, name, budget_type, budget_amount, currency, start_date, end_date } = body;
  if (!campaign_id || !ad_account_id || !name) {
    return c.json({ error: "campaign_id, ad_account_id e name são obrigatórios" }, 400);
  }
  const dateProblem = budgetDateProblem({ budgetType: budget_type, startDate: start_date, endDate: end_date });
  if (dateProblem) return c.json({ success: false, error: dateProblem, field: "end_date" }, 422);

  const existing = await kv.get(`campaign_group:${campaign_id}`);
  if (existing?.linkedin_id) {
    console.log(`[Create CG] Idempotent hit: ${existing.linkedin_id}`);
    return c.json({ success: true, campaign_group_id: existing.linkedin_id, idempotent: true });
  }

  const { accessToken } = await requireLinkedIn();
  const adAccStr = String(ad_account_id);
  const accountUrn = adAccStr.startsWith("urn:") ? adAccStr : `urn:li:sponsoredAccount:${adAccStr}`;
  const curr = currency || "BRL";
  // LinkedIn expects amount in currency units as string (e.g. "500.00"), NOT cents
  const budgetStr = String(budget_amount || 0);

  // Minimal payload — only include optional fields when explicitly provided
  const cgBody: any = {
    account: accountUrn,
    name,
    status: "PAUSED",
  };
  // Only add runSchedule if start_date is explicit (LinkedIn can default otherwise)
  if (start_date) {
    cgBody.runSchedule = { start: new Date(start_date).getTime() };
    if (end_date) cgBody.runSchedule.end = new Date(end_date).getTime();
  }
  if (budget_type === "total" && budget_amount > 0) cgBody.totalBudget = { amount: budgetStr, currencyCode: curr };
  if (budget_type === "daily" && budget_amount > 0) cgBody.dailyBudget = { amount: budgetStr, currencyCode: curr };

  console.log(`[Create CG] POST /rest/adCampaignGroups "${name}" body=`, JSON.stringify(cgBody));
  const response = await fetchWithRetry(
    "https://api.linkedin.com/rest/adCampaignGroups",
    { method: "POST", headers: linkedInHeaders(accessToken), body: JSON.stringify(cgBody) },
    "Create CG"
  );

  if (!response.ok) {
    const errText = await response.text();
    console.log(`[Create CG] Error ${response.status}: ${errText}`);
    await auditLog(campaign_id, "create-campaign-group", { status: "error", http: response.status, error: errText });
    return linkedInErrorResponse(c, response.status, errText, "criar o grupo da campanha");
  }

  const campaignGroupId = response.headers.get("x-restli-id") || null;
  if (!campaignGroupId) {
    console.log("[Create CG] WARNING: LinkedIn não retornou x-restli-id no header de resposta");
    await auditLog(campaign_id, "create-campaign-group", { status: "error", error: "x-restli-id ausente no header" });
    return c.json({ success: false, error: "LinkedIn não retornou ID do Campaign Group (x-restli-id ausente)" }, 500);
  }
  console.log(`[Create CG] Created: ${campaignGroupId}`);

  await kv.set(`campaign_group:${campaign_id}`, { campaign_id, linkedin_id: campaignGroupId, name, ad_account_id, budget_type, budget_amount, currency: curr, created_at: new Date().toISOString() });
  await auditLog(campaign_id, "create-campaign-group", { status: "success", campaign_group_id: campaignGroupId });

  return c.json({ success: true, campaign_group_id: campaignGroupId });
}

// ---- Objective → LinkedIn API fields mapping ----
// A tabela mora em `objectives.ts`, a MESMA que a tela usa (uma fonte só).

// ACTION 2: Create Campaign (with full targeting criteria from frontend)
async function handleCreateCampaign(c: any, body: any) {
  const {
    campaign_id, campaign_group_id, ad_account_id, name, objective,
    budget_type, budget_amount, currency,
    cost_type, bid_amount, unit_cost, start_date, end_date,
    auto_activate, bidding_strategy, company_name,
  } = body;
  // Sem localização, vai Brasil (F052) — o mesmo critério que a estimativa usou.
  const targeting_criteria = body.targeting_criteria ? withDefaultLocation(body.targeting_criteria).criteria : null;

  if (!campaign_id || !campaign_group_id || !ad_account_id || !name || !targeting_criteria) {
    return c.json({ error: "campaign_id, campaign_group_id, ad_account_id, name e targeting_criteria são obrigatórios" }, 400);
  }
  const dateProblem = budgetDateProblem({ budgetType: budget_type, startDate: start_date, endDate: end_date });
  if (dateProblem) return c.json({ success: false, error: dateProblem, field: "end_date" }, 422);

  // Idempotency check
  const existing = await kv.get(`campaign:${campaign_id}`);
  if (existing?.linkedin_id) {
    console.log(`[Create Campaign] Idempotent hit: ${existing.linkedin_id}`);
    return c.json({ success: true, linkedin_campaign_id: existing.linkedin_id, idempotent: true });
  }

  const { accessToken } = await requireLinkedIn();

  // Público mínimo de 300 conferido no servidor antes de criar o conjunto
  // (F055). A tela já trava, mas o servidor não confia nela.
  const audience = await fetchAudienceCount(accessToken, targeting_criteria);
  const tooSmall = audienceProblem(company_name || name, audience.total);
  if (tooSmall) {
    await auditLog(campaign_id, "create-campaign", { status: "refused", reason: "audience", count: audience.total });
    return c.json({ success: false, error: tooSmall }, 422);
  }

  const adAccStr2 = String(ad_account_id);
  const accountUrn = adAccStr2.startsWith("urn:") ? adAccStr2 : `urn:li:sponsoredAccount:${adAccStr2}`;
  const cgStr = String(campaign_group_id);
  const groupUrn = cgStr.startsWith("urn:") ? cgStr : `urn:li:sponsoredCampaignGroup:${cgStr}`;

  // Map objective to all required LinkedIn API fields
  const mapped = objectiveFor(objective);
  const curr = currency || "BRL";

  // Cobrança: a do objetivo (tabela compartilhada com a tela); lance manual só
  // quando o objetivo aceita. Um `cost_type` divergente (ex.: CPC em Visitas ao
  // site, que o LinkedIn recusa com MAX_CLICK) não passa.
  const resolvedCostType = resolveCostType(objective, bidding_strategy);
  if (cost_type && cost_type !== resolvedCostType) {
    console.log(`[Create Campaign] cost_type ${cost_type} ignorado: ${objective} cobra ${resolvedCostType}`);
  }

  // Build unitCost — required even for automated bidding (send "0" for automatic)
  let unitCostObj: { amount: string; currencyCode: string };
  if (unit_cost?.amount && parseFloat(unit_cost.amount) > 0) {
    // Manual bid from frontend (already in currency units, e.g. "5.00")
    unitCostObj = { amount: unit_cost.amount, currencyCode: unit_cost.currency_code || curr };
  } else if (bid_amount && bid_amount > 0) {
    // Legacy: bid_amount in currency units
    unitCostObj = { amount: String(bid_amount), currencyCode: curr };
  } else {
    // Automated bidding
    unitCostObj = { amount: "0", currencyCode: curr };
  }

  // Build budget — dailyBudget or totalBudget, never both
  // LinkedIn expects amount as string in currency units (e.g. "500.00"), NOT cents
  const budgetStr = String(budget_amount || 0);
  const budgetObj = budget_type === "total"
    ? { totalBudget: { amount: budgetStr, currencyCode: curr } }
    : { dailyBudget: { amount: budgetStr, currencyCode: curr } };

  // Build runSchedule
  const runSchedule: any = {
    start: start_date ? new Date(start_date).getTime() : (Date.now() + 5 * 60 * 1000),
  };
  if (end_date) {
    runSchedule.end = new Date(end_date).getTime();
  }

  // Build the complete campaign payload with ALL required fields
  // Always create as PAUSED — the activate step handles PAUSED→ACTIVE
  const campaignBody: any = {
    // Required identifiers
    account: accountUrn,
    campaignGroup: groupUrn,
    name,
    status: "PAUSED",

    // Required type/objective fields (derived from objectives.ts)
    type: mapped.type,
    objectiveType: mapped.objectiveType,
    format: mapped.format,
    costType: resolvedCostType,
    optimizationTargetType: mapped.optimizationTargetType,

    // Required cost
    unitCost: unitCostObj,

    // Budget (one of daily/total)
    ...budgetObj,

    // Schedule
    runSchedule,

    // Targeting from segmentation step
    targetingCriteria: targeting_criteria,

    // Locale — derived from currency, defaults to BR
    locale: {
      country: curr === "BRL" ? "BR" : "US",
      language: curr === "BRL" ? "pt" : "en",
    },

    // Required additional fields (API v202504+)
    offsiteDeliveryEnabled: false,
    politicalIntent: "NOT_POLITICAL",
    audienceExpansionEnabled: false,
  };

  // Add bidding strategy if provided
  if (bidding_strategy) {
    campaignBody.biddingStrategy = bidding_strategy;
  }

  console.log(`[Create Campaign] POST /rest/adCampaigns "${name}" objective=${mapped.objectiveType} costType=${resolvedCostType} format=${mapped.format}`);
  console.log(`[Create Campaign] Full payload:`, JSON.stringify(campaignBody));

  const response = await fetchWithRetry(
    "https://api.linkedin.com/rest/adCampaigns",
    { method: "POST", headers: linkedInHeaders(accessToken), body: JSON.stringify(campaignBody) },
    "Create Campaign"
  );

  if (!response.ok) {
    const errText = await response.text();
    console.log(`[Create Campaign] Error ${response.status}: ${errText}`);
    await auditLog(campaign_id, "create-campaign", { status: "error", http: response.status, error: errText, payload_sent: campaignBody });
    return linkedInErrorResponse(c, response.status, errText, "criar o conjunto de anúncio");
  }

  const linkedInCampaignId = response.headers.get("x-restli-id") || response.headers.get("x-linkedin-id") || null;

  if (!linkedInCampaignId) {
    console.log("[Create Campaign] WARNING: LinkedIn não retornou x-restli-id no header");
    try {
      const respBody = await response.json();
      if (respBody.id) {
        console.log(`[Create Campaign] Fallback: got ID from body: ${respBody.id}`);
      }
    } catch (_) { /* empty body is ok for 201 */ }
  }

  console.log(`[Create Campaign] Created: ${linkedInCampaignId}`);

  await kv.set(`campaign:${campaign_id}`, {
    campaign_id,
    linkedin_id: linkedInCampaignId,
    campaign_group_id,
    name,
    objective: mapped.objectiveType,
    format: mapped.format,
    costType: resolvedCostType,
    status: auto_activate ? "ACTIVE" : "PAUSED",
    created_at: new Date().toISOString(),
  });
  await auditLog(campaign_id, "create-campaign", { status: "success", linkedin_campaign_id: linkedInCampaignId });

  return c.json({ success: true, linkedin_campaign_id: linkedInCampaignId });
}

// ACTION 3a: Upload Image (initializeUpload + PUT binary)
async function handleUploadImage(c: any, body: any) {
  const { campaign_id, image_url, image_path, ad_account_id } = body;
  if (!campaign_id || !(image_url || image_path) || !ad_account_id) {
    return c.json({ error: "campaign_id, image_url (ou image_path) e ad_account_id são obrigatórios" }, 400);
  }
  // A imagem é identificada pelo caminho no Storage. A URL assinada vence em
  // 2 h; com o caminho (enviado ou tirado da URL antiga) o servidor baixa
  // direto do bucket, sem depender dela.
  const storagePath = isSafeStoragePath(image_path) ? image_path : storagePathFromUrl(image_url);
  const imageSource = storagePath ? `storage:${storagePath}` : String(image_url);

  const existing = await kv.get(`image:${campaign_id}`);
  // Mesma imagem já enviada: reaproveita. Imagem trocada depois de uma falha
  // (o usuário corrigiu): envia a nova em vez de reusar a antiga.
  if (existing?.asset_urn && (!existing.source || existing.source === imageSource)) {
    console.log(`[Upload Image] Idempotent hit: ${existing.asset_urn}`);
    return c.json({ success: true, asset_urn: existing.asset_urn, idempotent: true });
  }

  const { accessToken } = await requireLinkedIn();
  const adAccStr3 = String(ad_account_id);
  const accountUrn = adAccStr3.startsWith("urn:") ? adAccStr3 : `urn:li:sponsoredAccount:${adAccStr3}`;

  // Step 1: initializeUpload
  console.log(`[Upload Image] Step 1: initializeUpload`);
  const initResponse = await fetchWithRetry(
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    { method: "POST", headers: linkedInHeaders(accessToken), body: JSON.stringify({ initializeUploadRequest: { owner: accountUrn } }) },
    "Init Upload"
  );
  if (!initResponse.ok) {
    const errText = await initResponse.text();
    await auditLog(campaign_id, "upload-image", { status: "error", step: "initialize", error: errText });
    return linkedInErrorResponse(c, initResponse.status, errText, "enviar a imagem do anúncio");
  }
  const initData = await initResponse.json();
  const uploadUrl = initData.value?.uploadUrl;
  const imageUrn = initData.value?.image;
  if (!uploadUrl || !imageUrn) {
    return c.json({ success: false, error: "LinkedIn não retornou uploadUrl ou image URN" }, 500);
  }

  // Step 2: Download image — do Storage pelo caminho; URL só quando não há caminho.
  let imageBytes: ArrayBuffer;
  let contentType: string;
  if (storagePath) {
    console.log(`[Upload Image] Step 2: downloading storage:${storagePath}`);
    const { data: blob, error: dlError } = await supabaseAdmin.storage.from(CREATIVE_BUCKET).download(storagePath);
    if (dlError || !blob) {
      await auditLog(campaign_id, "upload-image", { status: "error", step: "download", error: dlError?.message || "not found" });
      return c.json({ success: false, error: "A imagem do anúncio não está mais disponível. Envie ou gere a imagem de novo em Criativos." }, 422);
    }
    imageBytes = await blob.arrayBuffer();
    contentType = blob.type || "image/png";
  } else {
    console.log(`[Upload Image] Step 2: downloading ${image_url}`);
    const imageResponse = await fetchWithRetry(image_url, { method: "GET" }, "Download Image");
    if (!imageResponse.ok) {
      await auditLog(campaign_id, "upload-image", { status: "error", step: "download", error: `HTTP ${imageResponse.status}` });
      return c.json({ success: false, error: "Não foi possível baixar a imagem do anúncio. Envie ou gere a imagem de novo em Criativos." }, 422);
    }
    imageBytes = await imageResponse.arrayBuffer();
    contentType = imageResponse.headers.get("content-type") || "image/png";
  }

  // Step 3: PUT binary to LinkedIn
  console.log(`[Upload Image] Step 3: PUT binary (${imageBytes.byteLength} bytes)`);
  const uploadResponse = await fetchWithRetry(
    uploadUrl,
    { method: "PUT", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": contentType }, body: imageBytes },
    "PUT Image"
  );
  if (!uploadResponse.ok && uploadResponse.status !== 201) {
    const errText = await uploadResponse.text();
    await auditLog(campaign_id, "upload-image", { status: "error", step: "upload", error: errText });
    return linkedInErrorResponse(c, uploadResponse.status, errText, "enviar a imagem do anúncio");
  }

  console.log(`[Upload Image] Success: ${imageUrn}`);
  await kv.set(`image:${campaign_id}`, { asset_urn: imageUrn, campaign_id, source: imageSource, uploaded_at: new Date().toISOString() });
  await auditLog(campaign_id, "upload-image", { status: "success", asset_urn: imageUrn });
  return c.json({ success: true, asset_urn: imageUrn });
}

// ACTION 3b: Create Creative (adCreatives)
async function handleCreateCreative(c: any, body: any) {
  const { campaign_id, linkedin_campaign_id, ad_account_id, asset_urn, headline, description, cta, landing_page_url } = body;
  if (!campaign_id || !linkedin_campaign_id || !ad_account_id) {
    return c.json({ error: "campaign_id, linkedin_campaign_id e ad_account_id são obrigatórios" }, 400);
  }
  // O servidor não confia na tela (F138): recusa antes de chamar o LinkedIn.
  const problems = creativeProblems({ headline, description, hasImage: !!asset_urn, landingPageUrl: landing_page_url });
  if (problems.length) {
    await auditLog(campaign_id, "create-creative", { status: "refused", problems });
    return c.json({ success: false, error: creativeMessage(body.company_name || "Empresa", problems), problems }, 422);
  }

  const existing = await kv.get(`creative:${campaign_id}`);
  if (existing?.linkedin_id) {
    console.log(`[Create Creative] Idempotent hit: ${existing.linkedin_id}`);
    return c.json({ success: true, creative_id: existing.linkedin_id, idempotent: true });
  }

  const { accessToken } = await requireLinkedIn();
  const liCampStr = String(linkedin_campaign_id);
  const campaignUrn = liCampStr.startsWith("urn:") ? liCampStr : `urn:li:sponsoredCampaign:${liCampStr}`;

  const creativeBody: any = {
    campaign: campaignUrn,
    content: {
      singleImage: {
        images: asset_urn ? [{ id: asset_urn }] : [],
        headline: headline || "",
        description: description || "",
      },
    },
    intendedStatus: "ACTIVE",
  };
  if (cta && landing_page_url) {
    creativeBody.content.singleImage.callToAction = { type: cta, url: landing_page_url };
  } else if (landing_page_url) {
    creativeBody.content.singleImage.callToAction = { type: "LEARN_MORE", url: landing_page_url };
  }

  console.log(`[Create Creative] POST /rest/adCreatives`);
  const response = await fetchWithRetry(
    "https://api.linkedin.com/rest/adCreatives",
    { method: "POST", headers: linkedInHeaders(accessToken), body: JSON.stringify(creativeBody) },
    "Create Creative"
  );

  if (!response.ok) {
    const errText = await response.text();
    await auditLog(campaign_id, "create-creative", { status: "error", http: response.status, error: errText });
    return linkedInErrorResponse(c, response.status, errText, "criar o anúncio");
  }

  const creativeId = response.headers.get("x-restli-id") || response.headers.get("x-linkedin-id") || null;
  console.log(`[Create Creative] Created: ${creativeId}`);

  await kv.set(`creative:${campaign_id}`, { linkedin_id: creativeId, campaign_id, created_at: new Date().toISOString() });
  await auditLog(campaign_id, "create-creative", { status: "success", creative_id: creativeId });
  return c.json({ success: true, creative_id: creativeId });
}

// ACTION 4: Activate Campaign + Campaign Group (PAUSED → ACTIVE)
// O grupo nasce PAUSED: conjunto ativo dentro de grupo pausado não entrega.
// Ativar um conjunto ativa o grupo dele antes (se o grupo falhar, o conjunto
// não é ativado) e devolve o status REAL lido do LinkedIn depois da mudança.
async function handleActivate(c: any, body: any) {
  const { campaign_id, linkedin_campaign_id, campaign_group_id } = body;
  if (!campaign_id || !linkedin_campaign_id) {
    return c.json({ error: "campaign_id e linkedin_campaign_id são obrigatórios" }, 400);
  }

  const { accessToken } = await requireLinkedIn();
  const campaignUrn = toUrn(linkedin_campaign_id, "sponsoredCampaign");
  const campaignUrl = `https://api.linkedin.com/rest/adCampaigns/${encodeURIComponent(campaignUrn)}`;

  const campaignRecord = await kv.get(`campaign:${campaign_id}`);
  const groupRecord = await kv.get(`campaign_group:${campaign_id}`);
  let fromLinkedIn: string | null = null;
  if (!campaign_group_id && !campaignRecord?.campaign_group_id && !groupRecord?.linkedin_id) {
    // A lista manda o id do LinkedIn: pergunta ao LinkedIn qual é o grupo.
    const getResp = await fetchWithRetry(campaignUrl, { method: "GET", headers: linkedInHeaders(accessToken) }, "Get Campaign");
    if (getResp.ok) fromLinkedIn = (await getResp.json())?.campaignGroup ?? null;
  }
  const groupUrn = resolveCampaignGroupUrn({
    fromRequest: campaign_group_id,
    fromCampaignRecord: campaignRecord?.campaign_group_id,
    fromGroupRecord: groupRecord?.linkedin_id,
    fromLinkedIn,
  });
  if (!groupUrn) {
    await auditLog(campaign_id, "activate", { status: "error", error: "grupo não encontrado" });
    return c.json({ success: false, error: "Não foi possível achar o grupo desta campanha no LinkedIn. Atualize a lista e tente de novo." }, 422);
  }

  const groupUrl = `https://api.linkedin.com/rest/adCampaignGroups/${encodeURIComponent(groupUrn)}`;
  console.log(`[Activate] Activating Campaign Group ${groupUrn}`);
  const cgResp = await fetchWithRetry(
    groupUrl,
    {
      method: "POST",
      headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }),
      body: JSON.stringify({ patch: { $set: { status: "ACTIVE" } } }),
    },
    "Activate CG",
  );
  if (!cgResp.ok) {
    const errText = await cgResp.text();
    await auditLog(campaign_id, "activate", { status: "error", step: "group", http: cgResp.status, error: errText });
    return linkedInErrorResponse(c, cgResp.status, errText, "ativar o grupo da campanha");
  }

  console.log(`[Activate] POST ${campaignUrl} (PARTIAL_UPDATE)`);
  const response = await fetchWithRetry(
    campaignUrl,
    {
      method: "POST",
      headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }),
      body: JSON.stringify({ patch: { $set: { status: "ACTIVE" } } }),
    },
    "Activate",
  );

  if (!response.ok) {
    const errText = await response.text();
    await auditLog(campaign_id, "activate", { status: "error", http: response.status, error: errText });
    return linkedInErrorResponse(c, response.status, errText, "ativar a campanha");
  }

  // Status real depois da mudança (o LinkedIn pode recusar em silêncio,
  // ex.: conta sem pagamento). A tela mostra este, não o que pediu.
  let campaignStatus = "ACTIVE";
  let groupStatus = "ACTIVE";
  const [campGet, groupGet] = await Promise.all([
    fetchWithRetry(campaignUrl, { method: "GET", headers: linkedInHeaders(accessToken) }, "Get Campaign"),
    fetchWithRetry(groupUrl, { method: "GET", headers: linkedInHeaders(accessToken) }, "Get CG"),
  ]);
  if (campGet.ok) campaignStatus = (await campGet.json())?.status || campaignStatus;
  if (groupGet.ok) groupStatus = (await groupGet.json())?.status || groupStatus;
  const status = effectiveCampaignStatus(campaignStatus, groupStatus);

  console.log(`[Activate] Campaign ${linkedin_campaign_id} → ${campaignStatus}, group ${groupUrn} → ${groupStatus}`);
  if (campaignRecord) {
    campaignRecord.status = status;
    campaignRecord.campaign_group_id = campaignRecord.campaign_group_id || urnId(groupUrn);
    campaignRecord.activated_at = new Date().toISOString();
    await kv.set(`campaign:${campaign_id}`, campaignRecord);
  }
  await auditLog(campaign_id, "activate", { status: "success", linkedin_campaign_id, campaign_status: campaignStatus, group_status: groupStatus });
  return c.json({ success: true, status, campaign_status: campaignStatus, group_status: groupStatus, campaign_group_id: urnId(groupUrn) });
}

// ACTION 5: Pause Campaign (ACTIVE → PAUSED)
async function handlePause(c: any, body: any) {
  const { campaign_id, linkedin_campaign_id } = body;
  if (!campaign_id || !linkedin_campaign_id) {
    return c.json({ error: "campaign_id e linkedin_campaign_id são obrigatórios" }, 400);
  }

  const { accessToken } = await requireLinkedIn();
  const liCampStr = String(linkedin_campaign_id);
  const campaignUrn = liCampStr.startsWith("urn:") ? liCampStr : `urn:li:sponsoredCampaign:${liCampStr}`;

  console.log(`[Pause] POST /rest/adCampaigns/${encodeURIComponent(campaignUrn)} (PARTIAL_UPDATE → PAUSED)`);
  const response = await fetchWithRetry(
    `https://api.linkedin.com/rest/adCampaigns/${encodeURIComponent(campaignUrn)}`,
    {
      method: "POST",
      headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }),
      body: JSON.stringify({ patch: { $set: { status: "PAUSED" } } }),
    },
    "Pause"
  );

  if (!response.ok) {
    const errText = await response.text();
    await auditLog(campaign_id, "pause", { status: "error", http: response.status, error: errText });
    return linkedInErrorResponse(c, response.status, errText, "pausar a campanha");
  }

  console.log(`[Pause] Campaign ${linkedin_campaign_id} paused`);
  const record = await kv.get(`campaign:${campaign_id}`);
  if (record) {
    record.status = "PAUSED";
    record.paused_at = new Date().toISOString();
    await kv.set(`campaign:${campaign_id}`, record);
  }
  await auditLog(campaign_id, "pause", { status: "success", linkedin_campaign_id });
  return c.json({ success: true });
}

// ACTION 6: Archive Campaign (any status → ARCHIVED)
async function handleArchive(c: any, body: any) {
  const { campaign_id, linkedin_campaign_id } = body;
  if (!campaign_id || !linkedin_campaign_id) {
    return c.json({ error: "campaign_id e linkedin_campaign_id são obrigatórios" }, 400);
  }

  const { accessToken } = await requireLinkedIn();
  const liCampStr = String(linkedin_campaign_id);
  const campaignUrn = liCampStr.startsWith("urn:") ? liCampStr : `urn:li:sponsoredCampaign:${liCampStr}`;

  console.log(`[Archive] POST /rest/adCampaigns/${encodeURIComponent(campaignUrn)} (PARTIAL_UPDATE → ARCHIVED)`);
  const response = await fetchWithRetry(
    `https://api.linkedin.com/rest/adCampaigns/${encodeURIComponent(campaignUrn)}`,
    {
      method: "POST",
      headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }),
      body: JSON.stringify({ patch: { $set: { status: "ARCHIVED" } } }),
    },
    "Archive"
  );

  if (!response.ok) {
    const errText = await response.text();
    await auditLog(campaign_id, "archive", { status: "error", http: response.status, error: errText });
    return linkedInErrorResponse(c, response.status, errText, "excluir a campanha");
  }

  console.log(`[Archive] Campaign ${linkedin_campaign_id} archived`);
  const record = await kv.get(`campaign:${campaign_id}`);
  if (record) {
    record.status = "ARCHIVED";
    record.archived_at = new Date().toISOString();
    await kv.set(`campaign:${campaign_id}`, record);
  }
  await auditLog(campaign_id, "archive", { status: "success", linkedin_campaign_id });
  return c.json({ success: true });
}

// Legacy route — returns HTTP 410 Gone
app.post("/make-server-a4d5bbe0/linkedin/create-campaigns", async (c) => {
  return c.json({
    success: false,
    error: "Rota descontinuada. Use POST /linkedin/campaigns com action=create-campaign-group | create-campaign | upload-image | create-creative | activate",
    migration: "v2→v3",
  }, 410);
});

// ================================================
// LinkedIn — Sync Performance Metrics
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/sync-performance", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const { campaign_id } = await c.req.json();
    const campaignData = await kv.get(`campaign:${campaign_id}`);

    if (!campaignData?.campaign_results) {
      return c.json({ error: "Campanha não encontrada" }, 404);
    }

    const linkedInIds = campaignData.campaign_results
      .filter((r: any) => r.linkedin_campaign_id && r.status === "live")
      .map((r: any) => r.linkedin_campaign_id);

    if (linkedInIds.length === 0) {
      return c.json({ metrics: [] });
    }

    // Fetch analytics from LinkedIn
    const today = new Date().toISOString().split("T")[0];
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

    const metricsResults = [];
    for (const liId of linkedInIds) {
      try {
        const analyticsUrl = `https://api.linkedin.com/v2/adAnalyticsV2?q=analytics&pivot=CAMPAIGN&campaigns=List(${encodeURIComponent(liId)})&dateRange=(start:(year:${thirtyDaysAgo.split("-")[0]},month:${parseInt(thirtyDaysAgo.split("-")[1])},day:${parseInt(thirtyDaysAgo.split("-")[2])}),end:(year:${today.split("-")[0]},month:${parseInt(today.split("-")[1])},day:${parseInt(today.split("-")[2])}))&fields=impressions,clicks,costInLocalCurrency`;

        const analyticsResponse = await fetch(analyticsUrl, {
          headers: {
            Authorization: `Bearer ${integration.access_token}`,
            "X-Restli-Protocol-Version": "2.0.0",
            "LinkedIn-Version": "202602",
          },
        });

        if (analyticsResponse.ok) {
          const analyticsData = await analyticsResponse.json();
          const el = analyticsData.elements?.[0];
          if (el) {
            metricsResults.push({
              linkedin_campaign_id: liId,
              impressions: el.impressions || 0,
              clicks: el.clicks || 0,
              spend: (el.costInLocalCurrency || 0) / 100,
              ctr: el.impressions > 0 ? ((el.clicks || 0) / el.impressions * 100) : 0,
              cpm: el.impressions > 0 ? ((el.costInLocalCurrency || 0) / el.impressions * 1000 / 100) : 0,
              date_range: { start: thirtyDaysAgo, end: today },
            });
          }
        }
      } catch (metricErr: any) {
        console.log(`[LinkedIn Metrics] Erro para ${liId}:`, metricErr.message);
      }
    }

    return c.json({ metrics: metricsResults });
  } catch (err: any) {
    console.log("[LinkedIn Sync Performance] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================
// Campaigns CRUD via KV
// ================================================
app.get("/make-server-a4d5bbe0/campaigns", async (c) => {
  try {
    const campaigns = await kv.getByPrefix("maestro_campaign:");
    return c.json({ campaigns: campaigns || [] });
  } catch (err: any) {
    console.log("[Campaigns List] Erro:", err.message);
    return c.json({ campaigns: [], error: err.message });
  }
});

app.post("/make-server-a4d5bbe0/campaigns", async (c) => {
  try {
    const campaign = await c.req.json();
    const id = campaign.id || crypto.randomUUID();
    const now = new Date().toISOString();
    const record = {
      ...campaign,
      id,
      created_at: campaign.created_at || now,
      updated_at: now,
    };
    await kv.set(`maestro_campaign:${id}`, record);
    return c.json({ success: true, id, campaign: record });
  } catch (err: any) {
    console.log("[Campaigns Create] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

app.put("/make-server-a4d5bbe0/campaigns/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const updates = await c.req.json();
    const existing = await kv.get(`maestro_campaign:${id}`);
    if (!existing) {
      return c.json({ error: "Campanha não encontrada" }, 404);
    }
    const updated = { ...existing, ...updates, id, updated_at: new Date().toISOString() };
    await kv.set(`maestro_campaign:${id}`, updated);
    return c.json({ success: true, campaign: updated });
  } catch (err: any) {
    console.log("[Campaigns Update] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

app.delete("/make-server-a4d5bbe0/campaigns/:id", async (c) => {
  try {
    const id = c.req.param("id");
    await kv.del(`maestro_campaign:${id}`);
    return c.json({ success: true });
  } catch (err: any) {
    console.log("[Campaigns Delete] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================
// Integrations status via KV
// ================================================
app.get("/make-server-a4d5bbe0/integrations", async (c) => {
  try {
    const linkedin = await kv.get("linkedin:integration");
    const integrations = [
      {
        provider: "linkedin",
        status: linkedin?.status || "disconnected",
        connected_at: linkedin?.connected_at || null,
        account_name: linkedin?.account_name || null,
      },
    ];
    return c.json({ integrations });
  } catch (err: any) {
    console.log("[Integrations] Erro:", err.message);
    return c.json({ integrations: [], error: err.message });
  }
});

// ================================================
// LinkedIn — Ad Account Billing / Payment Status
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/ad-account-billing", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const adAccountId = integration.selected_ad_account_id;
    if (!adAccountId) {
      return c.json({ error: "Nenhuma conta de anúncios selecionada. Escolha uma em Integrações.", has_billing: false }, 400);
    }

    // Always fetch from LinkedIn API: only servingStatuses tells us whether a
    // payment method is actually configured. account.status === "ACTIVE" only
    // means the account is operational, not that it can run campaigns.
    const accessToken = integration.access_token;
    const adAccStr = String(adAccountId);
    // adAccounts endpoint takes the numeric ID directly, not the URN
    const accountIdPath = adAccStr.startsWith("urn:")
      ? adAccStr.split(":").pop()
      : adAccStr;

    const url = `https://api.linkedin.com/rest/adAccounts/${accountIdPath}?fields=id,name,status,currency,servingStatuses`;
    console.log(`[Billing Check] GET ${url}`);
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-Restli-Protocol-Version": "2.0.0",
        "LinkedIn-Version": "202602",
      },
    });

    if (!response.ok) {
      const errText = await response.text();
      console.log(`[Billing Check] Error ${response.status}: ${errText}`);
      return c.json({
        has_billing: false,
        account_status: "UNKNOWN",
        serving_statuses: [],
        error: translateLinkedInError(response.status, errText, "conferir o pagamento da conta de anúncios").message,
      });
    }

    const data = await response.json();
    const status = data.status || "UNKNOWN";
    const servingStatuses: string[] = Array.isArray(data.servingStatuses) ? data.servingStatuses : [];

    // BILLING_HOLD is the explicit signal of "no valid payment method".
    // RUNNABLE means LinkedIn will actually serve ads from this account.
    // An account can be ACTIVE but in BILLING_HOLD if the card was removed/expired.
    const isRunnable = servingStatuses.includes("RUNNABLE");
    const onBillingHold = servingStatuses.includes("BILLING_HOLD");
    const hasBilling = isRunnable && !onBillingHold;

    console.log(
      `[Billing Check] Account ${adAccountId} status=${status} serving=[${servingStatuses.join(",")}] has_billing=${hasBilling}`
    );

    return c.json({
      has_billing: hasBilling,
      account_status: status,
      serving_statuses: servingStatuses,
      account_name: data.name || integration.selected_ad_account_name || null,
      account_id: adAccountId,
      currency: data.currency || null,
    });
  } catch (err: any) {
    console.log("[Billing Check] Erro:", err.message);
    return c.json({ has_billing: false, error: err.message }, 500);
  }
});

// ================================================
// LinkedIn — Create Ad Account
// ================================================
app.post("/make-server-a4d5bbe0/linkedin/create-ad-account", async (c) => {
  try {
    const { accessToken } = await requireLinkedIn();
    const { name, currency, reference } = await c.req.json();

    if (!name) {
      return c.json({ error: "Nome da conta de anúncios é obrigatório" }, 400);
    }

    const payload: Record<string, any> = {
      name,
      type: "BUSINESS",
      test: true,
      currency: currency || "USD",
      notifiedOnCampaignOptimization: true,
      notifiedOnCreativeApproval: true,
      notifiedOnCreativeRejection: true,
      notifiedOnEndOfCampaign: true,
    };

    if (reference) {
      payload.reference = reference;
    }

    console.log(`[Create Ad Account] POST /rest/adAccounts name="${name}" currency=${currency}`);

    const response = await fetchWithRetry(
      "https://api.linkedin.com/rest/adAccounts",
      {
        method: "POST",
        headers: linkedInHeaders(accessToken),
        body: JSON.stringify(payload),
      },
      "Create Ad Account"
    );

    if (!response.ok) {
      const errText = await response.text();
      console.log(`[Create Ad Account] Error ${response.status}: ${errText}`);
      return linkedInErrorResponse(c, response.status, errText, "criar a conta de anúncios");
    }

    const newAccountId = response.headers.get("x-restli-id") || response.headers.get("x-linkedin-id") || null;
    console.log(`[Create Ad Account] Created: ${newAccountId}`);

    // Invalidate cached accounts so the list refreshes
    await kv.del("linkedin:ad_accounts");

    return c.json({
      success: true,
      ad_account_id: newAccountId,
      name,
      currency: currency || "USD",
    }, 201);
  } catch (err: any) {
    if (err.message === "UNAUTHORIZED") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }
    console.log("[Create Ad Account] Erro:", err.message);
    return c.json({ error: "Não foi possível criar a conta de anúncios. Tente de novo." }, 500);
  }
});

// ================================================
// Creative Image Upload — Supabase Storage
// ================================================
app.post("/make-server-a4d5bbe0/creative-upload", async (c) => {
  try {
    const { image_base64, filename, content_type } = await c.req.json();
    if (!image_base64) {
      return c.json({ error: "image_base64 é obrigatório" }, 400);
    }

    // Ensure bucket exists (idempotent)
    const { data: buckets } = await supabaseAdmin.storage.listBuckets();
    const bucketExists = buckets?.some((b: any) => b.name === CREATIVE_BUCKET);
    if (!bucketExists) {
      console.log(`[Creative Upload] Creating bucket: ${CREATIVE_BUCKET}`);
      await supabaseAdmin.storage.createBucket(CREATIVE_BUCKET, { public: false });
    }

    // Decode base64 to binary
    const binaryStr = atob(image_base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    const safeName = (filename || "image.png").replace(/[^a-zA-Z0-9._-]/g, "_");
    const path = `${crypto.randomUUID()}-${safeName}`;
    const mime = content_type || "image/png";

    console.log(`[Creative Upload] Uploading ${path} (${bytes.byteLength} bytes, ${mime})`);
    const { error: uploadError } = await supabaseAdmin.storage
      .from(CREATIVE_BUCKET)
      .upload(path, bytes, { contentType: mime, upsert: false });

    if (uploadError) {
      console.log(`[Creative Upload] Storage error: ${uploadError.message}`);
      return c.json({ error: `Storage upload failed: ${uploadError.message}` }, 500);
    }

    // Create signed URL valid for 2 hours (enough for pipeline to download)
    const { data: signedData, error: signedError } = await supabaseAdmin.storage
      .from(CREATIVE_BUCKET)
      .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);

    if (signedError || !signedData?.signedUrl) {
      console.log(`[Creative Upload] Signed URL error: ${signedError?.message}`);
      return c.json({ error: `Signed URL failed: ${signedError?.message}` }, 500);
    }

    console.log(`[Creative Upload] Success: ${path}`);
    return c.json({ success: true, url: signedData.signedUrl, path, filename: safeName });
  } catch (err: any) {
    console.log("[Creative Upload] Erro:", err.message);
    return c.json({ error: `Erro no upload: ${err.message}` }, 500);
  }
});

// ================================================
// Creative Images — URL assinada nova a partir do caminho
// ================================================
// O rascunho guarda o caminho no Storage; a tela pede URLs novas para exibir
// (a assinada vence em 2 h). Aceita também a URL antiga (vencida): o caminho
// sai dela. `missing` lista o que não existe mais no bucket.
app.post("/make-server-a4d5bbe0/creative-signed-urls", async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const raw: unknown[] = Array.isArray(body?.paths) ? body.paths : [];
    const paths = [...new Set(raw
      .map((p) => (typeof p === "string" && p.startsWith("http") ? storagePathFromUrl(p) : p))
      .filter(isSafeStoragePath))].slice(0, 100);
    if (!paths.length) return c.json({ urls: {}, missing: [] });

    const { data, error } = await supabaseAdmin.storage
      .from(CREATIVE_BUCKET)
      .createSignedUrls(paths, SIGNED_URL_TTL_SECONDS);
    if (error) {
      console.log(`[Creative URLs] Storage error: ${error.message}`);
      return c.json({ error: "Não foi possível carregar as imagens do rascunho. Tente de novo." }, 502);
    }
    const urls: Record<string, string> = {};
    const missing: string[] = [];
    for (const item of data || []) {
      if (item.signedUrl && !item.error && item.path) urls[item.path] = item.signedUrl;
      else if (item.path) missing.push(item.path);
    }
    for (const p of paths) if (!urls[p] && !missing.includes(p)) missing.push(p);
    return c.json({ urls, missing, expires_in: SIGNED_URL_TTL_SECONDS });
  } catch (err: any) {
    console.log("[Creative URLs] Erro:", err.message);
    return c.json({ error: "Não foi possível carregar as imagens do rascunho. Tente de novo." }, 500);
  }
});

// ================================================
// LinkedIn — List Real Campaigns from Ad Account
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/campaigns-list", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado", campaigns: [] }, 401);
    }

    const adAccountId = integration.selected_ad_account_id;
    if (!adAccountId) {
      return c.json({ error: "Nenhuma conta de anúncios selecionada. Escolha uma em Integrações.", campaigns: [] }, 400);
    }

    const accessToken = integration.access_token;
    const adAccStr = String(adAccountId);
    // The ad account goes in the URL path for this endpoint — not inside the
    // search expression. Using POST /rest/adCampaigns with account in search
    // returns FIELD_INVALID on /account.
    const accountIdPath = adAccStr.startsWith("urn:") ? adAccStr.split(":").pop() : adAccStr;

    // Rest.li 2.0 search filter: outer grammar literal, only URNs encoded.
    // For status, the values are plain enum strings, so nothing to encode.
    const searchExpr = `(status:(values:List(ACTIVE,PAUSED,DRAFT,ARCHIVED,CANCELED)))`;
    const endpoint = `https://api.linkedin.com/rest/adAccounts/${accountIdPath}/adCampaigns?q=search&search=${searchExpr}&fields=id,name,status,type,totalBudget,dailyBudget,runSchedule,costType,campaignGroup&count=100`;

    console.log(`[LinkedIn Campaigns List] GET ${endpoint}`);
    const response = await fetchWithRetry(endpoint, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "LinkedIn-Version": "202602",
        "X-Restli-Protocol-Version": "2.0.0",
      },
    }, "List Campaigns");

    if (!response.ok) {
      const errText = await response.text();
      console.log(`[LinkedIn Campaigns List] API error ${response.status}: ${errText}`);
      // Erro é erro: status HTTP de erro, nunca 200 com lista vazia (a tela
      // mostraria "nenhuma campanha" para uma conta que tem campanhas).
      return linkedInErrorResponse(c, response.status, errText, "listar as campanhas");
    }

    const data = await response.json();

    // Status dos grupos: conjunto ativo em grupo pausado não entrega, e a
    // lista precisa mostrar isso. Melhor esforço: sem os grupos, vale o do conjunto.
    const groupStatus = new Map<string, string>();
    try {
      const groupsResp = await fetchWithRetry(
        `https://api.linkedin.com/rest/adAccounts/${accountIdPath}/adCampaignGroups?q=search&search=${searchExpr}&fields=id,status&count=100`,
        { headers: linkedInHeaders(accessToken) },
        "List CGs",
      );
      if (groupsResp.ok) {
        for (const g of (await groupsResp.json()).elements || []) groupStatus.set(String(g.id), g.status);
      }
    } catch (e: any) {
      console.log(`[LinkedIn Campaigns List] grupos indisponíveis: ${e.message}`);
    }

    const statusMap: Record<string, string> = {
      ACTIVE: "Active",
      PAUSED: "Paused",
      DRAFT: "Draft",
      ARCHIVED: "Completed",
      CANCELED: "Canceled",
    };

    const campaigns = (data.elements || []).map((el: any) => {
      const gStatus = el.campaignGroup ? groupStatus.get(urnId(el.campaignGroup)) ?? null : null;
      const shown = effectiveCampaignStatus(el.status, gStatus);
      return {
      id: String(el.id),
      name: el.name || "Sem nome",
      status: statusMap[shown] || shown,
      rawStatus: el.status,
      campaignGroupStatus: gStatus,
      type: el.type || "SPONSORED_UPDATES",
      costType: el.costType || "CPM",
      totalBudget: el.totalBudget
        ? { amount: el.totalBudget.amount, currency: el.totalBudget.currencyCode }
        : null,
      dailyBudget: el.dailyBudget
        ? { amount: el.dailyBudget.amount, currency: el.dailyBudget.currencyCode }
        : null,
      runSchedule: el.runSchedule
        ? { start: el.runSchedule.start || null, end: el.runSchedule.end || null }
        : null,
      // Grupo de campanhas (URN). A lista do front agrupa os conjuntos de um
      // mesmo lançamento (um por empresa) por este campo.
      campaignGroup: el.campaignGroup || null,
    };
    });

    console.log(`[LinkedIn Campaigns List] Returned ${campaigns.length} campaigns`);
    return c.json({
      campaigns,
      currency: integration.selected_ad_account_currency || "USD",
      adAccountName: integration.selected_ad_account_name || null,
    });
  } catch (err: any) {
    console.log("[LinkedIn Campaigns List] Erro:", err.message);
    return c.json({ campaigns: [], error: "Não foi possível falar com o LinkedIn agora. Tente de novo em instantes." }, 502);
  }
});

// ================================================
// LinkedIn — Editar campanha publicada (um grupo = uma campanha por empresa)
// ================================================
// DE ONDE VÊM OS DADOS DA TELA: do próprio LinkedIn, não do KV.
//   - O KV do publish (`campaign_group:<id do lançamento>`, `campaign:<id>`,
//     `maestro_campaign:<id>`) é chaveado pelo id do LANÇAMENTO no Maestro, não
//     pelo id do grupo no LinkedIn, e não guarda o targetingCriteria nem o
//     término atual. Não dá para montar a tela com ele.
//   - `campaigns-list` não traz targetingCriteria nem objetivo.
//   - Então: GET do grupo (/rest/adAccounts/{conta}/adCampaignGroups/{id}) e
//     busca das campanhas do grupo (q=search por campaignGroup) com os campos
//     que a tela precisa. É o estado real, inclusive o que alguém mudou direto
//     no Campaign Manager.
//   - Nomes de localização e cargo: o targetingCriteria só tem URNs. O servidor
//     tenta resolver por /rest/adTargetingEntities?q=urns (melhor esforço; se
//     falhar, a tela mostra o id). Senioridade, função e experiência têm lista
//     fixa no front.
// Ao salvar, o KV é atualizado onde o publish grava esses dados (nome,
// orçamento e término), para o resto do protótipo não mostrar o valor antigo.

function groupUrnOf(id: string): string {
  return id.startsWith("urn:") ? id : `urn:li:sponsoredCampaignGroup:${id}`;
}
function campaignUrnOf(id: string): string {
  return id.startsWith("urn:") ? id : `urn:li:sponsoredCampaign:${id}`;
}
function accountPathOf(adAccountId: string): string {
  const s = String(adAccountId);
  return s.startsWith("urn:") ? s.split(":").pop()! : s;
}

const EDIT_CAMPAIGN_FIELDS = "id,name,status,campaignGroup,dailyBudget,totalBudget,runSchedule,objectiveType,costType,type,targetingCriteria";

async function fetchLiveCampaign(accessToken: string, accountPath: string, campaignId: string): Promise<any | null> {
  const id = campaignId.startsWith("urn:") ? campaignId.split(":").pop() : campaignId;
  const res = await fetchWithRetry(
    `https://api.linkedin.com/rest/adAccounts/${accountPath}/adCampaigns/${id}`,
    { headers: linkedInHeaders(accessToken) },
    "Edit: GET campaign",
  );
  if (!res.ok) {
    console.log(`[Edit] GET campaign ${id} falhou ${res.status}: ${await res.text()}`);
    return null;
  }
  return await res.json();
}

/** URNs de localização e cargo do público, para pedir os nomes ao LinkedIn. */
function namedUrnsOf(criteria: any): string[] {
  const out: string[] = [];
  const facets = ["urn:li:adTargetingFacet:locations", "urn:li:adTargetingFacet:titles"];
  for (const clause of criteria?.include?.and ?? []) {
    for (const f of facets) if (Array.isArray(clause?.or?.[f])) out.push(...clause.or[f]);
  }
  for (const f of facets) if (Array.isArray(criteria?.exclude?.or?.[f])) out.push(...criteria.exclude.or[f]);
  return out;
}

app.get("/make-server-a4d5bbe0/linkedin/campaign-groups/:groupId/edit-data", async (c) => {
  try {
    const { accessToken, integration } = await requireLinkedIn();
    const adAccountId = integration.selected_ad_account_id;
    if (!adAccountId) return c.json({ error: "Nenhuma conta de anúncios selecionada" }, 400);
    const accountPath = accountPathOf(adAccountId);
    const groupId = c.req.param("groupId").split(":").pop()!;
    const groupUrn = groupUrnOf(groupId);

    const gRes = await fetchWithRetry(
      `https://api.linkedin.com/rest/adAccounts/${accountPath}/adCampaignGroups/${groupId}`,
      { headers: linkedInHeaders(accessToken) },
      "Edit: GET group",
    );
    if (gRes.status === 404) return c.json({ error: "Grupo de campanhas não encontrado nesta conta de anúncios" }, 404);
    if (!gRes.ok) {
      const t = await gRes.text();
      return c.json({ error: `LinkedIn API ${gRes.status}: ${t}` }, gRes.status >= 500 ? 502 : 400);
    }
    const group = await gRes.json();

    // Rest.li 2.0: só a URN vai codificada dentro da expressão de busca.
    const searchExpr = `(campaignGroup:(values:List(${encodeURIComponent(groupUrn)})),status:(values:List(ACTIVE,PAUSED,DRAFT)))`;
    const cRes = await fetchWithRetry(
      `https://api.linkedin.com/rest/adAccounts/${accountPath}/adCampaigns?q=search&search=${searchExpr}&fields=${EDIT_CAMPAIGN_FIELDS}&count=100`,
      { headers: linkedInHeaders(accessToken) },
      "Edit: search campaigns",
    );
    if (!cRes.ok) {
      const t = await cRes.text();
      return c.json({ error: `LinkedIn API ${cRes.status}: ${t}` }, cRes.status >= 500 ? 502 : 400);
    }
    const campaigns = ((await cRes.json()).elements || []).filter((el: any) => !el.campaignGroup || el.campaignGroup === groupUrn);
    if (campaigns.length === 0) return c.json({ error: "Este grupo não tem campanhas que possam ser editadas" }, 404);

    // Nomes das localizações e cargos (melhor esforço).
    const entityNames: Record<string, string> = {};
    const urns = [...new Set(campaigns.flatMap((el: any) => namedUrnsOf(el.targetingCriteria)))] as string[];
    if (urns.length > 0) {
      try {
        const list = urns.map((u) => encodeURIComponent(u)).join(",");
        const eRes = await fetch(
          `https://api.linkedin.com/rest/adTargetingEntities?q=urns&urns=List(${list})&locale=(language:pt,country:BR)`,
          { headers: linkedInHeaders(accessToken) },
        );
        if (eRes.ok) {
          for (const el of (await eRes.json()).elements || []) if (el?.urn && el?.name) entityNames[el.urn] = el.name;
        } else {
          console.log(`[Edit] adTargetingEntities ${eRes.status}: ${await eRes.text()}`);
        }
      } catch (err: any) {
        console.log("[Edit] adTargetingEntities erro:", err.message);
      }
    }

    return c.json({
      group: {
        id: String(group.id ?? groupId),
        urn: groupUrn,
        name: group.name,
        status: group.status,
        runSchedule: group.runSchedule || null,
        dailyBudget: group.dailyBudget || null,
        totalBudget: group.totalBudget || null,
      },
      campaigns: campaigns.map((el: any) => ({
        id: String(el.id),
        name: el.name,
        status: el.status,
        campaignGroup: el.campaignGroup || null,
        dailyBudget: el.dailyBudget || null,
        totalBudget: el.totalBudget || null,
        runSchedule: el.runSchedule || null,
        objectiveType: el.objectiveType || null,
        costType: el.costType || null,
        targetingCriteria: el.targetingCriteria || null,
      })),
      entityNames,
      adAccountName: integration.selected_ad_account_name || null,
      currency: integration.selected_ad_account_currency || "USD",
    });
  } catch (err: any) {
    if (err.message === "UNAUTHORIZED") return c.json({ error: "LinkedIn não conectado" }, 401);
    console.log("[Edit] edit-data erro:", err.message);
    return c.json({ error: `Erro interno: ${err.message}` }, 500);
  }
});

// Atualiza o KV gravado pelo publish para refletir o que mudou no LinkedIn.
async function syncEditToKv(groupId: string, updates: CampaignUpdateInput[], okIds: Set<string>, group?: GroupUpdateInput, groupOk?: boolean) {
  try {
    const sameId = (a: unknown, b: string) => a != null && String(a).split(":").pop() === b.split(":").pop();
    const now = new Date().toISOString();
    const maestro = await kv.getByPrefix("maestro_campaign:");
    for (const rec of maestro) {
      const u = updates.find((x) => okIds.has(x.campaign_id) && sameId(rec?.linkedin_campaign_id, x.campaign_id));
      if (!u) continue;
      if (u.name !== undefined) rec.name = u.name;
      if (u.budget_amount !== undefined) rec.budget_amount = u.budget_amount;
      if (u.end_date !== undefined) rec.end_date = u.end_date;
      if (group?.name !== undefined && groupOk) rec.campaign_group = group.name;
      rec.updated_at = now;
      await kv.set(`maestro_campaign:${rec.id}`, rec);
    }
    const camps = await kv.getByPrefix("campaign:");
    for (const rec of camps) {
      const u = updates.find((x) => okIds.has(x.campaign_id) && sameId(rec?.linkedin_id, x.campaign_id));
      if (!u || !rec?.campaign_id) continue;
      if (u.name !== undefined) rec.name = u.name;
      rec.updated_at = now;
      await kv.set(`campaign:${rec.campaign_id}`, rec);
    }
    if (group && groupOk) {
      const groups = await kv.getByPrefix("campaign_group:");
      for (const rec of groups) {
        if (!rec?.campaign_id || !sameId(rec?.linkedin_id, groupId)) continue;
        if (group.name !== undefined) rec.name = group.name;
        if (group.budget_amount !== undefined) rec.budget_amount = group.budget_amount;
        rec.updated_at = now;
        await kv.set(`campaign_group:${rec.campaign_id}`, rec);
      }
    }
  } catch (err: any) {
    // O LinkedIn já foi atualizado; o KV é só espelho. Não derruba a resposta.
    console.log("[Edit] Falha ao atualizar o KV:", err.message);
  }
}

app.post("/make-server-a4d5bbe0/linkedin/campaigns/update", async (c) => {
  try {
    const body = (await c.req.json()) as UpdateRequest;

    // 1. Regras que não dependem do LinkedIn. Qualquer problema recusa tudo.
    const today = todayIso();
    const invalid = validateUpdateRequest(body, today);
    if (invalid.general.length > 0 || invalid.campaigns.length > 0) {
      const first = invalid.general[0] ?? invalid.campaigns[0].problems[0];
      return c.json({ success: false, error: first, problems: invalid }, 422);
    }

    const { accessToken, integration } = await requireLinkedIn();
    const adAccountId = integration.selected_ad_account_id;
    if (!adAccountId) return c.json({ error: "Nenhuma conta de anúncios selecionada" }, 400);
    const accountPath = accountPathOf(adAccountId);
    const groupId = String(body.group_id).split(":").pop()!;
    const groupUrn = groupUrnOf(groupId);
    const currency = body.currency || integration.selected_ad_account_currency || "USD";

    // 2. Confere cada campanha como está no LinkedIn ANTES de gravar qualquer
    //    coisa: é do grupo e o público novo mantém a mesma empresa.
    const live = await Promise.all(body.campaigns.map((u) => fetchLiveCampaign(accessToken, accountPath, u.campaign_id).catch(() => null)));
    const liveProblems: CampaignProblems[] = [];
    body.campaigns.forEach((u, i) => {
      const p = liveCampaignProblem(live[i], u, groupUrn);
      if (p) liveProblems.push({ campaign_id: u.campaign_id, company_name: u.company_name || "", problems: [p] });
    });
    if (liveProblems.length > 0) {
      return c.json({ success: false, error: liveProblems[0].problems[0], problems: { general: [], campaigns: liveProblems } }, 422);
    }

    // 3. Grupo primeiro: o teto e o término do grupo precisam comportar as
    //    campanhas, senão o LinkedIn recusa (ou corta o gasto) delas.
    let groupResult: { success: boolean; error?: string } | null = null;
    const groupPatch = buildGroupPatch(body.group, currency);
    if (groupPatch) {
      const res = await fetchWithRetry(
        `https://api.linkedin.com/rest/adCampaignGroups/${encodeURIComponent(groupUrn)}`,
        { method: "POST", headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }), body: JSON.stringify(groupPatch) },
        "Edit: PATCH group",
      );
      groupResult = res.ok ? { success: true } : { success: false, error: `LinkedIn API ${res.status}: ${await res.text()}` };
      await auditLog(groupId, "edit-group", { status: res.ok ? "success" : "error", patch: groupPatch, error: groupResult.error });
    }

    // 4. Uma campanha por vez; o resultado volta por empresa.
    const results: Array<{ campaign_id: string; success: boolean; error?: string }> = [];
    for (const u of body.campaigns) {
      if (groupResult && !groupResult.success) {
        results.push({ campaign_id: u.campaign_id, success: false, error: "O grupo não foi atualizado no LinkedIn, então esta empresa ficou como estava." });
        continue;
      }
      const patch = buildCampaignPatch(u, currency);
      if (!patch) { results.push({ campaign_id: u.campaign_id, success: true }); continue; }
      try {
        const res = await fetchWithRetry(
          `https://api.linkedin.com/rest/adCampaigns/${encodeURIComponent(campaignUrnOf(u.campaign_id))}`,
          { method: "POST", headers: linkedInHeaders(accessToken, { "X-RestLi-Method": "PARTIAL_UPDATE" }), body: JSON.stringify(patch) },
          "Edit: PATCH campaign",
        );
        const error = res.ok ? undefined : `LinkedIn API ${res.status}: ${await res.text()}`;
        results.push({ campaign_id: u.campaign_id, success: res.ok, error });
        await auditLog(u.campaign_id, "edit-campaign", { status: res.ok ? "success" : "error", patch, error });
      } catch (err: any) {
        results.push({ campaign_id: u.campaign_id, success: false, error: `Erro de rede: ${err.message}` });
      }
    }

    const okIds = new Set(results.filter((r) => r.success).map((r) => r.campaign_id));
    await syncEditToKv(groupId, body.campaigns, okIds, body.group, groupResult?.success ?? false);

    const okCount = okIds.size;
    return c.json({
      success: okCount === results.length && (groupResult?.success ?? true),
      partial: okCount > 0 && okCount < results.length,
      group: groupResult,
      results,
    });
  } catch (err: any) {
    if (err.message === "UNAUTHORIZED") return c.json({ error: "LinkedIn não conectado" }, 401);
    console.log("[Edit] update erro:", err.message);
    return c.json({ success: false, error: `Erro interno: ${err.message}` }, 500);
  }
});

// ================================================
// LinkedIn — Campaign Analytics Summary (for list)
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/campaign-analytics-summary", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const campaignId = c.req.query("campaignId");
    if (!campaignId) {
      return c.json({ error: "campaignId é obrigatório" }, 400);
    }

    const accessToken = integration.access_token;
    const campaignUrn = `urn:li:sponsoredCampaign:${campaignId}`;

    const now = new Date();
    const start = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
    const dateRangeParam = `(start:(year:${start.getFullYear()},month:${start.getMonth() + 1},day:${start.getDate()}),end:(year:${now.getFullYear()},month:${now.getMonth() + 1},day:${now.getDate()}))`;

    const endpoint = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=ALL&dateRange=${dateRangeParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=impressions,clicks,costInLocalCurrency`;

    console.log(`[Campaign Analytics Summary] GET for campaign ${campaignId}`);
    const response = await fetch(endpoint, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "LinkedIn-Version": "202602",
        "X-Restli-Protocol-Version": "2.0.0",
      },
    });

    if (!response.ok) {
      const errText = await response.text();
      console.log(`[Campaign Analytics Summary] API error ${response.status}: ${errText}`);
      return c.json({ impressions: 0, clicks: 0, ctr: "0", cost: 0, currency: integration.selected_ad_account_currency || "USD" });
    }

    const data = await response.json();
    const el = (data.elements || [])[0];
    if (!el) {
      return c.json({ impressions: 0, clicks: 0, ctr: "0", cost: 0, currency: integration.selected_ad_account_currency || "USD" });
    }

    const impressions = el.impressions || 0;
    const clicks = el.clicks || 0;
    const cost = parseFloat(el.costInLocalCurrency || "0");
    const ctr = impressions > 0 ? ((clicks / impressions) * 100).toFixed(2) : "0";

    return c.json({ impressions, clicks, ctr, cost, currency: integration.selected_ad_account_currency || "USD" });
  } catch (err: any) {
    console.log("[Campaign Analytics Summary] Erro:", err.message);
    return c.json({ impressions: 0, clicks: 0, ctr: "0", cost: 0, error: err.message });
  }
});

// ================================================
// LinkedIn — Campaign Analytics (detailed + time series)
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/campaign-analytics", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const campaignId = c.req.query("campaignId");
    const dateRange = c.req.query("dateRange") || "all";
    if (!campaignId) {
      return c.json({ error: "campaignId é obrigatório" }, 400);
    }

    const accessToken = integration.access_token;
    const campaignUrn = `urn:li:sponsoredCampaign:${campaignId}`;
    const currency = integration.selected_ad_account_currency || "USD";

    const now = new Date();
    // Padrão: vida da campanha (do início dela até hoje), não 30 dias fixos.
    const start = analyticsWindowStart(dateRange, c.req.query("start"), now);
    const daysBack = Math.max(1, Math.ceil((now.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)));
    const dateRangeParam = `(start:(year:${start.getFullYear()},month:${start.getMonth() + 1},day:${start.getDate()}),end:(year:${now.getFullYear()},month:${now.getMonth() + 1},day:${now.getDate()}))`;

    const liHeaders = {
      Authorization: `Bearer ${accessToken}`,
      "LinkedIn-Version": "202602",
      "X-Restli-Protocol-Version": "2.0.0",
    };

    const totalEndpoint = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=ALL&dateRange=${dateRangeParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions,landingPageClicks,dateRange`;
    const dailyEndpoint = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=DAILY&dateRange=${dateRangeParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=impressions,clicks,costInLocalCurrency,dateRange`;

    const prevStart = new Date(start.getTime() - daysBack * 24 * 60 * 60 * 1000);
    const prevDateRangeParam = `(start:(year:${prevStart.getFullYear()},month:${prevStart.getMonth() + 1},day:${prevStart.getDate()}),end:(year:${start.getFullYear()},month:${start.getMonth() + 1},day:${start.getDate()}))`;
    const prevEndpoint = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=ALL&dateRange=${prevDateRangeParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=impressions,clicks,costInLocalCurrency,externalWebsiteConversions`;

    console.log(`[Campaign Analytics] Fetching totals+daily+prev for campaign ${campaignId} range=${dateRange}`);

    const [totalRes, dailyRes, prevRes] = await Promise.all([
      fetch(totalEndpoint, { headers: liHeaders }),
      fetch(dailyEndpoint, { headers: liHeaders }),
      fetch(prevEndpoint, { headers: liHeaders }),
    ]);

    let impressions = 0, clicks = 0, cost = 0, conversions = 0;
    if (totalRes.ok) {
      const totalData = await totalRes.json();
      const el = (totalData.elements || [])[0];
      if (el) {
        impressions = el.impressions || 0;
        clicks = el.clicks || 0;
        cost = parseFloat(el.costInLocalCurrency || "0");
        conversions = el.externalWebsiteConversions || 0;
      }
    } else {
      const errText = await totalRes.text();
      console.log(`[Campaign Analytics] Total endpoint error: ${errText}`);
    }

    const ctr = impressions > 0 ? ((clicks / impressions) * 100).toFixed(2) + "%" : "0%";
    const cpc = clicks > 0 ? (cost / clicks).toFixed(2) : "0";

    let timeSeries: any[] = [];
    if (dailyRes.ok) {
      const dailyData = await dailyRes.json();
      timeSeries = (dailyData.elements || []).map((el: any) => {
        const dr = el.dateRange?.start;
        const dateStr = dr
          ? `${dr.year}-${String(dr.month).padStart(2, "0")}-${String(dr.day).padStart(2, "0")}`
          : "";
        return { date: dateStr, impressions: el.impressions || 0, clicks: el.clicks || 0 };
      }).sort((a: any, b: any) => a.date.localeCompare(b.date));
    } else {
      const errText = await dailyRes.text();
      console.log(`[Campaign Analytics] Daily endpoint error: ${errText}`);
    }

    let prevImpressions = 0, prevClicks = 0, prevCost = 0, prevConversions = 0;
    let hasPrevData = false;
    if (prevRes.ok) {
      const prevData = await prevRes.json();
      const el = (prevData.elements || [])[0];
      if (el) {
        hasPrevData = true;
        prevImpressions = el.impressions || 0;
        prevClicks = el.clicks || 0;
        prevCost = parseFloat(el.costInLocalCurrency || "0");
        prevConversions = el.externalWebsiteConversions || 0;
      }
    }

    const calcChange = (curr: number, prev: number) => {
      if (!hasPrevData || prev === 0) return null;
      return (((curr - prev) / prev) * 100).toFixed(1);
    };

    return c.json({
      impressions, clicks, cost, ctr, cpc, conversions, currency, timeSeries,
      changes: {
        impressions: calcChange(impressions, prevImpressions),
        clicks: calcChange(clicks, prevClicks),
        cost: calcChange(cost, prevCost),
        conversions: calcChange(conversions, prevConversions),
      },
    });
  } catch (err: any) {
    console.log("[Campaign Analytics] Erro:", err.message);
    return c.json({
      impressions: 0, clicks: 0, cost: 0, ctr: "0%", cpc: "0",
      conversions: 0, currency: "USD", timeSeries: [], changes: {},
      error: err.message,
    });
  }
});

// ================================================
// LinkedIn — Campaign Analytics Full (rich metrics)
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/campaign-analytics-full", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ error: "LinkedIn não conectado" }, 401);
    }

    const campaignId = c.req.query("campaignId");
    const dateRange = c.req.query("dateRange") || "all";
    if (!campaignId) {
      return c.json({ error: "campaignId é obrigatório" }, 400);
    }

    const accessToken = integration.access_token;
    const campaignUrn = `urn:li:sponsoredCampaign:${campaignId}`;
    const currency = integration.selected_ad_account_currency || "USD";

    const now = new Date();
    // Padrão: vida da campanha (do início dela até hoje), não 30 dias fixos.
    const start = analyticsWindowStart(dateRange, c.req.query("start"), now);
    const daysBack = Math.max(1, Math.ceil((now.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)));
    const drParam = `(start:(year:${start.getFullYear()},month:${start.getMonth() + 1},day:${start.getDate()}),end:(year:${now.getFullYear()},month:${now.getMonth() + 1},day:${now.getDate()}))`;

    const liHeaders = {
      Authorization: `Bearer ${accessToken}`,
      "LinkedIn-Version": "202602",
      "X-Restli-Protocol-Version": "2.0.0",
    };

    const allFields = "impressions,clicks,landingPageClicks,likes,shares,comments,follows,costInLocalCurrency,externalWebsiteConversions,externalWebsitePostClickConversions,externalWebsitePostViewConversions,oneClickLeads,oneClickLeadFormOpens,viralImpressions,viralClicks,viralLikes,viralShares,approximateMemberReach,cardClicks,cardImpressions";
    const dailyFields = "impressions,clicks,costInLocalCurrency,likes,shares,dateRange";

    const totalUrl = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=ALL&dateRange=${drParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=${allFields}`;
    const dailyUrl = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=DAILY&dateRange=${drParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=${dailyFields}`;

    const prevStart = new Date(start.getTime() - daysBack * 24 * 60 * 60 * 1000);
    const prevDrParam = `(start:(year:${prevStart.getFullYear()},month:${prevStart.getMonth() + 1},day:${prevStart.getDate()}),end:(year:${start.getFullYear()},month:${start.getMonth() + 1},day:${start.getDate()}))`;
    const prevUrl = `https://api.linkedin.com/rest/adAnalytics?q=statistics&pivots=List(CAMPAIGN)&timeGranularity=ALL&dateRange=${prevDrParam}&campaigns=List(${encodeURIComponent(campaignUrn)})&fields=${allFields}`;

    console.log(`[Campaign Analytics Full] campaign=${campaignId} range=${dateRange}`);

    const [totalRes, dailyRes, prevRes] = await Promise.all([
      fetch(totalUrl, { headers: liHeaders }),
      fetch(dailyUrl, { headers: liHeaders }),
      fetch(prevUrl, { headers: liHeaders }),
    ]);

    const extract = (el: any) => ({
      impressions: el?.impressions || 0,
      clicks: el?.clicks || 0,
      landingPageClicks: el?.landingPageClicks || 0,
      likes: el?.likes || 0,
      shares: el?.shares || 0,
      comments: el?.comments || 0,
      follows: el?.follows || 0,
      costInLocalCurrency: parseFloat(el?.costInLocalCurrency || "0"),
      externalWebsiteConversions: el?.externalWebsiteConversions || 0,
      externalWebsitePostClickConversions: el?.externalWebsitePostClickConversions || 0,
      externalWebsitePostViewConversions: el?.externalWebsitePostViewConversions || 0,
      oneClickLeads: el?.oneClickLeads || 0,
      oneClickLeadFormOpens: el?.oneClickLeadFormOpens || 0,
      viralImpressions: el?.viralImpressions || 0,
      viralClicks: el?.viralClicks || 0,
      viralLikes: el?.viralLikes || 0,
      viralShares: el?.viralShares || 0,
      approximateMemberReach: el?.approximateMemberReach || 0,
      cardClicks: el?.cardClicks || 0,
      cardImpressions: el?.cardImpressions || 0,
    });

    let metrics = extract(null);
    if (totalRes.ok) {
      const d = await totalRes.json();
      metrics = extract((d.elements || [])[0]);
    } else {
      console.log(`[Campaign Analytics Full] Total error: ${await totalRes.text()}`);
    }

    const m = metrics;
    const ctr = m.impressions > 0 ? ((m.clicks / m.impressions) * 100).toFixed(2) : "0";
    const cpc = m.clicks > 0 ? (m.costInLocalCurrency / m.clicks).toFixed(2) : "0";
    const cpm = m.impressions > 0 ? ((m.costInLocalCurrency / m.impressions) * 1000).toFixed(2) : "0";
    const engagementRate = m.impressions > 0 ? (((m.clicks + m.likes + m.comments + m.shares + m.follows) / m.impressions) * 100).toFixed(2) : "0";
    const cpl = m.oneClickLeads > 0 ? (m.costInLocalCurrency / m.oneClickLeads).toFixed(2) : null;
    const postClickConvRate = m.clicks > 0 ? ((m.externalWebsitePostClickConversions / m.clicks) * 100).toFixed(2) : "0";
    const viralAmplification = m.impressions > 0 ? ((m.viralImpressions / m.impressions) * 100).toFixed(2) : "0";

    let timeSeries: any[] = [];
    if (dailyRes.ok) {
      const dd = await dailyRes.json();
      timeSeries = (dd.elements || []).map((el: any) => {
        const dr = el.dateRange?.start;
        const dateStr = dr ? `${dr.year}-${String(dr.month).padStart(2, "0")}-${String(dr.day).padStart(2, "0")}` : "";
        return {
          date: dateStr,
          impressions: el.impressions || 0,
          clicks: el.clicks || 0,
          cost: parseFloat(el.costInLocalCurrency || "0"),
          likes: el.likes || 0,
          shares: el.shares || 0,
        };
      }).sort((a: any, b: any) => a.date.localeCompare(b.date));
    } else {
      console.log(`[Campaign Analytics Full] Daily error: ${await dailyRes.text()}`);
    }

    let prevMetrics = extract(null);
    let hasPrev = false;
    if (prevRes.ok) {
      const pd = await prevRes.json();
      const pe = (pd.elements || [])[0];
      if (pe) { prevMetrics = extract(pe); hasPrev = true; }
    }

    const pct = (curr: number, prev: number) => {
      if (!hasPrev || prev === 0) return null;
      return (((curr - prev) / prev) * 100).toFixed(1);
    };

    const delta: Record<string, string | null> = {
      impressions: pct(m.impressions, prevMetrics.impressions),
      clicks: pct(m.clicks, prevMetrics.clicks),
      cost: pct(m.costInLocalCurrency, prevMetrics.costInLocalCurrency),
      likes: pct(m.likes, prevMetrics.likes),
      shares: pct(m.shares, prevMetrics.shares),
      comments: pct(m.comments, prevMetrics.comments),
      follows: pct(m.follows, prevMetrics.follows),
      conversions: pct(m.externalWebsiteConversions, prevMetrics.externalWebsiteConversions),
      oneClickLeads: pct(m.oneClickLeads, prevMetrics.oneClickLeads),
      viralImpressions: pct(m.viralImpressions, prevMetrics.viralImpressions),
      reach: pct(m.approximateMemberReach, prevMetrics.approximateMemberReach),
    };

    return c.json({
      ...m,
      ctr, cpc, cpm, engagementRate, cpl, postClickConvRate, viralAmplification,
      timeSeries, delta, currency,
    });
  } catch (err: any) {
    console.log("[Campaign Analytics Full] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ================================================
// LinkedIn — Campaign Comments
// ================================================
app.get("/make-server-a4d5bbe0/linkedin/campaign-comments", async (c) => {
  try {
    const integration = await getLinkedInIntegration();
    if (!integration || integration.status !== "connected") {
      return c.json({ comments: [], total: 0, error: "LinkedIn não conectado" });
    }

    const campaignId = c.req.query("campaignId");
    if (!campaignId) {
      return c.json({ comments: [], total: 0, error: "campaignId é obrigatório" });
    }

    const accessToken = integration.access_token;
    const campaignUrn = `urn:li:sponsoredCampaign:${campaignId}`;
    const liHeaders = {
      Authorization: `Bearer ${accessToken}`,
      "LinkedIn-Version": "202504",
      "X-Restli-Protocol-Version": "2.0.0",
    };

    console.log(`[Campaign Comments] Fetching creatives for campaign ${campaignId}`);
    const creativesUrl = `https://api.linkedin.com/rest/adCreatives?q=search&search=(campaign:(values:List(${encodeURIComponent(campaignUrn)})))`;
    const creativesRes = await fetch(creativesUrl, { headers: liHeaders });

    if (!creativesRes.ok) {
      const errText = await creativesRes.text();
      console.log(`[Campaign Comments] Creatives error: ${errText}`);
      return c.json({ comments: [], total: 0, error: `Erro ao buscar creatives: ${creativesRes.status}` });
    }

    const creativesData = await creativesRes.json();
    const creatives = creativesData.elements || [];
    if (creatives.length === 0) {
      return c.json({ comments: [], total: 0, error: "Nenhum creative encontrado para esta campanha" });
    }

    const creative = creatives[0];
    let postUrn: string | null = null;
    if (creative.content?.reference) {
      postUrn = creative.content.reference;
    } else if (creative.content?.inlineContent) {
      postUrn = creative.content.inlineContent?.share || null;
    } else if (creative.reference) {
      postUrn = creative.reference;
    }

    if (!postUrn) {
      console.log(`[Campaign Comments] Creative structure:`, JSON.stringify(creative).slice(0, 500));
      return c.json({ comments: [], total: 0, error: "Não foi possível extrair o post URN do creative" });
    }

    console.log(`[Campaign Comments] Post URN: ${postUrn}`);

    const commentsUrl = `https://api.linkedin.com/rest/socialActions/${encodeURIComponent(postUrn)}/comments`;
    const commentsRes = await fetch(commentsUrl, { headers: liHeaders });

    if (!commentsRes.ok) {
      const errText = await commentsRes.text();
      console.log(`[Campaign Comments] Comments error: ${errText}`);
      return c.json({ comments: [], total: 0, post_urn: postUrn, error: `Erro ao buscar comentários: ${commentsRes.status}` });
    }

    const commentsData = await commentsRes.json();
    const rawComments = commentsData.elements || [];

    const comments = rawComments.map((comment: any) => ({
      id: comment["$URN"] || comment.id || "",
      author_name: comment.actor?.name || null,
      author_title: comment.actor?.headline || null,
      text: comment.message?.text || comment.comment || "",
      created_at: comment.created?.time ? new Date(comment.created.time).toISOString() : new Date().toISOString(),
      likes_count: comment.likesSummary?.totalLikes || 0,
      is_reply: !!comment.parentComment,
      parent_comment_id: comment.parentComment || null,
    }));

    return c.json({
      post_urn: postUrn,
      comments,
      total: comments.length,
    });
  } catch (err: any) {
    console.log("[Campaign Comments] Erro:", err.message);
    return c.json({ comments: [], total: 0, error: err.message });
  }
});

// ================================================
// AI — Gemini-powered creative generation
// ================================================
// We extract a "Brand Brief" from each target company's URL (visual cues +
// messaging themes), but the *tone of voice* always comes from the Maestro
// client (the person running the campaign). Brief feeds copy + image
// generation so the creatives reference the target while keeping the
// client's own voice.

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_TEXT_MODEL = "gemini-2.5-flash";

async function callGeminiText(opts: {
  systemInstruction?: string;
  prompt: string;
  responseSchema?: any;
}): Promise<any> {
  if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY não configurada no servidor");
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TEXT_MODEL}:generateContent?key=${GEMINI_KEY}`;
  const body: any = {
    contents: [{ role: "user", parts: [{ text: opts.prompt }] }],
    generationConfig: {
      temperature: 0.7,
    },
  };
  if (opts.systemInstruction) {
    body.systemInstruction = { parts: [{ text: opts.systemInstruction }] };
  }
  if (opts.responseSchema) {
    body.generationConfig.responseMimeType = "application/json";
    body.generationConfig.responseSchema = opts.responseSchema;
  }
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini text ${res.status}: ${errText.slice(0, 500)}`);
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (opts.responseSchema) {
    try {
      return JSON.parse(text);
    } catch (_e) {
      throw new Error(`Gemini retornou JSON inválido: ${text.slice(0, 300)}`);
    }
  }
  return text;
}


// Quick scrape of a company homepage — title, meta description, OG tags,
// first H1/H2/H3 and a chunk of visible text. Bounded so unfriendly sites
// (Cloudflare walls, JS-only renders) degrade to "limited signals" instead
// of hanging the request.
async function scrapeCompanySignals(rawUrl: string): Promise<{
  url: string;
  title: string;
  description: string;
  og_title: string;
  og_description: string;
  og_image: string;
  headings: string[];
  body_excerpt: string;
}> {
  let normalized = rawUrl.trim();
  if (!/^https?:\/\//i.test(normalized)) normalized = `https://${normalized}`;
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(normalized, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MaestroBot/1.0; +https://maestro.abm)" },
      redirect: "follow",
    });
    const html = (await res.text()).slice(0, 80_000);
    const pick = (re: RegExp) => (html.match(re)?.[1] || "").trim();
    const title = pick(/<title[^>]*>([^<]+)<\/title>/i);
    const description = pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const og_title = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const og_description = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i);
    const og_image = pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
    const headings = Array.from(html.matchAll(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/gi))
      .slice(0, 12)
      .map((m) => m[1].replace(/<[^>]+>/g, "").trim())
      .filter((s) => s.length > 0 && s.length < 200);
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const body_excerpt = text.slice(0, 4000);
    return { url: normalized, title, description, og_title, og_description, og_image, headings, body_excerpt };
  } finally {
    clearTimeout(timeoutId);
  }
}

// ---------- /ai/brand-brief ----------
app.post("/make-server-a4d5bbe0/ai/brand-brief", async (c) => {
  try {
    const { company_url, company_name, company_domain, force_refresh } = await c.req.json();
    const lookupKey = (company_domain || company_url || company_name || "").toLowerCase();
    if (!lookupKey) {
      return c.json({ error: "company_url, company_domain ou company_name é obrigatório" }, 400);
    }
    const cacheKey = `brand_brief:${lookupKey}`;
    if (!force_refresh) {
      const cached = await kv.get(cacheKey);
      if (cached?.generated_at) {
        console.log(`[Brand Brief] Cache hit for ${lookupKey}`);
        return c.json(cached);
      }
    }

    let signals: any = null;
    let scrape_status: "ok" | "limited" = "ok";
    if (company_url || company_domain) {
      try {
        signals = await scrapeCompanySignals(company_url || company_domain);
      } catch (err: any) {
        console.log(`[Brand Brief] Scrape failed: ${err.message}`);
        scrape_status = "limited";
      }
    } else {
      scrape_status = "limited";
    }

    const briefSchema = {
      type: "object",
      properties: {
        industry: { type: "string" },
        value_proposition: { type: "string" },
        visual_style_keywords: { type: "array", items: { type: "string" } },
        primary_colors: { type: "array", items: { type: "string" } },
        key_messaging_themes: { type: "array", items: { type: "string" } },
        target_persona_hint: { type: "string" },
      },
      required: ["industry", "value_proposition", "visual_style_keywords", "primary_colors", "key_messaging_themes", "target_persona_hint"],
    };

    const promptParts = [
      `Empresa-alvo: ${company_name || "(nome não fornecido)"}`,
      company_url ? `URL: ${company_url}` : "",
      company_domain ? `Domínio: ${company_domain}` : "",
      signals ? `\nSinais coletados do site:` : "\n(Sem acesso ao site — infira a partir do nome.)",
      signals?.title ? `Título: ${signals.title}` : "",
      signals?.description ? `Meta description: ${signals.description}` : "",
      signals?.og_title ? `OG title: ${signals.og_title}` : "",
      signals?.og_description ? `OG description: ${signals.og_description}` : "",
      signals?.headings?.length ? `Headings principais: ${signals.headings.join(" | ")}` : "",
      signals?.body_excerpt ? `Trecho do conteúdo: ${signals.body_excerpt.slice(0, 1500)}` : "",
    ].filter(Boolean).join("\n");

    const systemInstruction = `Você é um analista de marca. Dado um nome de empresa e sinais do site institucional dela, devolva um JSON estruturado descrevendo a identidade visual e a mensagem da empresa.

Diretrizes:
- "industry": setor primário (ex: "Cloud Infrastructure", "Fintech B2B").
- "value_proposition": uma frase curta (até 14 palavras) com a proposta de valor da empresa.
- "visual_style_keywords": 3-6 palavras-chave para o estilo visual (ex: "minimalist", "geometric", "tech", "warm", "high-contrast"). Em inglês.
- "primary_colors": 2-4 cores em hex (#RRGGBB), as cores dominantes da marca. Se os sinais não mostrarem as cores, devolva lista vazia. Não invente.
- "key_messaging_themes": 3-5 temas centrais da comunicação (ex: "developer productivity", "compliance-first", "real-time data"). Em inglês.
- "target_persona_hint": 1 frase descrevendo o tipo de pessoa-alvo da empresa (ex: "Engineering leaders at Series B+ startups").

NÃO inclua "tone_of_voice" — o tom de voz não é da empresa-alvo. Você está analisando a empresa-alvo apenas para entender o contexto da mensagem.
Responda só com os valores pedidos. Sem comentários, sem oferecer ajuda, sem markdown. Campo que você não conseguir extrair fica vazio.`;

    const generated = await callGeminiText({
      systemInstruction,
      prompt: promptParts,
      responseSchema: briefSchema,
    });

    // Nada da resposta crua do modelo sai daqui: só os campos do schema, já
    // limpos. Sem nenhum campo útil é falha (422) e NÃO vai para o cache —
    // senão o lixo voltaria em toda chamada seguinte.
    const { brief, missing, usable } = sanitizeBrandBrief(generated);
    const label = company_name || company_domain || company_url;
    if (!usable) {
      return c.json({
        error: `Não conseguimos analisar a marca de ${label}. Preencha manualmente setor, proposta de valor e temas no Brand Brief.`,
        missing,
      }, 422);
    }
    const result = {
      ...brief,
      missing_fields: missing,
      scrape_status,
      source_url: signals?.url || company_url || null,
      og_image: signals?.og_image || null,
      generated_at: new Date().toISOString(),
    };

    await kv.set(cacheKey, result);
    console.log(`[Brand Brief] Generated for ${company_name || lookupKey}`);
    return c.json(result);
  } catch (err: any) {
    console.log("[Brand Brief] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ---------- /ai/extract-brand-voice ----------
// Extracts the calling client's tone of voice, 1-2 sentence brand context,
// 2-3 verbatim voice examples, and the brand color palette (primary, secondary,
// accent) from their website. Color hints come from frequency-counted hex/rgb
// occurrences in the HTML/CSS, with neutrals filtered — that's what makes the
// palette match the actual brand instead of generic SaaS blues.
async function fetchHtmlBounded(url: string, timeoutMs = 6000): Promise<string> {
  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; MaestroBot/1.0; +https://maestro.abm)" },
      redirect: "follow",
    });
    return (await res.text()).slice(0, 200_000);
  } finally {
    clearTimeout(timeoutId);
  }
}

function extractColorHints(html: string): { hex: string; count: number }[] {
  const counts = new Map<string, number>();
  const bump = (hex: string) => counts.set(hex, (counts.get(hex) || 0) + 1);
  const hexRe = /#([0-9a-f]{3}|[0-9a-f]{6})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = hexRe.exec(html))) {
    let h = m[1].toLowerCase();
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    bump("#" + h);
  }
  const rgbRe = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/gi;
  while ((m = rgbRe.exec(html))) {
    const [r, g, b] = [+m[1], +m[2], +m[3]];
    if ([r, g, b].some((v) => v > 255)) continue;
    bump("#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join(""));
  }
  const isNeutral = (hex: string) => {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return Math.max(r, g, b) - Math.min(r, g, b) < 15;
  };
  return [...counts.entries()]
    .filter(([h]) => !isNeutral(h))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([hex, count]) => ({ hex, count }));
}

function findAboutLink(html: string, baseUrl: string): string | null {
  let base: URL;
  try { base = new URL(baseUrl); } catch { return null; }
  const linkRe = /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html))) {
    const href = m[1];
    const text = m[2].replace(/<[^>]+>/g, "").toLowerCase();
    if (/sobre|about|quem.somos|n[óo]s|empresa|company|institucional/i.test(text + " " + href)) {
      try {
        const abs = new URL(href, base).toString();
        if (new URL(abs).hostname === base.hostname) return abs;
      } catch { /* ignore */ }
    }
  }
  return null;
}

function signalsBlock(label: string, s: any, bodyChars = 4000): string {
  return [
    `\n===== ${label} (${s.url}) =====`,
    s.title ? `Título: ${s.title}` : "",
    s.description ? `Meta description: ${s.description}` : "",
    s.og_title ? `OG title: ${s.og_title}` : "",
    s.og_description ? `OG description: ${s.og_description}` : "",
    s.headings?.length ? `Headings: ${s.headings.join(" | ")}` : "",
    s.body_excerpt ? `Conteúdo: ${s.body_excerpt.slice(0, bodyChars)}` : "",
  ].filter(Boolean).join("\n");
}

app.post("/make-server-a4d5bbe0/ai/extract-brand-voice", async (c) => {
  try {
    const { website_url } = await c.req.json();
    if (!website_url || typeof website_url !== "string" || !website_url.trim()) {
      return c.json({ error: "website_url é obrigatório" }, 400);
    }

    let homeSignals: any = null;
    let aboutSignals: any = null;
    let colorHints: { hex: string; count: number }[] = [];
    let scrape_status: "ok" | "limited" = "ok";

    try {
      homeSignals = await scrapeCompanySignals(website_url);
      const homeHtml = await fetchHtmlBounded(homeSignals.url);
      colorHints = extractColorHints(homeHtml);
      const aboutUrl = findAboutLink(homeHtml, homeSignals.url);
      if (aboutUrl) {
        try {
          aboutSignals = await scrapeCompanySignals(aboutUrl);
        } catch (err: any) {
          console.log(`[Extract Brand Voice] About scrape failed: ${err.message}`);
        }
      }
    } catch (err: any) {
      console.log(`[Extract Brand Voice] Scrape failed: ${err.message}`);
      scrape_status = "limited";
    }

    const parts: string[] = [];
    if (homeSignals) parts.push(signalsBlock("HOME", homeSignals));
    else parts.push(`URL: ${website_url}\n(Sem acesso ao site — infira a partir da URL/domínio.)`);
    if (aboutSignals) parts.push(signalsBlock("PÁGINA SOBRE", aboutSignals));
    if (colorHints.length) {
      parts.push(
        `\n===== CORES DETECTADAS NO CSS DO SITE (ordenadas por frequência, neutros já filtrados) =====\n${colorHints
          .map((c) => `${c.hex} (${c.count}x)`)
          .join(", ")}`
      );
    }

    const systemInstruction = `Você é um estrategista de marca sênior. Analise o conteúdo institucional fornecido e devolva JSON com:

- "voice": 3-4 frases descrevendo o TOM DE VOZ — registro (formal/informal), uso de jargão, atitude (provocadora, didática, técnica, calorosa), pronome preferido (você/vocês/nós), tipo de argumento (dados, emoção, autoridade). Em português, sem genéricos como "moderno" e "inovador".
- "voice_examples": array com 2-3 FRASES REAIS extraídas do conteúdo que ilustram o tom. Copie verbatim, não parafraseie.
- "brand_context": 1-2 frases sobre o que a empresa vende, para quem, e qual a proposta de valor central. Em português.
- "brand_colors": objeto com "primary", "secondary" e "accent" em hex (ex "#5B3FFF"). Use as CORES DETECTADAS NO CSS como base — escolha as que mais provavelmente representam a identidade visual da marca (primary = cor de marca dominante, accent = cor de CTA/destaque, secondary = cor de apoio). Sem cores detectadas, devolva strings vazias: o usuário preenche à mão.

Não use markdown. Seja específico e concreto. Responda só com os valores pedidos, sem comentários nem ofertas de ajuda; campo que não der para extrair fica vazio.`;

    const voiceSchema = {
      type: "object",
      properties: {
        voice: { type: "string" },
        voice_examples: { type: "array", items: { type: "string" } },
        brand_context: { type: "string" },
        brand_colors: {
          type: "object",
          properties: {
            primary: { type: "string" },
            secondary: { type: "string" },
            accent: { type: "string" },
          },
          required: ["primary"],
        },
      },
      required: ["voice", "voice_examples", "brand_context", "brand_colors"],
    };

    const generated = await callGeminiText({
      systemInstruction,
      prompt: parts.join("\n"),
      responseSchema: voiceSchema,
    });

    // Valida antes de devolver: a tela grava o que receber. Sem voz nem
    // contexto é falha (422) com o que preencher à mão; cores ausentes não
    // derrubam o resto — a paleta volta vazia para preenchimento manual.
    const voiceOut = sanitizeBrandVoice(generated);
    if (!voiceOut.usable) {
      return c.json({
        error: scrape_status === "limited"
          ? "Não conseguimos acessar o site para extrair a marca. Preencha manualmente o tom de voz, o contexto e as cores."
          : "Não conseguimos extrair a marca deste site. Preencha manualmente o tom de voz, o contexto e as cores.",
        missing: voiceOut.missing,
      }, 422);
    }

    return c.json({
      voice: voiceOut.voice,
      voice_examples: voiceOut.voice_examples,
      brand_context: voiceOut.brand_context,
      brand_colors: voiceOut.brand_colors,
      // Candidatas vistas no CSS, para a tela oferecer como amostras.
      color_candidates: colorHints.slice(0, 6).map((h) => h.hex.toUpperCase()),
      missing_fields: voiceOut.missing,
      scrape_status,
      source_url: homeSignals?.url || website_url,
      about_url: aboutSignals?.url || null,
    });
  } catch (err: any) {
    console.log("[Extract Brand Voice] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ---------- /ai/generate-copy ----------
// A copy só sai daqui depois de passar por `copyProblems` (aiGuards.ts):
// título e texto preenchidos, dentro dos limites do LinkedIn, sem frase de
// falha/conversa do modelo, sem parceria/endosso com a empresa-alvo e sem
// variável que a publicação não preenche. Reprovada, pede de novo dizendo o
// motivo (até 3 tentativas); se nenhuma passar, devolve 422 com a mensagem
// que a tela mostra — nunca um 201 com strings vazias.
const COPY_MAX_ATTEMPTS = 3;

app.post("/make-server-a4d5bbe0/ai/generate-copy", async (c) => {
  try {
    const {
      brand_brief, client_voice, client_brand_colors, target_company_name, objective, cta,
      client_brand_context, product_service, audience_market, persona,
    } = await c.req.json();
    if (!target_company_name) {
      return c.json({ error: "Escolha a empresa-alvo antes de gerar o texto." }, 400);
    }
    // O template escreve para a variável, não para uma empresa real.
    const isTemplate = /\{\{\s*company\.name\s*\}\}/.test(target_company_name);
    const colors = client_brand_colors && typeof client_brand_colors === "object" ? client_brand_colors : {};
    const colorLine = [
      colors.primary && `primária ${colors.primary}`,
      colors.secondary && `secundária ${colors.secondary}`,
      colors.accent && `destaque ${colors.accent}`,
    ].filter(Boolean).join(", ");

    const copySchema = {
      type: "object",
      properties: {
        headline: { type: "string" },
        bodyText: { type: "string" },
      },
      required: ["headline", "bodyText"],
    };

    const systemInstruction = `Você é um copywriter sênior de anúncios LinkedIn ABM. Você escreve UM par headline + body para um anúncio direcionado a uma empresa-alvo específica.

REGRAS CRÍTICAS:
- O TOM DE VOZ é do cliente Maestro (o anunciante), descrito em <client_voice>. Mantenha esse tom rigorosamente.
- O anunciante vende o que está em <advertiser>. A MENSAGEM é direcionada à empresa-alvo (target_company_name) e deve usar referências dos "key_messaging_themes" do brief para ressoar com ela.
- O texto serve ao OBJETIVO da campanha descrito em <campaign>: escreva para provocar o que ele pede.
- Headline: até 150 caracteres (nunca mais de ${LINKEDIN_HEADLINE_MAX}), alta conversão, mencione a empresa-alvo OU um problema específico do contexto dela.
- BodyText: até 500 caracteres (nunca mais de ${LINKEDIN_INTRO_MAX}), 2-3 frases curtas, primeira frase puxa atenção (pode mencionar a empresa-alvo), última frase incentiva o CTA.
- Idioma: português do Brasil, salvo se o tom de voz pedir explicitamente outro idioma.
- NÃO use emojis salvo se o client_voice pedir.
- NÃO invente dados (números, prêmios, citações). Use só o que está no brief.
- A empresa-alvo NUNCA é sujeito de verbos de entrega ou benefício (transforma, entrega, oferece, ajuda, acelera, garante, simplifica…). Quem faz é o anunciante; a empresa-alvo recebe, tem o problema ou é convidada. Errado: "<alvo> transforma contas em resultados". Certo: "Para o time da <alvo>: …" ou "<alvo>, transforme …".
- NÃO sugira parceria, endosso, patrocínio ou qualquer relação comercial entre o anunciante e a empresa-alvo. A empresa-alvo é o PÚBLICO do anúncio, não uma aliada. Proibido: "parceria", "parceiro", "partner", "em parceria com", "apoiado por" e co-branding como "Anunciante + Empresa" ou "Anunciante x Empresa".
- ${isTemplate
      ? "Escreva para a variável {{company.name}} literalmente, sem trocar por um nome. A única outra variável aceita é {{company.industry}}."
      : "NÃO use variáveis ({{...}}), macros (%NOME%) nem placeholders ([Empresa], [Nome]): escreva o nome real."}
- Devolva só o texto do anúncio. Sem comentários, sem rótulos ("Headline:"), sem markdown, sem oferecer alternativas.
- Retorne JSON estrito.`;

    const advertiserLines = [
      client_brand_context && `Contexto: ${client_brand_context}`,
      product_service && `Produto/serviço desta campanha: ${product_service}`,
      audience_market && `Público/mercado: ${audience_market}`,
      persona && `Persona: ${persona}`,
    ].filter(Boolean).join("\n");

    const basePrompt = `<client_voice>
${client_voice || "(tom de voz não especificado — use tom profissional, direto e confiante)"}
</client_voice>

${advertiserLines ? `<advertiser>\n${advertiserLines}\n</advertiser>\n\n` : ""}${colorLine ? `<client_brand_palette>\n${colorLine}\n(use como referência visual da marca anunciante — pode mencionar ou aludir à identidade, mas não force descrição literal das cores no texto)\n</client_brand_palette>\n\n` : ""}<target_company>
Nome: ${target_company_name}
Indústria: ${brand_brief?.industry || "?"}
Proposta de valor da empresa-alvo: ${brand_brief?.value_proposition || "?"}
Temas de mensagem que ressoam com ela: ${(brand_brief?.key_messaging_themes || []).join(", ") || "?"}
Persona típica: ${brand_brief?.target_persona_hint || "?"}
</target_company>

${copyObjectiveBlock(objective, cta)}

Gere headline e bodyText para este anúncio.`;

    let lastProblems: string[] = [];
    for (let attempt = 1; attempt <= COPY_MAX_ATTEMPTS; attempt++) {
      const prompt = lastProblems.length
        ? `${basePrompt}\n\nA versão anterior foi recusada porque ${joinPt(lastProblems)}. Escreva uma nova versão que corrija isso.`
        : basePrompt;
      const raw = await callGeminiText({ systemInstruction, prompt, responseSchema: copySchema });
      const copy = { headline: cleanModelText(raw?.headline), bodyText: cleanModelText(raw?.bodyText) };
      lastProblems = copyProblems(copy, { targetName: target_company_name, allowTemplateVars: isTemplate });
      if (!lastProblems.length) return c.json(copy);
      console.log(`[Generate Copy] Tentativa ${attempt} recusada para ${target_company_name}: ${lastProblems.join("; ")}`);
    }

    const who = isTemplate ? "o template" : target_company_name;
    return c.json({
      error: `A IA não conseguiu um texto válido para ${who}: ${joinPt(lastProblems)}. Seu texto atual foi mantido. Tente de novo ou escreva manualmente.`,
      reasons: lastProblems,
    }, 422);
  } catch (err: any) {
    console.log("[Generate Copy] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ---------- Image composition shared helpers ----------
// `/ai/generate-base-image` usa Nano Banana 2 (gemini-3.1-flash-image-preview)
// para produzir uma tela reutilizável, sem overlays. `/ai/compose-logo-overlay`
// NÃO usa IA: monta um SVG a partir do layout que o usuário posicionou
// (`overlaySvg.ts`) e rasteriza com resvg.

const GEMINI_COMPOSE_MODEL = "gemini-3.1-flash-image-preview";

// Qualidade da imagem → modelo. A tela mostra Rascunho/Padrão/Alta com o preço
// em créditos; o modelo de cada nível vem de variável de ambiente, para trocar
// de modelo sem mexer no preço que o cliente vê. O prompt é o mesmo nos três.
type ImageQuality = "low" | "medium" | "high";
const IMAGE_MODEL_BY_QUALITY: Record<ImageQuality, string> = {
  low: Deno.env.get("LINKEDIN_ADS_IMAGE_MODEL_LOW") || "gemini-2.5-flash-image",
  medium: Deno.env.get("LINKEDIN_ADS_IMAGE_MODEL_MEDIUM") || GEMINI_COMPOSE_MODEL,
  high: Deno.env.get("LINKEDIN_ADS_IMAGE_MODEL_HIGH") || "gemini-3-pro-image-preview",
};
function parseQuality(v: unknown): ImageQuality {
  return v === "low" || v === "high" ? v : "medium";
}

async function fetchAsBase64(url: string): Promise<{ base64: string; mime: string } | null> {
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (!res.ok) return null;
    const mime = res.headers.get("content-type") || "image/png";
    const buf = new Uint8Array(await res.arrayBuffer());
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < buf.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + chunkSize)));
    }
    return { base64: btoa(binary), mime };
  } catch (_e) {
    return null;
  }
}

// Só o domínio informado. Variantes (.com.br → .com) e sufixos inventados
// apontam para OUTRA empresa com frequência — e um logo errado no anúncio é
// pior que nenhum.
function domainVariants(domain: string): string[] {
  return domain ? [domain] : [];
}

// Try multiple sources to fetch a usable raster of a company logo. logo.dev
// sometimes returns SVG; we want a bitmap so the model receives a clean
// reference image. Tries domain variants on logo.dev before falling back
// to Clearbit / Google Favicons (which have weaker BR coverage).
async function fetchCompanyLogoRaster(domain: string): Promise<{ base64: string; mime: string } | null> {
  for (const variant of domainVariants(domain)) {
    const url = `https://img.logo.dev/${encodeURIComponent(variant)}?token=${LOGO_DEV_KEY}`;
    const result = await fetchAsBase64(url);
    if (result && result.mime.startsWith("image/") && !result.mime.includes("svg")) {
      if (variant !== domain) console.log(`[Logo] logo.dev hit on variant "${variant}" for "${domain}"`);
      return result;
    }
  }
  const fallbacks = [
    `https://logo.clearbit.com/${encodeURIComponent(domain)}`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`,
  ];
  for (const url of fallbacks) {
    const result = await fetchAsBase64(url);
    if (result && result.mime.startsWith("image/") && !result.mime.includes("svg")) {
      return result;
    }
  }
  return null;
}

// Logo da empresa-alvo (ou do anunciante) a partir do domínio CONFIRMADO.
// Não adivinha pelo nome: "Inter" → inter.com é a Intercom, e o anúncio saía
// com o logo "Fin". Sem domínio, devolve null e a arte sai sem esse logo
// (`logo_applied: false` avisa o cliente).
async function resolveTargetLogo(
  name: string,
  domain: string | null | undefined,
): Promise<{ base64: string; mime: string } | null> {
  if (domain) {
    const direct = await fetchCompanyLogoRaster(domain);
    if (direct) return direct;
  }
  console.log(`[Logo] Sem logo para "${name}" (domain=${domain || "-"}) — sem palpite pelo nome`);
  return null;
}

// Save a raw image buffer to Storage and return a 2h signed URL. Shared by
// both image endpoints below.
async function saveImageToStorage(
  bytes: Uint8Array,
  mime: string,
  pathPrefix: string,
  safeLabel: string,
): Promise<{ url: string; path: string; filename: string }> {
  const { data: buckets } = await supabaseAdmin.storage.listBuckets();
  if (!buckets?.some((b: any) => b.name === CREATIVE_BUCKET)) {
    await supabaseAdmin.storage.createBucket(CREATIVE_BUCKET, { public: false });
  }
  const ext = mime.includes("jpeg") ? "jpg" : "png";
  const path = `${pathPrefix}/${crypto.randomUUID()}-${safeLabel}.${ext}`;
  const { error: uploadError } = await supabaseAdmin.storage
    .from(CREATIVE_BUCKET)
    .upload(path, bytes, { contentType: mime, upsert: false });
  if (uploadError) throw new Error(`Storage upload failed: ${uploadError.message}`);
  const { data: signed, error: signedError } = await supabaseAdmin.storage
    .from(CREATIVE_BUCKET)
    .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
  if (signedError || !signed?.signedUrl) throw new Error(`Signed URL failed: ${signedError?.message}`);
  return { url: signed.signedUrl, path, filename: `${safeLabel}.${ext}` };
}

// Call Nano Banana 2 with text + optional reference images, return the first
// inlineData image part. Throws on API/parse errors.
async function callGeminiImageCompose(
  prompt: string,
  refImages: Array<{ base64: string; mime: string }>,
  model: string = GEMINI_COMPOSE_MODEL,
): Promise<{ base64: string; mime: string }> {
  if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY não configurada no servidor");
  const parts: any[] = [{ text: prompt }];
  for (const img of refImages) {
    parts.push({ inlineData: { data: img.base64, mimeType: img.mime } });
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_KEY}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts }] }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini compose ${res.status}: ${errText.slice(0, 500)}`);
  }
  const data = await res.json();
  const respParts = data?.candidates?.[0]?.content?.parts || [];
  for (const p of respParts) {
    if (p.inlineData?.data) {
      return { base64: p.inlineData.data, mime: p.inlineData.mimeType || "image/png" };
    }
  }
  throw new Error("Gemini não retornou imagem");
}

// ---------- /ai/generate-base-image ----------
// Generates a single reusable base image for the campaign — same canvas is
// reused across every target company. The mode controls visual style: a
// realistic editorial photograph or an abstract illustrative graphic.
//
// A base nasce SEM texto e SEM logo: textos e logos são compostos depois, de
// forma determinística, em /ai/compose-logo-overlay. A exceção é "Textos pela
// IA": aí a tela manda `baked_texts` e o prompt pede EXATAMENTE esses textos e
// nenhum outro. Em qualquer caso o prompt proíbe cena de parceria/co-branding,
// selos, badges e nomes de marca — o produto chegou a gerar "Parceiro
// Estratégico" e "Partner on Inter" sozinho.
//
// A saída tem no mínimo 1200 px no lado maior e a proporção do formato: o que
// vier menor ou fora da proporção é ampliado e recortado (resvg) para o tamanho
// exato do formato; se nem isso funcionar, 422.
const BASE_IMAGE_GUARDRAILS = `NEVER depict partnerships, co-branding, alliances, endorsements or sponsorship: no two-company handshake deals, no "partner"/"parceiro"/"parceria" badges, no seals, ribbons, stamps, certificates, award medals or trust badges, no brand names, no company logos, no product or app UI showing names.`;

async function normalizeBaseImage(
  bytes: Uint8Array,
  mime: string,
  format: AdFormat,
): Promise<{ bytes: Uint8Array; mime: string; width: number; height: number }> {
  const target = AD_FORMAT_SIZE[format];
  const dims = imageDimensions(bytes);
  if (!needsImageNormalization(dims, target)) {
    return { bytes, mime, width: dims!.width, height: dims!.height };
  }
  await ensureResvg();
  let binary = "";
  for (let k = 0; k < bytes.length; k += 0x8000) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(k, k + 0x8000)));
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${target.w}" height="${target.h}" viewBox="0 0 ${target.w} ${target.h}">` +
    `<image href="data:${mime};base64,${btoa(binary)}" x="0" y="0" width="${target.w}" height="${target.h}" preserveAspectRatio="xMidYMid slice"/></svg>`;
  const png = rasterizeSvg(svg, [], "Inter", target.w);
  const out = imageDimensions(png);
  if (!out || Math.max(out.width, out.height) < 1200) {
    throw new Error("normalização não chegou a 1200 px");
  }
  console.log(`[Generate Base Image] Normalizada de ${dims ? `${dims.width}x${dims.height}` : "?"} para ${out.width}x${out.height}`);
  return { bytes: png, mime: "image/png", width: out.width, height: out.height };
}

app.post("/make-server-a4d5bbe0/ai/generate-base-image", async (c) => {
  try {
    const { mode, client_brand_context, prompt_brief, baked_texts, format: rawFormat, quality: rawQuality } = await c.req.json();
    const quality = parseQuality(rawQuality);
    const model = IMAGE_MODEL_BY_QUALITY[quality];
    const format: AdFormat = rawFormat === "square" ? "square" : "banner";
    const styleMode: "photo_ai" | "graphic_ai" = mode === "photo_ai" ? "photo_ai" : "graphic_ai";

    // Textos opcionais: vazio nunca bloqueia a geração, só fica fora da imagem.
    const baked = [baked_texts?.destaque, baked_texts?.complementar]
      .map((t: unknown) => (typeof t === "string" ? t.trim() : ""))
      .filter(Boolean);
    if (baked.some((t) => impliesPartnership(t))) {
      return c.json({ error: "O texto da imagem sugere parceria ou endosso com a empresa-alvo. Ajuste o texto principal ou o secundário e tente de novo." }, 422);
    }

    const styleDirective = styleMode === "photo_ai"
      ? `Style: REALISTIC EDITORIAL CORPORATE PHOTOGRAPHY. Real people, natural lighting, shallow depth of field, candid yet polished. Avoid stock-photo clichés (forced handshakes, awkward thumbs-up, fake smiles, pointing at screens). No illustration. No 3D render. No abstract shapes. Pure photography.`
      : `Style: CLEAN EDITORIAL ILLUSTRATION or abstract conceptual graphic. Geometric, minimalist, vector-feel. Avoid photorealistic people. No stock-photo clichés. No UI mockups.`;

    const textRule = baked.length
      ? `TEXT: render ONLY the following text, verbatim, exactly as written, legible and with strong contrast (place it over a calm, solid or darkened area): ${baked.map((t) => `"${t}"`).join(" and ")}. Do NOT add any other text, words, letters, numbers, taglines, labels, logos or watermarks.`
      : `CRITICAL: do NOT render any text, words, letters, numbers, logos, or watermarks. The image is a clean canvas — text and logos will be added programmatically afterwards. Leave generous negative space (especially in the corners and across the top third) so overlays don't compete with subjects.`;

    const prompt = `Generate a single LinkedIn-style B2B advertisement BASE IMAGE for an ABM campaign.

${format === "square"
  ? "Aspect ratio: 1:1, suitable for 1200x1200 pixels. Square composition."
  : "Aspect ratio: 1.91:1, suitable for 1200x628 pixels. Landscape composition."}

${textRule}

${BASE_IMAGE_GUARDRAILS}

${client_brand_context ? `Advertiser brand context (the company running the ads; use it for mood only, never write its name): ${client_brand_context}` : ""}
${prompt_brief
  ? `Specific direction for this image (it comes from the user and WINS over the default style below): ${prompt_brief}

Default style, only where the direction above does not say otherwise (if it asks for an illustration, 3D, a drawing or any other style, follow it and ignore this): ${styleDirective}`
  : styleDirective}`;

    const generated = await callGeminiImageCompose(prompt, [], model);

    const binaryStr = atob(generated.base64);
    const raw = new Uint8Array(binaryStr.length);
    for (let k = 0; k < binaryStr.length; k++) raw[k] = binaryStr.charCodeAt(k);
    let normalized: { bytes: Uint8Array; mime: string; width: number; height: number };
    try {
      normalized = await normalizeBaseImage(raw, generated.mime, format);
    } catch (err: any) {
      console.log("[Generate Base Image] Falha ao normalizar:", err.message);
      const { w, h } = AD_FORMAT_SIZE[format];
      return c.json({ error: `A imagem gerada ficou abaixo de ${w} × ${h} px. Tente gerar de novo ou envie uma imagem própria.` }, 422);
    }
    const stored = await saveImageToStorage(normalized.bytes, normalized.mime, "base", `base-${styleMode}`);

    return c.json({
      success: true, url: stored.url, path: stored.path, filename: stored.filename, mode: styleMode,
      width: normalized.width, height: normalized.height,
      quality, model,
    });
  } catch (err: any) {
    console.log("[Generate Base Image] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ---------- /ai/compose-logo-overlay ----------
// Composes the headline, secondary line, and target-company logo on top of the
// base image deterministically: SVG → PNG via resvg-wasm. Same dimensions and
// styling on every call, so ads across multiple targets stay visually
// consistent. Replaced an earlier Nano Banana 2 prompt that produced varying
// text sizes between generations.

let resvgReady: Promise<void> | null = null;
async function ensureResvg(): Promise<void> {
  if (!resvgReady) {
    resvgReady = (async () => {
      const res = await fetch(RESVG_WASM_URL);
      if (!res.ok) throw new Error(`Failed to fetch resvg wasm: HTTP ${res.status}`);
      const bytes = await res.arrayBuffer();
      await initWasm(bytes);
    })();
  }
  return resvgReady;
}

// Cache of TTF bytes by `${family}|${weight}`. Lives in the edge function
// memory; warm starts avoid the ~300ms Google Fonts roundtrip.
const fontCache = new Map<string, Uint8Array>();

async function loadGoogleFont(family: string, weight: 400 | 700): Promise<Uint8Array> {
  const key = `${family}|${weight}`;
  const cached = fontCache.get(key);
  if (cached) return cached;

  // The Google Fonts CSS endpoint returns woff2 by default for modern UAs.
  // resvg-wasm only consumes TTF/OTF, so spoof an older UA to get TTF urls.
  const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}&display=swap`;
  const cssRes = await fetch(cssUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; ttf-fetch)" },
  });
  if (!cssRes.ok) {
    throw new Error(`Google Fonts CSS error ${cssRes.status} for ${family} (${weight})`);
  }
  const css = await cssRes.text();
  const match = css.match(/url\((https:\/\/[^)]+\.ttf)\)/);
  if (!match) {
    throw new Error(`No TTF url found in Google Fonts CSS for ${family} (${weight})`);
  }
  const ttfRes = await fetch(match[1]);
  if (!ttfRes.ok) {
    throw new Error(`TTF download error ${ttfRes.status} for ${family} (${weight})`);
  }
  const bytes = new Uint8Array(await ttfRes.arrayBuffer());
  fontCache.set(key, bytes);
  return bytes;
}

// Roda o resvg de verdade sobre um SVG já montado. Extraído para ser
// chamado duas vezes por `renderOverlayPng` — uma normal, uma de retry.
function rasterizeSvg(svg: string, fontBuffers: Uint8Array[], fontFamily: string, widthPx: number): Uint8Array {
  const resvg = new Resvg(svg, {
    font: { fontBuffers, defaultFontFamily: fontFamily, loadSystemFonts: false },
    background: "rgba(255,255,255,0)",
    fitTo: { mode: "width", value: widthPx },
  });
  return resvg.render().asPng();
}

// Rasteriza o overlay. A GEOMETRIA toda vive em `overlaySvg.ts`, que é puro e
// testado; aqui fica só o que precisa de rede e wasm: baixar as fontes e rodar
// o resvg.
async function renderOverlayPng(opts: {
  baseImageBase64: string;
  baseImageMime: string;
  format: AdFormat;
  fontFamily: string;
  texts: SvgTextLayer[];
  logos: SvgLogoLayer[];
  pair?: SvgLogoPair | null;
}): Promise<Uint8Array> {
  await ensureResvg();

  // Só baixa os pesos que o SVG vai realmente usar. `SvgTextLayer.weight` é
  // `number` (paridade com `overlayLayout.ts`, que não conhece a limitação
  // do resvg), mas `loadGoogleFont` só entende 400/700 — o cast é seguro
  // porque só chamamos com o `700`/`400` que os dois textos do compose usam.
  const weights = [...new Set(opts.texts.filter((t) => t.text).map((t) => t.weight))];
  const fontBuffers = await Promise.all(
    (weights.length ? weights : [700]).map((w) => loadGoogleFont(opts.fontFamily, w as 400 | 700)),
  );

  const baseHref = `data:${opts.baseImageMime};base64,${opts.baseImageBase64}`;
  const widthPx = AD_FORMAT_SIZE[opts.format].w;
  const buildOpts = {
    format: opts.format,
    baseHref,
    fontFamily: opts.fontFamily,
    texts: opts.texts,
    logos: opts.logos,
    pair: opts.pair,
  };

  try {
    return rasterizeSvg(buildOverlaySvg(buildOpts), fontBuffers, opts.fontFamily, widthPx);
  } catch (err) {
    // `looksWellFormed` (em overlaySvg.ts) é uma checagem barata, não um
    // parser XML — pode deixar passar má-formação que só o resvg detecta de
    // verdade (ex.: prefixo de namespace não declarado num logo SVG). Em vez
    // de tentar prever mais casos por regex e arriscar outro furo, sobrevive
    // ao que não previu: recompõe com TODO logo forçado pelo
    // `<image href="${escapeXml(...)}">` (sempre XML válido, mesmo que o
    // logo específico não renderize) e tenta de novo. Se isso também
    // falhar, propaga — não sobra mais fallback depois do <image>.
    console.log(
      "[Compose Overlay] SVG aninhado falhou na rasterização, tentando de novo com <image>:",
      (err as Error)?.message,
    );
    return rasterizeSvg(
      buildOverlaySvg({ ...buildOpts, forceImageLogos: true }),
      fontBuffers,
      opts.fontFamily,
      widthPx,
    );
  }
}

app.post("/make-server-a4d5bbe0/ai/compose-logo-overlay", async (c) => {
  try {
    const body = await c.req.json();
    const {
      base_image_url,
      target_company_name,
      target_company_domain,
      advertiser_logo_url = null,
      advertiser_domain = null,
      texto_destaque = "",
      texto_complementar = "",
      font_family = "Inter",
      destaque_width_px,
      complementar_width_px,
      layout,
    } = body;
    // `banner` continua sendo o default para não quebrar chamadas antigas.
    const format: AdFormat = body.format === "square" ? "square" : "banner";
    if (!base_image_url) return c.json({ error: "Defina a imagem-base antes de montar o anúncio." }, 400);
    if (!target_company_name) return c.json({ error: "Escolha a empresa-alvo antes de montar o anúncio." }, 400);
    if (!layout) return c.json({ error: "Posicione os textos e logos no preview antes de montar o anúncio." }, 400);

    const baseImg = await fetchAsBase64(base_image_url);
    if (!baseImg) return c.json({ error: "Não foi possível baixar a imagem base" }, 500);

    const texts: SvgTextLayer[] = [
      { ...layout.destaque, text: (texto_destaque || "").trim(), weight: 700, widthPx: destaque_width_px },
      { ...layout.complementar, text: (texto_complementar || "").trim(), weight: 400, widthPx: complementar_width_px },
    ];
    // A composição só desenha o que a tela mandou: os dois textos (vazios
    // ficam de fora) e os logos. Nenhum rótulo é acrescentado ao lado do logo
    // da conta-alvo — e texto que insinue parceria com ela é recusado aqui,
    // pela mesma regra da copy.
    if (texts.some((t) => t.text && impliesPartnership(t.text, target_company_name))) {
      return c.json({ error: `O texto da imagem sugere parceria ou endosso com ${target_company_name}. Ajuste o texto principal ou o secundário e tente de novo.` }, 422);
    }

    const logos: SvgLogoLayer[] = [];

    // Logo da conta-alvo: continua passando pelo resolvedor multi-fonte, que
    // devolve bitmap justamente porque logo.dev às vezes responde SVG.
    let targetLogoApplied = false;
    if (layout.targetLogo?.enabled) {
      const img = await resolveTargetLogo(target_company_name, target_company_domain || null);
      if (img) {
        logos.push({
          href: `data:${img.mime};base64,${img.base64}`,
          x: layout.targetLogo.x, y: layout.targetLogo.y,
          sizePx: layout.targetLogo.sizePx, wrap: layout.targetLogo.wrap,
        });
        targetLogoApplied = true;
      }
    }

    // Logo do anunciante: `advertiser_logo_url` (Brand Kit, URL ou data: URI)
    // manda; `advertiser_domain` é o fallback via `resolveTargetLogo` — sem
    // isso o checkbox "Meu logo" nasce morto, já que `brandKit.logo` é `null`
    // por padrão. `fetchAsBase64` atende URL e data: URI ao mesmo tempo — o
    // fetch do Deno resolve `data:` nativamente. Tenta o domínio também
    // quando a URL existe mas falha (não só quando ela está ausente) — os
    // dois caminhos falhando não é erro: `advertiser_logo_applied` só vira
    // `false`.
    let advertiserLogoApplied = false;
    if (layout.advertiserLogo?.enabled) {
      let img: { base64: string; mime: string } | null = null;
      if (advertiser_logo_url) {
        img = await fetchAsBase64(advertiser_logo_url);
      }
      if (!img && advertiser_domain) {
        img = await resolveTargetLogo(advertiser_domain, advertiser_domain);
      }
      if (img) {
        logos.push({
          href: `data:${img.mime};base64,${img.base64}`,
          x: layout.advertiserLogo.x, y: layout.advertiserLogo.y,
          sizePx: layout.advertiserLogo.sizePx, wrap: layout.advertiserLogo.wrap,
        });
        advertiserLogoApplied = true;
      }
    }

    // Lockup co-branded: só quando os DOIS logos resolveram. Com um só, o par
    // viraria um cartão com metade vazia — melhor cair no logo individual, que
    // é o que `logos` já contém.
    const pair: SvgLogoPair | null = layout.paired && logos.length === 2
      ? {
        firstHref: logos[1].href,   // anunciante à esquerda do divisor
        secondHref: logos[0].href,  // conta-alvo à direita
        x: layout.advertiserLogo.x,
        y: layout.advertiserLogo.y,
        sizePx: layout.advertiserLogo.sizePx,
        wrap: layout.advertiserLogo.wrap,
      }
      : null;

    const png = await renderOverlayPng({
      baseImageBase64: baseImg.base64,
      baseImageMime: baseImg.mime,
      format,
      fontFamily: font_family,
      texts,
      logos,
      pair,
    });

    const safeTarget = target_company_name.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 40);
    const stored = await saveImageToStorage(png, "image/png", "overlay", `overlay-${safeTarget}`);

    return c.json({
      success: true,
      url: stored.url,
      path: stored.path,
      filename: stored.filename,
      logo_applied: targetLogoApplied,
      advertiser_logo_applied: advertiserLogoApplied,
    });
  } catch (err: any) {
    console.log("[Compose Overlay] Erro:", err.message);
    return c.json({ error: err.message }, 500);
  }
});

// ---------- /ai/client-voice (GET/POST) ----------
// Persists the calling client's tone-of-voice description. Single-tenant for
// now; revisit if/when workspaces are introduced.
app.get("/make-server-a4d5bbe0/ai/client-voice", async (c) => {
  const stored = await kv.get("ai:client_voice");
  return c.json({
    voice: stored?.voice ?? "",
    brand_context: stored?.brand_context ?? "",
    website_url: stored?.website_url ?? "",
    product_service: stored?.product_service ?? "",
    audience_market: stored?.audience_market ?? "",
    persona: stored?.persona ?? "",
    brand_colors: stored?.brand_colors ?? { primary: "", secondary: "", accent: "" },
    updated_at: stored?.updated_at ?? null,
  });
});

app.post("/make-server-a4d5bbe0/ai/client-voice", async (c) => {
  try {
    const { voice, brand_context, website_url, product_service, audience_market, persona, brand_colors } = await c.req.json();
    const asStr = (v: unknown) => (typeof v === "string" ? v : "");
    const colors = brand_colors && typeof brand_colors === "object" ? brand_colors : {};
    const record = {
      voice: asStr(voice),
      brand_context: asStr(brand_context),
      website_url: asStr(website_url),
      product_service: asStr(product_service),
      audience_market: asStr(audience_market),
      persona: asStr(persona),
      brand_colors: {
        primary: asStr(colors.primary),
        secondary: asStr(colors.secondary),
        accent: asStr(colors.accent),
      },
      updated_at: new Date().toISOString(),
    };
    await kv.set("ai:client_voice", record);
    return c.json(record);
  } catch (err: any) {
    return c.json({ error: err.message }, 500);
  }
});

// Brand book em PDF: rota em brandBook.ts; aqui só o acesso ao Storage e ao Gemini.
registerBrandBookRoute(app, {
  download: async (path) => {
    const { data, error } = await supabaseAdmin.storage.from(CREATIVE_BUCKET).download(path);
    return error || !data ? null : new Uint8Array(await data.arrayBuffer());
  },
  generate: async (opts) => {
    if (!GEMINI_KEY) throw new Error("GEMINI_API_KEY não configurada no servidor");
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TEXT_MODEL}:generateContent?key=${GEMINI_KEY}`;
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(geminiPdfRequestBody(opts)) });
    if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const text = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    try { return JSON.parse(text); } catch { return {}; }
  },
});

Deno.serve(app.fetch);