/**
 * Publish an event to the storefront as a Shopify product.
 *
 * One product per event, one variant per ticket type. This inverts the original
 * direction - the merchant used to create the product and point a ticket type
 * at a variant - so the ticket types' shopify_variant_id values are now filled
 * in from what Shopify returns, and the order-matching pipeline downstream is
 * unchanged: it still matches a line item on variant id, then SKU.
 *
 * Identity is the product HANDLE, derived from the event id, with the stored
 * product id preferred when we have one. Two clicks of Publish cannot produce
 * two products.
 *
 * It was originally the `admit.event_id` metafield via productSet's `customId`,
 * which reads better - but the real API refuses it with METAFIELD_MISMATCH even
 * when the metafield is present with a matching value and a unique-values
 * definition exists. The stubbed test could not see that, because the stub
 * implemented the contract as documented rather than as built. A handle needs
 * no definition, no uniqueness capability, and no app-reserved-namespace
 * resolution, so it is the sturdier choice anyway.
 *
 * productSet is DECLARATIVE: variants absent from the input are removed. That
 * is what makes it the right call - the event is the source of truth and the
 * product should end up matching it exactly - but it also means the input must
 * always carry every ticket type, which is why buildProductInput takes the full
 * list rather than a delta.
 *
 * The event's date and location go up as product metafields so a theme can
 * render an events listing without calling back here. They are stored under the
 * `admit` namespace with storefront access, and the block in
 * extensions/ reads them.
 */

const db = require('../config/database');
const { forShop, assertNoUserErrors, gid } = require('../shopify/admin-api');
const { ensureDefinitions } = require('../shopify/metafield-definitions');

const NAMESPACE = 'admit';
const OPTION_NAME = 'Ticket';

const PRIMARY_LOCATION_QUERY = `
  query AdmitPrimaryLocation {
    location { id name }
  }
`;

/**
 * Where stock is held. Tickets are not really stocked anywhere, but Shopify
 * needs a location to hold a number against, and the shop's default is the one
 * every store has.
 */
async function primaryLocation(shopId) {
  try {
    const data = await forShop(shopId, PRIMARY_LOCATION_QUERY, {});
    const id = data?.location?.id || null;
    return { id, reason: id ? null : 'Shopify returned no primary location' };
  } catch (error) {
    // Not fatal: without it the variant is still tracked, it just starts at
    // zero available and the count is set in Shopify.
    const reason = describeAdminError(error);
    console.warn('Could not read the primary location, publishing without an opening stock level:', reason);
    return { id: null, reason };
  }
}

/**
 * Shopify's own words for why a call failed, short enough to show a merchant.
 * AdminApiError's message embeds the raw GraphQL errors as JSON; the
 * individual messages ("Access denied for location field. Required access:
 * ...") are what actually says what is wrong.
 */
function describeAdminError(error) {
  const messages = (error?.graphqlErrors || []).map((e) => e?.message).filter(Boolean);
  if (messages.length) return messages.join('; ');
  return error?.message || 'unknown error';
}

const ONLINE_STORE_QUERY = `
  query AdmitOnlineStore {
    publications(first: 20, catalogType: APP) { nodes { id name } }
  }
`;

const PUBLISH_TO_CHANNEL = `
  mutation AdmitPublishToChannel($id: ID!, $input: [PublicationInput!]!) {
    publishablePublish(id: $id, input: $input) {
      publishable { ... on Product { id onlineStoreUrl } }
      userErrors { field message }
    }
  }
`;

/**
 * productSet creates the product but does NOT put it on any sales channel, so a
 * "published" event came back with onlineStoreUrl null and was invisible on the
 * storefront - correct product, correct variants, nobody could buy it. Found
 * against the real API; the stub had no concept of channels.
 */
async function publishToOnlineStore(shopId, productGid) {
  const pubs = await forShop(shopId, ONLINE_STORE_QUERY, {});
  const onlineStore = (pubs?.publications?.nodes || []).find((n) => n.name === 'Online Store');
  if (!onlineStore) {
    console.warn('No Online Store publication found - the product will not be visible on the storefront.');
    return null;
  }
  const result = await forShop(shopId, PUBLISH_TO_CHANNEL, {
    id: productGid,
    input: [{ publicationId: onlineStore.id }],
  });
  assertNoUserErrors(result?.publishablePublish, 'Putting the event on the Online Store');
  return result.publishablePublish.publishable?.onlineStoreUrl || null;
}

