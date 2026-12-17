/**
 * Shopify app configuration.
 *
 * Distribution: CUSTOM (single store). This choice is irreversible on the app
 * record - a custom app cannot become a public App Store app later. Going
 * public means creating a second app record that shares this codebase, which is
 * why everything here is written per-shop rather than assuming one merchant.
 *
 * What custom distribution buys us, and what it costs:
 *   + Level 1 and Level 2 protected customer data with no review
 *   + no App Store review, no mandatory compliance webhooks
 *   + non-expiring offline access tokens (public apps created on or after
 *     2026-04-01 must use expiring tokens with 90-day refresh rotation)
 *   - no Billing API, so merchants cannot be charged through Shopify
 *
 * These primitives are hand-rolled rather than pulled from @shopify/shopify-api
 * because this app makes essentially no Admin API calls - it receives webhooks
 * and renders an embedded admin. That is three small, well-specified things
 * (HMAC verification, session-token verification, token exchange), all covered
 * by tests. If Admin API usage grows, reconsider.
 */

const REQUIRED = ['SHOPIFY_APP_CLIENT_ID', 'SHOPIFY_APP_CLIENT_SECRET'];

/**
 * The Admin API permissions the app needs. Keep in step with `scopes` in
 * shopify.app.toml - test/shopify-scopes.test.js fails if the two drift.
 *
 * This used to come from a SHOPIFY_SCOPES env var that defaulted to
 * 'read_orders' and was read by nothing, so it was wrong without anyone
 * noticing. The toml is what Shopify grants; this list is what the app checks
 * its stored token against (middleware/shopify-auth.js).
 */
const REQUIRED_SCOPES = [
  'read_orders',
  'read_products',
  'write_products',
  'write_publications',
  'write_inventory',
];

const config = {
  clientId: process.env.SHOPIFY_APP_CLIENT_ID || '',
  clientSecret: process.env.SHOPIFY_APP_CLIENT_SECRET || '',
  // Keep in step with [webhooks] api_version in shopify.app.toml.
  apiVersion: process.env.SHOPIFY_API_VERSION || '2026-07',
  scopes: REQUIRED_SCOPES,
  appUrl: process.env.SHOPIFY_APP_URL || process.env.FRONTEND_URL || '',
};

/** Is the Shopify integration configured at all? Lets the app boot without it. */
function isConfigured() {
  return Boolean(config.clientId && config.clientSecret);
}

function assertConfigured() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    throw new Error(`Shopify app is not configured. Missing: ${missing.join(', ')}`);
  }
}

const SHOP_DOMAIN_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

/** Never build a URL from an unvalidated shop value - it is attacker-supplied. */
function isValidShopDomain(domain) {
  return typeof domain === 'string' && domain.length <= 255 && SHOP_DOMAIN_RE.test(domain);
}

/**
 * Which required scopes a granted scope list does not cover.
 *
 * `granted` is what Shopify returned with the token: a comma-separated string
 * (or an array). A write_ scope implies its read_ scope, and Shopify does not
 * always list the implied one, so read_x counts as covered by write_x. A
 * missing or empty `granted` - shops stored before scopes were recorded -
 * covers nothing.
 */
function missingScopes(granted, required = REQUIRED_SCOPES) {
  const list = Array.isArray(granted) ? granted : String(granted || '').split(',');
  const have = new Set(list.map((s) => s.trim()).filter(Boolean));
  return required.filter((scope) => {
    if (have.has(scope)) return false;
    if (scope.startsWith('read_') && have.has(`write_${scope.slice('read_'.length)}`)) return false;
    return true;
  });
}

module.exports = { config, isConfigured, assertConfigured, isValidShopDomain, missingScopes, REQUIRED_SCOPES };
