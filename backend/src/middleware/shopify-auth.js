const { verifySessionToken, extractSessionToken } = require('../shopify/session-token');
const { exchangeToken } = require('../shopify/token-exchange');
const { isConfigured, missingScopes } = require('../shopify/config');
const { upsertShop, getShopByDomain } = require('../shopify/shops');
const { ensureWebhooksForDomain } = require('../shopify/webhooks-registration');
const { resolveShopifyUser } = require('../shopify/users');

/**
 * A token that is missing scopes is re-exchanged, but at most this often per
 * shop. If Shopify itself has not granted the new scopes yet (the app version
 * was not released, or the merchant has not approved it), exchanging again
 * returns the same short token - retrying on every request would add a round
 * trip to Shopify to each one and change nothing.
 */
const SCOPE_RETRY_MS = 10 * 60 * 1000;
const lastScopeRefresh = new Map(); // shop domain -> ms timestamp

function shouldRefreshForScopes(domain, now = Date.now()) {
  const last = lastScopeRefresh.get(domain);
  if (last && now - last < SCOPE_RETRY_MS) return false;
  lastScopeRefresh.set(domain, now);
  return true;
}

/**
 * Authenticate an embedded-admin request using a Shopify App Bridge session
 * token, and make sure we hold an offline access token for that shop.
 *
 * Runs BEFORE middleware/shop-context.js: it sets req.shopDomain, which
 * shop-context turns into req.shopId.
 *
 * Session tokens live one minute and App Bridge mints a fresh one per request,
 * so an expired token is normal, not an attack. The documented contract is to
 * answer XHR with 401 plus X-Shopify-Retry-Invalid-Session-Request: 1, which
 * tells App Bridge to fetch a new token and retry.
 */
async function shopifyAuth(req, res, next) {
  if (!isConfigured()) return next();

  const token = extractSessionToken(req);
  if (!token) return next(); // fall through to legacy JWT auth

  let verified;
  try {
    verified = verifySessionToken(token);
  } catch (error) {
    // A malformed token is not ours to interpret - it might be a legacy app JWT.
    if (error.name === 'JsonWebTokenError') return next();

    if (error.name === 'TokenExpiredError') {
      res.setHeader('X-Shopify-Retry-Invalid-Session-Request', '1');
      return res.status(401).json({ error: 'Session token expired' });
    }
    console.warn('Rejected Shopify session token:', error.message);
    return res.status(401).json({ error: 'Invalid session token' });
  }

  req.shopDomain = verified.shopDomain;
  req.shopifyUserId = verified.userId;
  req.isShopifyRequest = true;

  // Give the request a real identity. Without this, middleware/auth.js would
  // try to verify this Shopify-signed token against JWT_SECRET and reject it -
  // the embedded admin would render and then 401 on every call.
  try {
    req.user = await resolveShopifyUser(verified.shopDomain, verified.userId);
  } catch (error) {
    console.error('Could not resolve a user for the Shopify session:', error.message);
    return res.status(500).json({ error: 'Could not establish an identity for this Shopify session' });
  }

  // Managed installation means there is no OAuth callback to hang this off, so
  // the first authenticated request is where the offline token gets minted.
  //
  // It is also where a stale token gets replaced. A token carries the scopes
  // that were granted when it was minted and never gains new ones: adding a
  // scope to shopify.app.toml and approving it in the store does nothing for a
  // token already stored. This used to only exchange when there was no token
  // at all, so a shop installed before write_inventory was added kept a token
  // that could not read its own location, and every publish came up sold out.
  try {
    const shop = await getShopByDomain(verified.shopDomain);
    const isNewInstall = !shop || !shop.access_token || shop.uninstalled_at;
    const missing = isNewInstall ? [] : missingScopes(shop.scopes);
    const refreshForScopes = missing.length > 0 && shouldRefreshForScopes(verified.shopDomain);

    if (isNewInstall || refreshForScopes) {
      if (refreshForScopes) {
        console.log(`Stored token for ${verified.shopDomain} is missing ${missing.join(', ')} - exchanging for a new one`);
      }
      const exchanged = await exchangeToken(verified.shopDomain, token);
      await upsertShop({
        domain: verified.shopDomain,
        accessToken: exchanged.accessToken,
        scopes: exchanged.scopes,
        expiresIn: exchanged.expiresIn,
        refreshToken: exchanged.refreshToken,
        refreshTokenExpiresIn: exchanged.refreshTokenExpiresIn,
      });
      console.log(`Stored offline access token for ${verified.shopDomain}`);

      const stillMissing = missingScopes(exchanged.scopes);
      if (stillMissing.length) {
        console.warn(
          `Shopify has not granted ${stillMissing.join(', ')} to ${verified.shopDomain}. ` +
          'Release an app version with these scopes and approve it in the store; ' +
          `the app will pick them up within ${SCOPE_RETRY_MS / 60000} minutes of the next visit.`
        );
      }

      // shopify.app.toml's [webhooks] block only reaches Shopify via
      // `shopify app deploy`, which this project doesn't use - so a fresh
      // install has an access token but no subscriptions and would never see
      // an order. Register them for real, right now, instead of waiting on a
      // deploy that isn't coming. Not awaited: this request is serving the
      // embedded admin's first load, and a slow Shopify API call here
      // shouldn't hold that up - failures are logged and retried on the next
      // boot's ensureWebhooksForAllShops() regardless.
      if (isNewInstall) {
        ensureWebhooksForDomain(verified.shopDomain).catch((error) => {
          console.error(`Could not register webhooks for ${verified.shopDomain}:`, error.message);
        });
      }
    }
  } catch (error) {
    // Don't fail the request: the app is useful without an Admin API token,
    // because everything it needs arrives by webhook.
    console.error(`Token exchange failed for ${verified.shopDomain}:`, error.message);
  }

  next();
}

module.exports = shopifyAuth;
// Tests only: forget when each shop was last refreshed.
module.exports.resetScopeRefresh = () => lastScopeRefresh.clear();