const PUBLISH_MUTATION = `
  mutation AdmitPublishEvent($input: ProductSetInput!, $identifier: ProductSetIdentifiers) {
    productSet(input: $input, identifier: $identifier, synchronous: true) {
      product {
        id
        handle
        status
        onlineStoreUrl
        variants(first: 100) {
          nodes { id title sku price }
        }
      }
      userErrors { field message code }
    }
  }
`;

/** Deterministic, so the upsert finds the same product every time. */
function handleFor(event) {
  return `admit-event-${event.id}`;
}

const DEFAULT_TIMEZONE = 'America/Chicago';

/** Minutes the zone is ahead of UTC at a given instant (DST-aware). */
function zoneOffsetMinutes(instantMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(instantMs));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((wall - instantMs) / 60000);
}

/**
 * starts_at is a naive local time in the shop's own timezone. A date_time
 * metafield sent without an offset is read as UTC, so a 7pm show in Chicago
 * landed on the storefront as 1pm. Attach the shop's offset for that date.
 */
function isoish(value, timeZone = DEFAULT_TIMEZONE) {
  if (!value) return null;
  const naive = String(value).replace(' ', 'T').slice(0, 19);
  const m = naive.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return naive;
  const [, y, mo, d, h, mi, sec] = m.map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, sec || 0);

  let zone = timeZone;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); } catch { zone = DEFAULT_TIMEZONE; }
  // Second pass settles the offset when the first guess straddles a DST change.
  let offset = zoneOffsetMinutes(asUtc, zone);
  offset = zoneOffsetMinutes(asUtc - offset * 60000, zone);

  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const base = m[6] ? naive : `${naive}:00`;
  return `${base}${sign}${hh}:${mm}`;
}

const escapeHtml = (text) => text
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The event form is a plain textarea, but descriptionHtml is HTML - sent raw,
 * line breaks collapse and a two-line lineup renders as one run-on line.
 * Anything that already contains tags is passed through untouched.
 */
function descriptionToHtml(text) {
  if (!text) return '';
  const value = String(text).trim();
  if (/<[a-z][\s\S]*>/i.test(value)) return value;
  return value
    .split(/\r?\n\s*\r?\n/)
    .map((para) => `<p>${escapeHtml(para.trim()).replace(/\r?\n/g, '<br>')}</p>`)
    .join('\n');
}

function metafieldsFor(event, timeZone = DEFAULT_TIMEZONE) {
  const fields = [
    { namespace: NAMESPACE, key: 'event_id', type: 'single_line_text_field', value: String(event.id) },
    { namespace: NAMESPACE, key: 'starts_at', type: 'date_time', value: isoish(event.starts_at, timeZone) },
  ];
  if (event.ends_at) {
    fields.push({ namespace: NAMESPACE, key: 'ends_at', type: 'date_time', value: isoish(event.ends_at, timeZone) });
  }
  if (event.location) {
    fields.push({ namespace: NAMESPACE, key: 'location', type: 'single_line_text_field', value: event.location });
  }
  return fields;
}

/**
 * @param {object} event
 * @param {Array} ticketTypes  every type the event has, in display order
 * @param {object} options     { collectionIds, status }
 */
