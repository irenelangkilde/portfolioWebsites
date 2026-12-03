import { createClient } from "@supabase/supabase-js";
import { getNamedBlobStore, explainBlobStoreError } from "./blobStore.mjs";
import { domainVariants, addNetlifyDomainAliases, saveDomainMappings } from "./customDomains.mjs";

const PUBLISHED_SITES_STORE = "published-sites";

function json(statusCode, payload) {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  };
}

function getSupabaseAdmin() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
}

function sanitizeDomain(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/^https?:\/\//, "")  // strip protocol if pasted
    .replace(/\/.*$/, "")          // strip any path
    .trim();
}

function sanitizeSlug(value) {
  return String(value || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  // Authenticate the user
  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return json(500, { error: "Supabase admin environment is not configured." });
  }

  const authHeader = event.headers.authorization || event.headers.Authorization || "";
  const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  const accessToken = tokenMatch?.[1];
  if (!accessToken) {
    return json(401, { error: "Missing bearer token." });
  }

  const { data: authData, error: authError } = await supabase.auth.getUser(accessToken);
  const user = authData?.user;
  if (authError || !user) {
    return json(401, { error: "Invalid or expired session." });
  }

  // Parse body
  let payload;
  try { payload = JSON.parse(event.body || "{}"); } catch {
    return json(400, { error: "Invalid JSON body." });
  }

  const domain = sanitizeDomain(payload.domain);
  const slug   = sanitizeSlug(payload.slug);

  if (!domain || !domain.includes(".")) {
    return json(400, { error: "Invalid domain. Provide a bare domain like janesmith.com." });
  }
  if (!slug) {
    return json(400, { error: "Missing slug — the portfolio identifier to map this domain to." });
  }

  // Verify the slug actually belongs to this user
  const { store, configError } = getNamedBlobStore(PUBLISHED_SITES_STORE);
  if (!store) return json(500, { error: configError });

  let meta;
  try {
    const raw = await store.get(`meta/${slug}.json`);
    if (!raw) return json(404, { error: `No published portfolio found for slug "${slug}".` });
    meta = JSON.parse(raw);
  } catch (err) {
    return json(500, { error: explainBlobStoreError(err) });
  }

  if (meta.user_id !== user.id) {
    return json(403, { error: "That portfolio does not belong to your account." });
  }

  // Register domain alias on Netlify
  const netlifyResult = await addNetlifyDomainAliases(domainVariants(domain));
  if (!netlifyResult.ok) {
    return json(502, { error: netlifyResult.error });
  }

  // Store domain → slug mapping in blob store so the edge function can look it up
  try {
    await saveDomainMappings(store, domain, { slug, userId: user.id });
  } catch (err) {
    return json(500, { error: `Domain registered with Netlify but mapping save failed: ${explainBlobStoreError(err)}` });
  }

  return json(200, {
    ok: true,
    domain,
    slug,
    alreadyRegistered: netlifyResult.alreadyRegistered,
    instructions: [
      `Point your domain's DNS to Netlify:`,
      `  CNAME  www  →  ${process.env.NETLIFY_SITE_URL || "your-site.netlify.app"}`,
      `  A      @    →  75.2.60.5`,
      `SSL will be provisioned automatically once DNS propagates (usually under an hour).`
    ].join("\n")
  });
}
