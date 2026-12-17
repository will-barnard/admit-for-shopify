/*
 * The stored Shopify token must keep up with the scopes the app needs.
 *
 * A token carries the scopes granted when it was minted and never gains new
 * ones. The app used to exchange for a token only when it had none, so a shop
 * installed before write_inventory was added kept a token that could not read
 * its own location, and every publish came up sold out with no explanation.
 *
 * Requires a real, EMPTY Postgres database - it truncates tables.
 *
 *   DATABASE_URL=... node src/migrations/run.js
 *   DATABASE_URL=... npm run test:shopify-scopes
 *
 * No network calls: token exchange is stubbed.
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const CLIENT_ID = 'scopes-client-id';
const CLIENT_SECRET = 'scopes-client-secret';
process.env.SHOPIFY_APP_CLIENT_ID = CLIENT_ID;
process.env.SHOPIFY_APP_CLIENT_SECRET = CLIENT_SECRET;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'scopes-legacy-secret';
process.env.PORT = process.env.PORT || '3994';
process.env.DEFAULT_SHOP_DOMAIN = 'scope-shop.myshopify.com';

// Stub token exchange before the middleware loads it.
const exchanges = [];
let grantedScopes = 'read_orders,write_products,write_publications,write_inventory';
const tokenExchangePath = require.resolve('../src/shopify/token-exchange');
require.cache[tokenExchangePath] = {
  id: tokenExchangePath,
  filename: tokenExchangePath,
  loaded: true,
  exports: {
    exchangeToken: async (shopDomain) => {
      exchanges.push(shopDomain);
      return { accessToken: `shpat_${exchanges.length}`, scopes: grantedScopes, expiresIn: null };
    },
  },
};

// Webhook registration would reach the network on a new install.
const webhooksPath = require.resolve('../src/shopify/webhooks-registration');
const webhookRegistrations = [];
require.cache[webhooksPath] = {
  id: webhooksPath,
  filename: webhooksPath,
  loaded: true,
  exports: {
    ensureWebhooksForDomain: async (d) => { webhookRegistrations.push(d); },
    ensureWebhooksForAllShops: async () => {},
  },
};

const db = require('../src/config/database');
const { missingScopes, REQUIRED_SCOPES } = require('../src/shopify/config');
const shopifyAuth = require('../src/middleware/shopify-auth');

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${detail}`); }
}
const q = (t, p) => db.query(t, p).then((r) => r.rows);

const DOMAIN = 'scope-shop.myshopify.com';
function sessionToken() {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({
    iss: `https://${DOMAIN}/admin`, dest: `https://${DOMAIN}`, aud: CLIENT_ID,
    sub: '77', exp: now + 60, nbf: now - 5, iat: now, jti: `j${Math.random()}`, sid: 's',
  }, CLIENT_SECRET, { algorithm: 'HS256' });
}

(async () => {
  console.log('\n1. which scopes a token is missing');
  check('a full grant covers everything', missingScopes(REQUIRED_SCOPES.join(',')).length === 0);
  check('write_x covers read_x',
    missingScopes('read_orders,write_products,write_publications,write_inventory').length === 0,
    JSON.stringify(missingScopes('read_orders,write_products,write_publications,write_inventory')));
  check('read_x does not cover write_x',
    missingScopes('read_orders,read_products,read_inventory,write_products,write_publications').includes('write_inventory'));
  check('a token from before write_inventory is missing it',
    JSON.stringify(missingScopes('read_orders,read_products,write_products,write_publications')) === '["write_inventory"]');
  check('no recorded scopes covers nothing', missingScopes(null).length === REQUIRED_SCOPES.length);
  check('whitespace in the grant is tolerated', missingScopes(` ${REQUIRED_SCOPES.join(' , ')} `).length === 0);

  console.log('\n2. the list matches shopify.app.toml');
  const tomlPath = path.join(__dirname, '..', '..', 'shopify.app.toml');
  if (fs.existsSync(tomlPath)) {
    const toml = fs.readFileSync(tomlPath, 'utf8');
    const line = toml.split('\n').find((l) => /^\s*scopes\s*=/.test(l));
    const declared = (line || '').replace(/^[^"]*"|"[^"]*$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
    check('REQUIRED_SCOPES is exactly the toml scopes',
      JSON.stringify([...declared].sort()) === JSON.stringify([...REQUIRED_SCOPES].sort()),
      `toml=${JSON.stringify(declared)} code=${JSON.stringify(REQUIRED_SCOPES)}`);
  } else {
    console.log('  SKIP  shopify.app.toml not found (running outside the repo)');
  }

  // -------------------------------------------------------------------------
  await db.query('TRUNCATE shops RESTART IDENTITY CASCADE');
  await db.query("DELETE FROM users WHERE username LIKE 'shopify:%'");

  const express = require('express');
  const app = express();
  app.use('/api', shopifyAuth);
  app.get('/api/ping', (req, res) => res.json({ ok: true }));
  const server = await new Promise((r) => { const s = app.listen(process.env.PORT, () => r(s)); });
  const ping = () => fetch(`http://127.0.0.1:${process.env.PORT}/api/ping`, {
    headers: { Authorization: `Bearer ${sessionToken()}` },
  });
  const stored = async () => (await q('SELECT access_token, scopes FROM shops WHERE domain = $1', [DOMAIN]))[0];

  console.log('\n3. a new install gets a token');
  let r = await ping();
  check('the request goes through', r.status === 200, String(r.status));
  check('  ...after one exchange', exchanges.length === 1, String(exchanges.length));
  check('  ...and webhooks are registered', webhookRegistrations.length === 1, String(webhookRegistrations.length));

  await ping();
  check('a token with every scope is not exchanged again', exchanges.length === 1, String(exchanges.length));

  console.log('\n4. a stale token is replaced');
  await db.query("UPDATE shops SET access_token = 'shpat_old', scopes = 'read_orders,read_products,write_products,write_publications' WHERE domain = $1", [DOMAIN]);
  shopifyAuth.resetScopeRefresh();
  r = await ping();
  check('the request still goes through', r.status === 200, String(r.status));
  check('  ...and the token is exchanged', exchanges.length === 2, String(exchanges.length));
  let shop = await stored();
  check('  ...the new token is stored', shop.access_token === 'shpat_2', shop.access_token);
  check('  ...with its scopes', missingScopes(shop.scopes).length === 0, shop.scopes);
  check('  ...without registering webhooks again', webhookRegistrations.length === 1, String(webhookRegistrations.length));

  console.log('\n5. a shop stored before scopes were recorded');
  await db.query("UPDATE shops SET access_token = 'shpat_legacy', scopes = NULL WHERE domain = $1", [DOMAIN]);
  shopifyAuth.resetScopeRefresh();
  await ping();
  shop = await stored();
  check('is refreshed too', exchanges.length === 3 && shop.access_token === 'shpat_3', `${exchanges.length} ${shop.access_token}`);

  console.log('\n6. when Shopify has not granted the scope yet');
  grantedScopes = 'read_orders,write_products,write_publications'; // not released / not approved
  await db.query("UPDATE shops SET access_token = 'shpat_short', scopes = $2 WHERE domain = $1", [DOMAIN, grantedScopes]);
  shopifyAuth.resetScopeRefresh();
  await ping();
  const afterFirst = exchanges.length;
  check('it tries once', afterFirst === 4, String(afterFirst));
  await ping();
  await ping();
  check('  ...and does not retry on every request', exchanges.length === afterFirst, String(exchanges.length));

  console.log(`\n${pass} passed, ${fail} failed`);
  server.close();
  await db.pool.end();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => { console.error('\nHARNESS ERROR:', e); process.exit(1); });