function buildProductInput(event, ticketTypes, {
  collectionIds = [], status, locationId = null, timeZone = DEFAULT_TIMEZONE,
} = {}) {
  const sellable = ticketTypes.filter((t) => t.active !== false);
  if (sellable.length === 0) {
    throw new Error('An event needs at least one active ticket type before it can be published.');
  }

  // Variant titles must be unique within a product - they are the option value.
  const seen = new Set();
  const variants = sellable.map((t, index) => {
    let name = (t.name || 'General Admission').trim();
    while (seen.has(name.toLowerCase())) name = `${name} (${index + 1})`;
    seen.add(name.toLowerCase());

    const variant = {
      optionValues: [{ optionName: OPTION_NAME, name }],
      price: t.price == null ? '0.00' : String(t.price),
      position: index + 1,
      // Shopify owns the count. It tracks stock and REFUSES to sell past it, so
      // a sold-out show stops selling at the checkout rather than after the
      // fact - the app finding out from a webhook is always too late.
      inventoryItem: { tracked: true, requiresShipping: false },
      inventoryPolicy: 'DENY',
      taxable: true,
      metafields: [
        { namespace: NAMESPACE, key: 'ticket_type_id', type: 'single_line_text_field', value: String(t.id) },
      ],
    };
    // Reuse the existing variant where we already know it, so a rename edits
    // rather than replaces - replacing would orphan tickets already sold.
    if (t.shopify_variant_id) variant.id = `gid://shopify/ProductVariant/${t.shopify_variant_id}`;
    if (t.shopify_sku) variant.sku = t.shopify_sku;

    // Stock is seeded ONCE, when the variant is first created. Re-publishing
    // must not resend it: Shopify decrements as tickets sell, so setting it
    // again would silently restore the count and let the show oversell. After
    // the first publish the number in Shopify is the live one, and that is
    // where it gets changed.
    const isNew = !t.shopify_variant_id;
    if (isNew && t.capacity != null && locationId) {
      variant.inventoryQuantities = [
        { locationId, name: 'available', quantity: Number(t.capacity) },
      ];
    }
    return variant;
  });

  return {
    handle: handleFor(event),
    title: event.name,
    descriptionHtml: descriptionToHtml(event.description),
    status: status || (event.active === false ? 'DRAFT' : 'ACTIVE'),
    productType: 'Event Ticket',
    // 'event' is what puts the product in the store's Events collection - it is
    // a smart collection with the rule TAG EQUALS "event", so this tag is the
    // membership. 'admit-event' is just so app-made products are easy to pick
    // out in the admin; identity for upserting is the metafield, not a tag.
    tags: ['event', 'admit-event'],
    productOptions: [{
      name: OPTION_NAME,
      position: 1,
      values: variants.map((v) => ({ name: v.optionValues[0].name })),
    }],
    variants,
    metafields: metafieldsFor(event, timeZone),
    ...(collectionIds.length ? { collections: collectionIds } : {}),
  };
}

async function loadEvent(shopId, eventId) {
  const event = (await db.query(
    'SELECT * FROM events WHERE id = $1 AND shop_id = $2', [eventId, shopId]
  )).rows[0];
  if (!event) return null;

  const ticketTypes = (await db.query(
    `SELECT * FROM event_ticket_types WHERE event_id = $1 AND shop_id = $2 ORDER BY sort_order, id`,
    [eventId, shopId]
  )).rows;

  const settings = (await db.query(
    'SELECT timezone FROM settings WHERE shop_id = $1', [shopId]
  )).rows[0];
  return { event, ticketTypes, timeZone: settings?.timezone || DEFAULT_TIMEZONE };
}

/**
 * Match the variants Shopify returned back onto our ticket types, and store the
 * ids. Matched by option title, because that is what we set it from - SKU is
 * optional and the id is what we are trying to learn.
 */
async function recordVariantIds(shopId, ticketTypes, variantNodes) {
  const byTitle = new Map(variantNodes.map((v) => [String(v.title).toLowerCase(), v]));
  const updated = [];

  for (const type of ticketTypes) {
    if (type.active === false) continue;
    const node = byTitle.get(String(type.name).trim().toLowerCase());
    const numericId = gid.toNumeric(node?.id);
    if (!numericId || String(type.shopify_variant_id) === numericId) continue;

    await db.query(
      'UPDATE event_ticket_types SET shopify_variant_id = $1, updated_at = NOW() WHERE id = $2 AND shop_id = $3',
      [numericId, type.id, shopId]
    );
    updated.push({ ticket_type_id: type.id, name: type.name, shopify_variant_id: numericId });
  }
  return updated;
}

