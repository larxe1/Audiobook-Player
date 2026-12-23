import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const DEFAULT_GOOGLE_CLIENT_ID =
  "22283534025-av56s1jjavk740hd5n4i7r10jkjajd1f.apps.googleusercontent.com";
const ALLOWED_PROD_REDIRECT_URI =
  "https://larxe1.github.io/Audiobook-Player/oauth-callback.html";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
    },
  });
}

function isAllowedRedirectUri(raw: string): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (trimmed === ALLOWED_PROD_REDIRECT_URI) return true;
  try {
    const parsed = new URL(trimmed);
    const isLocalHost =
      parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    const isHttp = parsed.protocol === "http:";
    const hasCallbackPath = parsed.pathname.endsWith("/oauth-callback.html");
    const hasNoSearchOrHash = !parsed.search && !parsed.hash;
    return isHttp && isLocalHost && hasCallbackPath && hasNoSearchOrHash;
  } catch {
    return false;
  }
}

function extractBearerToken(req: Request): string {
  const header = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  if (!header.toLowerCase().startsWith("bearer ")) return "";
  return header.slice(7).trim();
}

async function verifySupabaseUser(req: Request, supabaseAdmin: ReturnType<typeof createClient>) {
  const token = extractBearerToken(req);
  if (!token) return { user: null, error: "missing_authorization" };
  try {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data?.user) {
      return { user: null, error: "invalid_authorization" };
    }
    return { user: data.user, error: null };
  } catch {
    return { user: null, error: "invalid_authorization" };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "method_not_allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const clientSecret = (Deno.env.get("GOOGLE_OAUTH_CLIENT_SECRET") || "").trim();
  const clientId =
    (Deno.env.get("GOOGLE_OAUTH_CLIENT_ID") || "").trim() || DEFAULT_GOOGLE_CLIENT_ID;

  let payload: Record<string, unknown> = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object") {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    return jsonResponse({ ok: false, error: "invalid_json" }, 400);
  }

  const action = String(payload.action || "").trim().toLowerCase();

  if (action === "config") {
    return jsonResponse({
      ok: true,
      code_flow_enabled: Boolean(clientSecret),
    });
  }

  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ ok: false, error: "server_misconfigured" }, 500);
  }

  const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  if (action === "exchange") {
    if (!clientSecret) {
      return jsonResponse({ ok: false, error: "server_oauth_not_configured" }, 503);
    }

    const code = String(payload.code || "").trim();
    const redirectUri = String(payload.redirectUri || "").trim();

    if (!code) {
      return jsonResponse({ ok: false, error: "missing_code" }, 400);
    }
    if (!isAllowedRedirectUri(redirectUri)) {
      return jsonResponse({ ok: false, error: "invalid_redirect_uri" }, 400);
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData?.access_token) {
      return jsonResponse(
        {
          ok: false,
          error: String(tokenData?.error || "token_exchange_failed"),
          error_description: String(
            tokenData?.error_description || "Google authorization code exchange failed."
          ),
        },
        400
      );
    }

    const accessToken = String(tokenData.access_token);
    const expiresIn = Number(tokenData.expires_in || 3600);
    const refreshToken =
      typeof tokenData.refresh_token === "string" ? tokenData.refresh_token.trim() : "";
    const scope = typeof tokenData.scope === "string" ? tokenData.scope.trim() : null;

    const userInfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const userInfo = await userInfoRes.json().catch(() => ({}));
    const googleEmail = String(userInfo?.email || "").trim().toLowerCase();

    if (!userInfoRes.ok || !googleEmail) {
      return jsonResponse({ ok: false, error: "userinfo_failed" }, 400);
    }

    // Best-effort purge of expired pending claims
    try {
      await supabaseAdmin
        .from("audiobook_google_drive_pending_claims")
        .delete()
        .lt("expires_at", new Date().toISOString());
    } catch {
      // ignore cleanup error
    }

    const { user } = await verifySupabaseUser(req, supabaseAdmin);
    const nowIso = new Date().toISOString();

    if (user?.id) {
      if (refreshToken) {
        const { error: upsertErr } = await supabaseAdmin
          .from("audiobook_google_drive_tokens")
          .upsert(
            {
              user_id: user.id,
              google_email: googleEmail,
              refresh_token: refreshToken,
              scope,
              updated_at: nowIso,
            },
            { onConflict: "user_id" }
          );
        if (upsertErr) {
          return jsonResponse({ ok: false, error: "token_store_failed" }, 500);
        }
        return jsonResponse({
          ok: true,
          access_token: accessToken,
          expires_in: expiresIn,
          google_email: googleEmail,
          has_refresh_token: true,
        });
      }

      const { data: existingRow } = await supabaseAdmin
        .from("audiobook_google_drive_tokens")
        .select("user_id")
        .eq("user_id", user.id)
        .maybeSingle();

      return jsonResponse({
        ok: true,
        access_token: accessToken,
        expires_in: expiresIn,
        google_email: googleEmail,
        has_refresh_token: Boolean(existingRow?.user_id),
      });
    }

    if (refreshToken) {
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
      const { data: claimRow, error: claimErr } = await supabaseAdmin
        .from("audiobook_google_drive_pending_claims")
        .insert({
          google_email: googleEmail,
          refresh_token: refreshToken,
          scope,
          expires_at: expiresAt,
        })
        .select("claim_id")
        .single();

      if (claimErr || !claimRow?.claim_id) {
        return jsonResponse({ ok: false, error: "claim_store_failed" }, 500);
      }

      return jsonResponse({
        ok: true,
        access_token: accessToken,
        expires_in: expiresIn,
        google_email: googleEmail,
        has_refresh_token: true,
        claim_id: claimRow.claim_id,
      });
    }

    return jsonResponse({
      ok: true,
      access_token: accessToken,
      expires_in: expiresIn,
      google_email: googleEmail,
      has_refresh_token: false,
    });
  }

  // All remaining actions strictly require a verified Supabase user JWT.
  const { user, error: authErr } = await verifySupabaseUser(req, supabaseAdmin);
  if (!user?.id) {
    return jsonResponse({ ok: false, error: authErr || "unauthorized" }, 401);
  }

  if (action === "claim") {
    const claimId = String(payload.claimId || "").trim();
    if (!UUID_RE.test(claimId)) {
      return jsonResponse({ ok: false, error: "invalid_claim_id" }, 400);
    }

    const { data: claimRow, error: fetchErr } = await supabaseAdmin
      .from("audiobook_google_drive_pending_claims")
      .select("claim_id, google_email, refresh_token, scope, expires_at")
      .eq("claim_id", claimId)
      .maybeSingle();

    if (fetchErr || !claimRow) {
      return jsonResponse({ ok: false, error: "claim_not_found" }, 404);
    }

    if (Date.parse(String(claimRow.expires_at || "")) <= Date.now()) {
      await supabaseAdmin
        .from("audiobook_google_drive_pending_claims")
        .delete()
        .eq("claim_id", claimId);
      return jsonResponse({ ok: false, error: "claim_expired" }, 410);
    }

    const userEmail = String(user.email || "").trim().toLowerCase();
    const claimEmail = String(claimRow.google_email || "").trim().toLowerCase();
    if (!userEmail || userEmail !== claimEmail) {
      return jsonResponse({ ok: false, error: "claim_email_mismatch" }, 403);
    }

    const { error: upsertErr } = await supabaseAdmin
      .from("audiobook_google_drive_tokens")
      .upsert(
        {
          user_id: user.id,
          google_email: claimEmail,
          refresh_token: claimRow.refresh_token,
          scope: claimRow.scope || null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id" }
      );

    if (upsertErr) {
      return jsonResponse({ ok: false, error: "token_store_failed" }, 500);
    }

    await supabaseAdmin
      .from("audiobook_google_drive_pending_claims")
      .delete()
      .eq("claim_id", claimId);

    return jsonResponse({ ok: true, has_refresh_token: true });
  }

  if (action === "refresh") {
    if (!clientSecret) {
      return jsonResponse({ ok: false, error: "server_oauth_not_configured" }, 503);
    }

    const { data: row, error: fetchErr } = await supabaseAdmin
      .from("audiobook_google_drive_tokens")
      .select("refresh_token, google_email, scope")
      .eq("user_id", user.id)
      .maybeSingle();

    if (fetchErr || !row?.refresh_token) {
      return jsonResponse({ ok: false, error: "no_refresh_token" }, 404);
    }

    const refreshRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: String(row.refresh_token),
        grant_type: "refresh_token",
      }),
    });

    const refreshData = await refreshRes.json().catch(() => ({}));
    if (!refreshRes.ok || !refreshData?.access_token) {
      const errCode = String(refreshData?.error || "refresh_failed");
      if (errCode === "invalid_grant") {
        await supabaseAdmin
          .from("audiobook_google_drive_tokens")
          .delete()
          .eq("user_id", user.id);
        return jsonResponse({ ok: false, error: "refresh_token_revoked" }, 401);
      }
      return jsonResponse(
        {
          ok: false,
          error: errCode,
          error_description: String(
            refreshData?.error_description || "Failed to refresh Google Drive token."
          ),
        },
        502
      );
    }

    const rotatedRefresh =
      typeof refreshData.refresh_token === "string" ? refreshData.refresh_token.trim() : "";
    if (rotatedRefresh && rotatedRefresh !== row.refresh_token) {
      await supabaseAdmin
        .from("audiobook_google_drive_tokens")
        .update({
          refresh_token: rotatedRefresh,
          ...(typeof refreshData.scope === "string" && refreshData.scope.trim()
            ? { scope: refreshData.scope.trim() }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("user_id", user.id);
    }

    return jsonResponse({
      ok: true,
      access_token: String(refreshData.access_token),
      expires_in: Number(refreshData.expires_in || 3600),
      obtained_at: Date.now(),
      has_refresh_token: true,
    });
  }

  if (action === "status") {
    const { data: row } = await supabaseAdmin
      .from("audiobook_google_drive_tokens")
      .select("google_email, updated_at")
      .eq("user_id", user.id)
      .maybeSingle();

    return jsonResponse({
      ok: true,
      code_flow_enabled: Boolean(clientSecret),
      has_refresh_token: Boolean(row?.google_email),
      google_email: row?.google_email || null,
      updated_at: row?.updated_at || null,
    });
  }

  if (action === "disconnect") {
    await supabaseAdmin
      .from("audiobook_google_drive_tokens")
      .delete()
      .eq("user_id", user.id);

    return jsonResponse({ ok: true });
  }

  return jsonResponse({ ok: false, error: "unknown_action" }, 400);
});
