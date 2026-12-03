/**
 * Custom-domain helpers shared by addCustomDomain and managePortfolio.
 *
 * Customers are told to point BOTH the apex and www at us, so a domain is always handled
 * as a pair. Handling only the hostname that was typed left the other one behind:
 *
 *   - Netlify redirects an unregistered www.<alias> to the site's PRIMARY domain (our
 *     app), so both hostnames must be registered as aliases.
 *   - The edge function looks up the exact hostname before falling back to its
 *     counterpart, so a stale counterpart record wins. Re-linking langkildecpa.com to a
 *     new portfolio left www.langkildecpa.com serving the old one.
 */

/**
 * The hostnames to handle for what the customer typed. Subdomains other than www
 * (portfolio.janesmith.com) are handled as typed, on their own.
 */
export function domainVariants(domain) {
  if (domain.startsWith("www.")) return [domain, domain.slice(4)];
  if (domain.split(".").length === 2) return [domain, `www.${domain}`];
  return [domain];
}

/**
 * Register every hostname as a Netlify domain alias. If Netlify also manages the DNS zone
 * for the domain, it will handle SSL provisioning automatically.
 */
export async function addNetlifyDomainAliases(domains) {
  const siteId = process.env.NETLIFY_SITE_ID;
  const token  = process.env.NETLIFY_AUTH_TOKEN;
  if (!siteId || !token) {
    return { ok: false, error: "NETLIFY_SITE_ID or NETLIFY_AUTH_TOKEN not configured." };
  }

  const listRes = await fetch(`https://api.netlify.com/api/v1/sites/${siteId}`, {
    headers: { authorization: `Bearer ${token}` }
  });
  if (!listRes.ok) {
    return { ok: false, error: `Netlify API error fetching site: ${listRes.status}` };
  }
  const site = await listRes.json();
  const existing = site.domain_aliases || [];
  const missing  = domains.filter(d => !existing.includes(d) && d !== site.custom_domain);
  if (missing.length === 0) return { ok: true, alreadyRegistered: true };

  const patchRes = await fetch(`https://api.netlify.com/api/v1/sites/${siteId}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ domain_aliases: [...existing, ...missing] })
  });
  if (!patchRes.ok) {
    const text = await patchRes.text();
    return { ok: false, error: `Netlify API error registering domain: ${patchRes.status} — ${text.slice(0, 200)}` };
  }
  return { ok: true, alreadyRegistered: false };
}

/** Read a domain record, or null if absent or unreadable. */
async function readMapping(store, hostname) {
  try {
    const raw = await store.get(`domain/${hostname}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Write the domain → slug record for the typed hostname and its counterpart.
 *
 * The typed hostname is written unconditionally, as it always has been. The counterpart
 * is written only if it is unclaimed or already this user's — a counterpart record owned
 * by someone else is left alone rather than silently taken over as a side effect.
 *
 * Throws if the typed hostname cannot be saved. Returns the hostnames actually written.
 */
export async function saveDomainMappings(store, domain, { slug, userId }) {
  const record = JSON.stringify({ slug, user_id: userId, registered_at: new Date().toISOString() });
  const [typed, ...others] = domainVariants(domain);

  await store.set(`domain/${typed}`, record);
  const written = [typed];

  for (const host of others) {
    const existing = await readMapping(store, host);
    if (existing && existing.user_id && existing.user_id !== userId) continue;
    try {
      await store.set(`domain/${host}`, record);
      written.push(host);
    } catch (err) {
      console.warn(`[customDomains] could not save counterpart ${host}:`, err?.message);
    }
  }
  return written;
}

/**
 * Delete the typed hostname's record and its counterpart's, when the counterpart is this
 * user's and points at the same portfolio. Returns the hostnames deleted.
 */
export async function deleteDomainMappings(store, domain, { userId, slug }) {
  const [typed, ...others] = domainVariants(domain);
  await store.delete(`domain/${typed}`);
  const deleted = [typed];

  const rootSlug = String(slug || "").replace(/-\d+$/, "");
  for (const host of others) {
    const existing = await readMapping(store, host);
    if (!existing || existing.user_id !== userId) continue;
    if (String(existing.slug || "").replace(/-\d+$/, "") !== rootSlug) continue;
    try {
      await store.delete(`domain/${host}`);
      deleted.push(host);
    } catch (err) {
      console.warn(`[customDomains] could not delete counterpart ${host}:`, err?.message);
    }
  }
  return deleted;
}