async function publishEvent(shopId, eventId, { collectionIds = [], status } = {}) {
  const loaded = await loadEvent(shopId, eventId);
  if (!loaded) return null;
  const { event, ticketTypes, timeZone } = loaded;

  // Without these, the metafields are written but the theme cannot read them,
  // so every event would render with no date and nothing would say why.
  await ensureDefinitions(shopId);

  // Only needed when there is a new variant to seed.
  const needsLocation = ticketTypes.some((t) => t.active !== false && !t.shopify_variant_id && t.capacity != null);
  const location = needsLocation ? await primaryLocation(shopId) : { id: null, reason: null };
  const locationId = location.id;

  const input = buildProductInput(event, ticketTypes, { collectionIds, status, locationId, timeZone });

  // Without a location the new variants are created at zero with DENY - sold
  // out the moment they go live. That used to be a console.warn nobody saw.
  const stockWarning = needsLocation && !locationId
    ? `Ticket stock wasn't set because the app couldn't read the shop's location (Shopify said: ${location.reason}). `
      + 'New ticket types start at 0, so they show as sold out until you set the quantity on the product in Shopify.'
    : null;

  let data;
  try {
    data = await forShop(shopId, PUBLISH_MUTATION, {
      input,
      // Prefer the id we already hold; fall back to the deterministic handle.
      identifier: event.shopify_product_id
        ? { id: `gid://shopify/Product/${event.shopify_product_id}` }
        : { handle: handleFor(event) },
    });
    assertNoUserErrors(data?.productSet, 'Publishing the event');
  } catch (error) {
    await db.query(
      'UPDATE events SET publish_error = $1, updated_at = NOW() WHERE id = $2 AND shop_id = $3',
      [error.message || 'Unknown error', eventId, shopId]
    );
    throw error;
  }

  const product = data.productSet.product;
  const variantNodes = product?.variants?.nodes || [];
  const mapped = await recordVariantIds(shopId, ticketTypes, variantNodes);

  // Creating it is not the same as putting it on sale.
  let onlineStoreUrl = product.onlineStoreUrl || null;
  // Carried into the save below rather than written here and then immediately
  // overwritten by it - a failure used to be recorded and wiped out in the same
  // publish, so the admin always looked like a clean success even when the
  // event never actually reached the storefront.
  let onlineStoreError = null;
  if (!onlineStoreUrl && (status || 'ACTIVE') !== 'DRAFT') {
    try {
      onlineStoreUrl = await publishToOnlineStore(shopId, product.id);
    } catch (error) {
      // The product exists and is correct; it is just not on the storefront
      // yet. Say so rather than failing the whole publish.
      console.error('Could not put the event on the Online Store:', error.message);
      onlineStoreError = `Created, but not added to the Online Store: ${error.message}`;
    }
  }

  const saved = await db.query(
    `UPDATE events
        SET shopify_product_id = $1, shopify_handle = $2, published_at = NOW(),
            publish_error = NULL, publish_warning = $3, updated_at = NOW()
      WHERE id = $4 AND shop_id = $5
      RETURNING *`,
    // The publish went through, so these are warnings, not errors: the product
    // exists, but something about it needs the merchant's attention. Kept in
    // their own column so the admin does not label a working publish "failed".
    [gid.toNumeric(product.id), product.handle,
      [onlineStoreError, stockWarning].filter(Boolean).join(' ') || null, eventId, shopId]
  );

  return {
    event: saved.rows[0],
    product: {
      id: gid.toNumeric(product.id),
      handle: product.handle,
      status: product.status,
      onlineStoreUrl,
    },
    mappedVariants: mapped,
  };
}

/**
 * Take the event off the storefront without deleting anything. Draft rather than
 * delete, deliberately: the product carries the order history for every ticket
 * already sold, and deleting it to "unpublish" would take that with it.
 */
async function unpublishEvent(shopId, eventId) {
  const loaded = await loadEvent(shopId, eventId);
  if (!loaded) return null;
  const { event, ticketTypes, timeZone } = loaded;
  if (!event.published_at) return { event, product: null, alreadyUnpublished: true };

  const input = buildProductInput(event, ticketTypes, { status: 'DRAFT', timeZone });
  const data = await forShop(shopId, PUBLISH_MUTATION, {
    input,
    identifier: event.shopify_product_id
      ? { id: `gid://shopify/Product/${event.shopify_product_id}` }
      : { handle: handleFor(event) },
  });
  assertNoUserErrors(data?.productSet, 'Unpublishing the event');

  const saved = await db.query(
    // A warning about the live product (stock, storefront) means nothing once
    // it is taken down.
    'UPDATE events SET published_at = NULL, publish_warning = NULL, updated_at = NOW() WHERE id = $1 AND shop_id = $2 RETURNING *',
    [eventId, shopId]
  );
  return { event: saved.rows[0], product: { status: data.productSet.product?.status } };
}

module.exports = {
  publishEvent,
  handleFor,
  unpublishEvent,
  buildProductInput,
  metafieldsFor,
  isoish,
  descriptionToHtml,
  NAMESPACE,
  OPTION_NAME,
  PUBLISH_MUTATION,
};
