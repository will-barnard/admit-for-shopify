<template>
  <div class="events">
    <PageHeader @change-password="showChangePassword" @logout="handleLogout" />
    <ChangePasswordModal v-if="isChangePasswordOpen" @close="isChangePasswordOpen = false" />

    <div class="container">
      <nav class="nav-tabs">
        <router-link to="/" class="nav-tab" exact-active-class="active">Dashboard</router-link>
        <router-link to="/events" class="nav-tab" active-class="active">Events</router-link>
        <router-link to="/tickets" class="nav-tab" active-class="active">Tickets</router-link>
        <router-link to="/stats" class="nav-tab" active-class="active">Stats</router-link>
        <router-link to="/settings" class="nav-tab" active-class="active">Settings</router-link>
        <router-link v-if="authStore.user?.role === 'superadmin'" to="/users" class="nav-tab" active-class="active">Users</router-link>
        <router-link v-if="authStore.user?.role === 'superadmin'" to="/webhooks" class="nav-tab" active-class="active">Webhooks</router-link>
        <router-link v-if="authStore.user?.role === 'superadmin'" to="/bulk-email" class="nav-tab" active-class="active">Bulk Email</router-link>
      </nav>

      <div class="page-header">
        <h2>Events</h2>
        <div class="page-header-actions">
          <label class="show-archived-toggle">
            <input v-model="showArchived" type="checkbox" @change="loadEvents" />
            Show archived
          </label>
          <button type="button" class="btn-help" @click="showHelp = !showHelp">
            {{ showHelp ? 'Hide guide' : 'How ticketing works' }}
          </button>
          <button @click="openCreateModal" class="btn-primary">+ New Event</button>
        </div>
      </div>

      <!-- Opened deliberately, or shown unprompted when there is nothing here
           yet - the first event is exactly when the Shopify hook-up is not
           obvious, because none of it lives in Shopify. -->
      <HowTicketingWorks
        v-if="showHelp"
        :dismissible="true"
        @close="showHelp = false"
      />

      <div v-if="loading" class="loading">Loading events...</div>
      <div v-else-if="error" class="error-message">{{ error }}</div>

      <div v-else class="events-list">
        <div v-if="events.length === 0" class="empty-state">
          <p v-if="showArchived">No events, archived or otherwise.</p>
          <template v-else>
            <p><strong>No events yet.</strong></p>
            <p class="empty-hint">
              An event lives only in this app — start with the product in Shopify, then create the
              event here and point its ticket types at the right variants.
            </p>
            <button @click="openCreateModal" class="btn-primary">Create your first event</button>
          </template>
        </div>

        <div
          v-for="event in events"
          :key="event.id"
          class="event-card"
          :class="{ inactive: !event.active, archived: event.archived }"
        >
          <div class="event-info">
            <div class="event-header">
              <h3>{{ event.name }}</h3>
              <span v-if="event.archived" class="badge archived-badge">Archived</span>
              <span v-else class="badge" :class="event.active ? 'active' : 'inactive'">
                {{ event.active ? 'Active' : 'Inactive' }}
              </span>
              <span v-if="event.published_at" class="badge published">On the storefront</span>
              <span v-else-if="event.shopify_product_id" class="badge unpublished">Taken down</span>
            </div>
            <p v-if="event.description" class="event-desc">{{ event.description }}</p>
            <div class="event-meta">
              <span v-if="event.starts_at"><strong>When:</strong> {{ formatWhen(event) }}</span>
              <span v-if="event.location"><strong>Location:</strong> {{ event.location }}</span>
              <span v-if="event.reminder_enabled" :class="{ 'reminder-sent': event.reminder_sent_at }">
                <strong>Reminder:</strong> {{ reminderLabel(event) }}
              </span>
              <span v-if="event.archived && event.archived_at">
                <strong>Archived:</strong> {{ formatDate(event.archived_at) }}
              </span>
            </div>

            <!-- Ticket types. A single-type event reads as one quiet line; a
                 multi-type event gets one chip per type. -->
            <div class="ticket-types">
              <span
                v-for="tt in (event.ticket_types || [])"
                :key="tt.id"
                class="type-chip"
                :class="{
                  unmapped: !isMapped(tt),
                  'type-inactive': tt.active === false,
                  'type-full': capacityState(tt) === 'full',
                  'type-over': capacityState(tt) === 'over',
                }"
                :title="mappingLabel(tt)"
              >
                <span class="type-name">{{ tt.name }}</span>
                <span class="type-count">{{ tt.ticket_count || 0 }}<template v-if="tt.capacity">/{{ tt.capacity }}</template></span>
                <span v-if="capacityState(tt) === 'over'" class="type-warn">oversold</span>
                <span v-else-if="capacityState(tt) === 'full'" class="type-warn">full</span>
                <span v-if="!isMapped(tt)" class="type-warn" title="No Shopify variant or SKU - orders will never match this type">not mapped</span>
                <!-- Only when embedded: the store handle comes from App Bridge,
                     so a standalone page has no way to build this URL. -->
                <a
                  v-if="adminProductUrl(tt)"
                  :href="adminProductUrl(tt)"
                  target="_top"
                  class="type-link"
                  title="Open this product in the Shopify admin"
                  @click.stop
                >open in Shopify</a>
              </span>
              <span v-if="!(event.ticket_types || []).length" class="type-chip unmapped">no ticket types</span>
            </div>

            <div class="event-stats">
              <span class="stat">{{ event.ticket_count || 0 }} tickets</span>
              <span class="stat">{{ event.checkin_count || 0 }} checked in</span>
            </div>

            <!-- A refusal from Shopify is recorded on the event so it is visible
                 here rather than only in a server log. A warning is different:
                 the publish worked, but something about the product needs a
                 look (e.g. stock not set). -->
            <p v-if="event.publish_error" class="publish-error">
              Last publish failed: {{ event.publish_error }}
            </p>
            <p v-if="event.publish_warning" class="publish-warning">
              Published, but needs attention: {{ event.publish_warning }}
              <button class="link-button" @click.stop="dismissPublishWarning(event)">Dismiss</button>
            </p>
          </div>
          <div class="event-actions">
            <button @click="openEditModal(event)" class="btn-small" :disabled="event.archived">Edit</button>
            <button
              @click="openGuestListModal(event)"
              class="btn-small"
              title="Email this event's guest list (names, ticket counts, emails) to whoever you specify"
            >
              Email guest list
            </button>
            <button
              v-if="!event.published_at"
              class="btn-small btn-publish"
              :disabled="event.archived || publishing === event.id"
              title="Create or update this event's Shopify product, one variant per ticket type"
              @click="publishEvent(event)"
            >
              {{ publishing === event.id ? 'Publishing…' : 'Publish' }}
            </button>
            <button
              v-else
              class="btn-small"
              :disabled="publishing === event.id"
              title="Set the product back to draft. Nothing is deleted."
              @click="unpublishEvent(event)"
            >
              {{ publishing === event.id ? 'Working…' : 'Take down' }}
            </button>
            <button
              v-if="!event.archived"
              @click="archiveEvent(event)"
              class="btn-small"
              title="Hide this event from the dashboard and stats. Tickets become unscannable."
            >
              Archive
            </button>
            <button
              v-else
              @click="unarchiveEvent(event)"
              class="btn-small"
              title="Restore this event to the dashboard."
            >
              Unarchive
            </button>
            <button
              @click="deleteEvent(event)"
              class="btn-small btn-danger"
              :disabled="event.ticket_count > 0"
            >
              Delete
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Create/Edit Modal -->
    <div v-if="showModal" class="modal-overlay" @click.self="closeModal">
      <div class="modal">
        <h3>{{ editingEvent ? 'Edit Event' : 'Create Event' }}</h3>
        <form @submit.prevent="saveEvent">
          <div class="form-group">
            <label>Event Name *</label>
            <input v-model="form.name" type="text" required placeholder="e.g. Summer Music Festival" />
          </div>
          <div class="form-group">
            <label>Description</label>
            <textarea v-model="form.description" placeholder="Optional description" rows="3"></textarea>
          </div>
          <div class="form-row">
            <div class="form-group">
              <label>Start Date *</label>
              <input v-model="form.start_date" type="date" required />
            </div>
            <div class="form-group">
              <label>Start Time</label>
              <input v-model="form.start_time" type="time" />
              <p class="hint">Leave blank if the time is not settled.</p>
            </div>
          </div>

          <div class="form-group">
            <label class="checkbox-label">
              <input v-model="form.has_end" type="checkbox" @change="onHasEndChanged" />
              Runs until a later date or time
            </label>
            <p class="hint">A two-day pass, a festival weekend, or an evening that runs past midnight.</p>
          </div>

          <div v-if="form.has_end" class="form-row">
            <div class="form-group">
              <label>End Date</label>
              <input v-model="form.end_date" type="date" />
            </div>
            <div class="form-group">
              <label>End Time</label>
              <input v-model="form.end_time" type="time" />
              <p class="hint">Blank means the end of that day.</p>
            </div>
          </div>
          <div class="form-group">
            <label>Location</label>
            <input v-model="form.location" type="text" placeholder="e.g. Convention Center, Hall A" />
          </div>

          <div class="form-group">
            <label class="checkbox-label">
              <input v-model="form.reminder_enabled" type="checkbox" />
              Send a reminder email the day of the event
            </label>
            <div v-if="form.reminder_enabled" class="form-row reminder-row">
              <div class="form-group">
                <label>Reminder time</label>
                <input v-model="form.reminder_time" type="time" required />
                <p class="hint">Sent once, on the event's own date, to everyone with a valid ticket.</p>
              </div>
            </div>
            <p v-if="editingEvent && editingEvent.reminder_sent_at" class="hint reminder-sent-hint">
              Already sent for this event, at {{ prettyTime(editingEvent.reminder_sent_at) }} on
              {{ prettyDate(editingEvent.reminder_sent_at) }}. Changing the time or toggling this
              off and back on will let it send again.
            </p>
            <button
              v-if="editingEvent && form.reminder_enabled && authStore.user?.role === 'superadmin'"
              type="button"
              class="btn-link"
              :disabled="sendingReminder"
              @click="sendReminderNow(editingEvent)"
            >
              {{ sendingReminder ? 'Sending…' : (editingEvent.reminder_sent_at ? 'Send again now' : 'Send now (test)') }}
            </button>
          </div>

          <!-- Ticket types -->
          <div class="form-group">
            <div class="section-head">
              <label>{{ types.length > 1 ? 'Ticket types' : 'Ticket type' }}</label>
              <button type="button" class="btn-link" @click="addType">+ Add another</button>
            </div>
            <p class="hint">
              Each type maps to one Shopify variant. Orders match on variant ID first, then SKU.
              One type is all a simple event needs.
              <template v-if="embedded"> Use <em>Pick in Shopify</em> rather than typing an ID.</template>
              <a href="#" class="hint-link" @click.prevent="openHelpFromModal">How does this connect to Shopify?</a>
            </p>

            <div v-for="(t, i) in types" :key="t.key" class="type-row">
              <div class="type-row-main">
                <input
                  v-model="t.name"
                  type="text"
                  class="type-input name"
                  required
                  placeholder="Ticket type name, e.g. General Admission"
                />
                <button
                  v-if="embedded"
                  type="button"
                  class="btn-pick"
                  :disabled="picking === t.key"
                  title="Choose the Shopify variant this ticket type sells as"
                  @click="pickFor(t)"
                >
                  {{ picking === t.key ? 'Opening…' : 'Pick in Shopify' }}
                </button>
                <button
                  type="button"
                  class="btn-remove"
                  :disabled="types.length <= 1 || (t.ticket_count || 0) > 0"
                  :title="removeTitle(t)"
                  @click="removeType(i)"
                >
                  Remove
                </button>
              </div>
              <p v-if="t.picked_label" class="picked-label">Linked to {{ t.picked_label }}</p>
              <div class="type-row-fields">
                <label class="mini">
                  Shopify variant ID
                  <input v-model="t.shopify_variant_id" type="text" class="type-input" placeholder="e.g. 45123456789012" />
                </label>
                <label class="mini">
                  SKU (fallback)
                  <input v-model="t.shopify_sku" type="text" class="type-input" placeholder="e.g. summer-fest-vip" />
                </label>
                <label class="mini narrow">
                  Price
                  <input v-model="t.price" type="number" min="0" step="0.01" class="type-input" placeholder="0.00" />
                </label>
                <label class="mini narrow">
                  Capacity
                  <input v-model="t.capacity" type="number" min="0" class="type-input" placeholder="none" />
                </label>
              </div>
              <div class="type-row-foot">
                <label class="checkbox-label small">
                  <input v-model="t.active" type="checkbox" />
                  Selling
                </label>
                <span v-if="(t.ticket_count || 0) > 0" class="issued-note">{{ t.ticket_count }} issued</span>
                <span v-if="!t.shopify_variant_id && !t.shopify_sku" class="unmapped-note">
                  Not mapped - Shopify orders will never create this ticket
                </span>
              </div>
            </div>
          </div>

          <div class="form-group">
            <label class="checkbox-label">
              <input v-model="form.active" type="checkbox" />
              Active (accepts new tickets)
            </label>
          </div>
          <div v-if="modalError" class="error-message">{{ modalError }}</div>
          <div class="modal-actions">
            <button type="button" @click="closeModal" class="btn-secondary">Cancel</button>
            <button type="submit" class="btn-primary" :disabled="saving">
              {{ saving ? 'Saving...' : (editingEvent ? 'Update' : 'Create') }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <!-- Email guest list -->
    <div v-if="showGuestListModal" class="modal-overlay" @click.self="closeGuestListModal">
      <div class="modal modal-narrow">
        <h3>Email guest list</h3>
        <p class="hint">
          Sends a table of everyone with a valid ticket to "{{ guestListEvent?.name }}" - name, email,
          and how many tickets they hold - to whoever you list below, as both an inline table and a CSV
          attachment. This is a report about your guests, sent to your team; it does not go to the guests
          themselves.
        </p>
        <form @submit.prevent="sendGuestListEmail">
          <div class="form-group">
            <label>Recipient(s)</label>
            <textarea
              v-model="guestListRecipients"
              rows="3"
              placeholder="e.g. door-staff@yourshop.com, you@yourshop.com"
              required
            ></textarea>
            <p class="hint">One or more email addresses, separated by commas, spaces, or new lines.</p>
          </div>
          <div v-if="guestListError" class="error-message">{{ guestListError }}</div>
          <div class="modal-actions">
            <button type="button" @click="closeGuestListModal" class="btn-secondary">Cancel</button>
            <button type="submit" class="btn-primary" :disabled="guestListSending">
              {{ guestListSending ? 'Sending…' : 'Send' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </div>
</template>

<script>
import { ref, reactive, onMounted } from 'vue';
import { useRouter } from 'vue-router';
import { useAuthStore } from '@/stores/auth';
import axios from 'axios';
import ChangePasswordModal from '@/components/ChangePasswordModal.vue';
import PageHeader from '@/components/PageHeader.vue';
import { isEmbedded, pickVariant, shopDomain } from '@/shopify';
import HowTicketingWorks from '@/components/HowTicketingWorks.vue';

let rowKey = 0;

export default {
  name: 'Events',
  components: { ChangePasswordModal, PageHeader, HowTicketingWorks },
  setup() {
    const router = useRouter();
    const authStore = useAuthStore();

    const events = ref([]);
    const loading = ref(true);
    const error = ref('');
    const isChangePasswordOpen = ref(false);
    const showModal = ref(false);
    const editingEvent = ref(null);
    const saving = ref(false);
    const modalError = ref('');
    const showArchived = ref(false);
    const showHelp = ref(false);
    const publishing = ref(null);
    const sendingReminder = ref(false);
    const showGuestListModal = ref(false);
    const guestListEvent = ref(null);
    const guestListRecipients = ref('');
    const guestListSending = ref(false);
    const guestListError = ref('');

    const form = reactive({
      name: '',
      description: '',
      start_date: '',
      start_time: '',
      has_end: false,
      end_date: '',
      end_time: '',
      location: '',
      active: true,
      reminder_enabled: false,
      reminder_time: ''
    });

    // Editable ticket-type rows. `id` is present for rows that already exist in
    // the database; rows without one are created on save. `original` holds the
    // set of ids we started with, so removals become DELETEs.
    const types = ref([]);
    const originalTypeIds = ref([]);

    // The Shopify variant picker only exists inside the Shopify admin. When the
    // app is opened directly, the variant ID and SKU fields stay hand-typed.
    const embedded = ref(isEmbedded());
    const picking = ref(null);

    const blankType = (name = '') => ({
      key: ++rowKey,
      id: null,
      name,
      shopify_variant_id: '',
      shopify_product_id: '',
      shopify_sku: '',
      price: '',
      capacity: '',
      active: true,
      ticket_count: 0,
      picked_label: ''
    });

    // Timestamps come back naive (no zone) because that is how they are stored:
    // a venue means local wall-clock time. Split the string rather than going
    // through Date, which would reinterpret it in the browser's zone and could
    // move the day.
    const splitStamp = (value) => {
      if (!value) return { date: '', time: '' };
      const [datePart, timePart = ''] = String(value).replace('T', ' ').split(' ');
      const hhmm = timePart.slice(0, 5);
      return { date: datePart, time: hhmm === '00:00' ? '' : hhmm };
    };

    const prettyDate = (value) => {
      const { date } = splitStamp(value);
      if (!date) return '';
      const [y, m, d] = date.split('-').map(Number);
      return new Date(y, m - 1, d).toLocaleDateString(undefined, {
        weekday: 'short', month: 'short', day: 'numeric', year: 'numeric',
      });
    };

    const prettyTime = (value) => {
      const { time } = splitStamp(value);
      if (!time) return '';
      const [h, min] = time.split(':').map(Number);
      return new Date(2000, 0, 1, h, min).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    };

    // One line covering both shapes: a single evening, or a run of days.
    const formatWhen = (event) => {
      const start = splitStamp(event.starts_at);
      const end = splitStamp(event.ends_at);
      const startText = [prettyDate(event.starts_at), prettyTime(event.starts_at)].filter(Boolean).join(', ');
      if (!event.ends_at) return startText;
      if (end.date === start.date) {
        const endTime = prettyTime(event.ends_at);
        return endTime ? `${startText} – ${endTime}` : startText;
      }
      return `${startText} – ${[prettyDate(event.ends_at), prettyTime(event.ends_at)].filter(Boolean).join(', ')}`;
    };

    const reminderLabel = (event) => {
      const time = prettyTime(`2000-01-01 ${event.reminder_time || ''}`.trim());
      if (event.reminder_sent_at) {
        return `sent (was set for ${time || 'day of'})`;
      }
      return time ? `${time}, day of (not sent yet)` : 'day of (not sent yet)';
    };

    // Close the form first - the guide sits behind the modal otherwise.
    const openHelpFromModal = () => {
      showModal.value = false;
      showHelp.value = true;
    };

    const onHasEndChanged = () => {
      if (form.has_end && !form.end_date) form.end_date = form.start_date;
      if (!form.has_end) { form.end_date = ''; form.end_time = ''; }
    };

    const isMapped = (t) => Boolean(t.shopify_variant_id || t.shopify_sku);

    // Only meaningful once a capacity is set - an uncapped type is unlimited
    // and should read as neither full nor oversold.
    const capacityState = (t) => {
      if (t.capacity === null || t.capacity === undefined || t.capacity === '') return null;
      const sold = Number(t.ticket_count || 0);
      const cap = Number(t.capacity);
      if (sold > cap) return 'over';
      if (sold >= cap) return 'full';
      return null;
    };

    // https://admin.shopify.com/store/<handle>/products/<id>. The handle is the
    // first label of the myshopify domain, which only App Bridge knows.
    const storeHandle = () => (shopDomain() || '').split('.')[0] || null;

    const adminProductUrl = (t) => {
      const handle = embedded.value ? storeHandle() : null;
      if (!handle || !t.shopify_product_id) return null;
      const base = `https://admin.shopify.com/store/${handle}/products/${t.shopify_product_id}`;
      return t.shopify_variant_id ? `${base}/variants/${t.shopify_variant_id}` : base;
    };

    const mappingLabel = (t) => {
      if (t.shopify_variant_id) return `Variant ${t.shopify_variant_id}`;
      if (t.shopify_sku) return `SKU ${t.shopify_sku}`;
      return 'Not mapped to Shopify';
    };

    const removeTitle = (t) => {
      if ((t.ticket_count || 0) > 0) return 'Tickets have been issued for this type. Untick "Selling" instead.';
      if (types.value.length <= 1) return 'An event needs at least one ticket type';
      return 'Remove this ticket type';
    };

    const resetForm = () => {
      form.name = '';
      form.description = '';
      form.start_date = '';
      form.start_time = '';
      form.has_end = false;
      form.end_date = '';
      form.end_time = '';
      form.location = '';
      form.active = true;
      form.reminder_enabled = false;
      form.reminder_time = '';
      types.value = [blankType('General Admission')];
      originalTypeIds.value = [];
      modalError.value = '';
    };

    const loadEvents = async () => {
      loading.value = true;
      try {
        const params = showArchived.value ? { include_archived: 'true' } : {};
        const response = await axios.get('/api/events', { params });
        events.value = response.data;
        // Nothing set up yet: lead with the explanation rather than an empty
        // page and a New Event button that does not say what happens next.
        if (events.value.length === 0 && !showArchived.value) showHelp.value = true;
      } catch (err) {
        error.value = 'Failed to load events';
      } finally {
        loading.value = false;
      }
    };

    const openCreateModal = () => {
      resetForm();
      editingEvent.value = null;
      showModal.value = true;
    };

    const openEditModal = async (event) => {
      resetForm();
      editingEvent.value = event;
      form.name = event.name;
      form.description = event.description || '';
      const start = splitStamp(event.starts_at);
      const end = splitStamp(event.ends_at);
      form.start_date = start.date;
      form.start_time = start.time;
      form.has_end = Boolean(event.ends_at);
      form.end_date = end.date;
      form.end_time = end.time;
      form.location = event.location || '';
      form.active = event.active;
      form.reminder_enabled = Boolean(event.reminder_enabled);
      // reminder_time comes back from Postgres as 'HH:MM:SS' (or null); the
      // <input type="time"> element wants 'HH:MM'.
      form.reminder_time = (event.reminder_time || '').slice(0, 5);
      showModal.value = true;

      // The list endpoint already embeds ticket_types; re-fetch so an edit
      // always works from current data rather than a stale list.
      let rows = event.ticket_types || [];
      try {
        const res = await axios.get(`/api/events/${event.id}/ticket-types`);
        rows = res.data;
      } catch (err) {
        /* fall back to the embedded copy */
      }
      types.value = (rows.length ? rows : [{ name: 'General Admission' }]).map((tt) => ({
        key: ++rowKey,
        id: tt.id || null,
        name: tt.name || '',
        shopify_variant_id: tt.shopify_variant_id || '',
        shopify_product_id: tt.shopify_product_id || '',
        shopify_sku: tt.shopify_sku || '',
        price: tt.price ?? '',
        capacity: tt.capacity ?? '',
        active: tt.active !== false,
        ticket_count: Number(tt.ticket_count || 0),
        picked_label: ''
      }));
      originalTypeIds.value = types.value.filter((t) => t.id).map((t) => t.id);
    };

    const addType = () => { types.value.push(blankType('')); };

    // Fill a row from Shopify's own catalogue. The SKU is stored too, as a
    // fallback for orders placed before the variant id was known - and because
    // it is what a human recognises in the unmatched list.
    const pickFor = async (t) => {
      picking.value = t.key;
      modalError.value = '';
      try {
        const picked = await pickVariant();
        if (!picked) return; // cancelled
        t.shopify_variant_id = picked.variantId || '';
        t.shopify_sku = picked.sku || '';
        t.shopify_product_id = picked.productId || '';
        t.picked_label = picked.title || picked.productTitle || `variant ${picked.variantId}`;
        if (!t.name) t.name = picked.title || picked.productTitle || '';
      } catch (err) {
        modalError.value = err.message
          || 'Could not open the Shopify picker. If this app was just granted the products permission, reinstall it from the Shopify admin.';
      } finally {
        picking.value = null;
      }
    };

    const removeType = (i) => {
      const t = types.value[i];
      if (types.value.length <= 1 || (t.ticket_count || 0) > 0) return;
      types.value.splice(i, 1);
    };

    const closeModal = () => {
      showModal.value = false;
      editingEvent.value = null;
    };

    // Shape a row for the API. Empty strings become null so the backend's
    // uniqueness rules and "is it mapped?" checks see NULL, not ''.
    const typePayload = (t, i) => ({
      id: t.id || undefined,
      name: (t.name || '').trim(),
      shopify_variant_id: (t.shopify_variant_id || '').trim() || null,
      shopify_product_id: (t.shopify_product_id || '').trim() || null,
      shopify_sku: (t.shopify_sku || '').trim() || null,
      capacity: t.capacity === '' || t.capacity === null ? null : Number(t.capacity),
      price: t.price === '' || t.price === null ? null : String(t.price),
      sort_order: i,
      active: t.active !== false
    });

    const saveEvent = async () => {
      saving.value = true;
      modalError.value = '';

      const rows = types.value.map(typePayload);
      if (rows.some((r) => !r.name)) {
        modalError.value = 'Every ticket type needs a name';
        saving.value = false;
        return;
      }
      const mapKeys = rows
        .flatMap((r) => [r.shopify_variant_id && `v:${r.shopify_variant_id}`, r.shopify_sku && `s:${r.shopify_sku.toLowerCase()}`])
        .filter(Boolean);
      if (new Set(mapKeys).size !== mapKeys.length) {
        modalError.value = 'Two ticket types share the same variant ID or SKU';
        saving.value = false;
        return;
      }

      try {
        // Compose the naive timestamps the API expects. A blank start time
        // means midnight, which is how "no time set" is stored - the API reads
        // it back as no time.
        if (form.reminder_enabled && !form.reminder_time) {
          modalError.value = 'Set a time for the day-of reminder, or turn it off';
          saving.value = false;
          return;
        }

        const payload = {
          name: form.name,
          description: form.description,
          location: form.location,
          active: form.active,
          starts_at: `${form.start_date} ${form.start_time || '00:00'}`,
          // A bare end date means the end of that day; the API applies that.
          ends_at: form.has_end && form.end_date
            ? (form.end_time ? `${form.end_date} ${form.end_time}` : form.end_date)
            : null,
          reminder_enabled: form.reminder_enabled,
          reminder_time: form.reminder_enabled ? form.reminder_time : null,
        };
        if (!form.start_date) {
          modalError.value = 'An event needs a start date';
          saving.value = false;
          return;
        }

        if (!editingEvent.value) {
          await axios.post('/api/events', { ...payload, ticket_types: rows });
        } else {
          const id = editingEvent.value.id;
          await axios.put(`/api/events/${id}`, payload);

          // Create, then update, then delete. Doing deletes last means
          // replacing an event's only ticket type never trips the
          // "must keep at least one" guard.
          for (const r of rows.filter((r) => !r.id)) {
            await axios.post(`/api/events/${id}/ticket-types`, r);
          }
          for (const r of rows.filter((r) => r.id)) {
            await axios.put(`/api/events/${id}/ticket-types/${r.id}`, r);
          }
          const keptIds = new Set(rows.filter((r) => r.id).map((r) => r.id));
          for (const goneId of originalTypeIds.value.filter((tid) => !keptIds.has(tid))) {
            await axios.delete(`/api/events/${id}/ticket-types/${goneId}`);
          }
        }
        closeModal();
        await loadEvents();
      } catch (err) {
        modalError.value = err.response?.data?.error
          || err.response?.data?.errors?.[0]?.msg
          || 'Failed to save event';
        // The event itself may already have saved; refresh so the list is honest.
        await loadEvents();
      } finally {
        saving.value = false;
      }
    };

    // Publishing creates or updates the event's Shopify product. It upserts on
    // the event id, so pressing it twice is safe - the guard is only to stop
    // the button being clicked while a request is in flight.
    const publishEvent = async (event) => {
      publishing.value = event.id;
      try {
        const { data } = await axios.post(`/api/events/${event.id}/publish`);
        await loadEvents();
        const url = data.product?.onlineStoreUrl;
        const warning = data.event?.publish_warning;
        alert(warning
          ? `"${event.name}" was published, but needs attention:\n\n${warning}`
          : `"${event.name}" is on the storefront${url ? `:\n${url}` : '.'}`);
      } catch (err) {
        alert(err.response?.data?.error || 'Could not publish this event');
        await loadEvents();
      } finally {
        publishing.value = null;
      }
    };

    const dismissPublishWarning = async (event) => {
      try {
        await axios.post(`/api/events/${event.id}/publish-warning/dismiss`);
        event.publish_warning = null;
      } catch (err) {
        alert(err.response?.data?.error || 'Could not dismiss the warning');
      }
    };

    const unpublishEvent = async (event) => {
      if (!confirm(`Take "${event.name}" off the storefront? The product is set back to draft - nothing is deleted, and tickets already sold are unaffected.`)) return;
      publishing.value = event.id;
      try {
        await axios.post(`/api/events/${event.id}/unpublish`);
        await loadEvents();
      } catch (err) {
        alert(err.response?.data?.error || 'Could not take this event down');
      } finally {
        publishing.value = null;
      }
    };

    const sendReminderNow = async (event) => {
      const already = Boolean(event.reminder_sent_at);
      if (already && !confirm(`A reminder for "${event.name}" was already sent. Send it again to everyone with a valid ticket?`)) return;
      sendingReminder.value = true;
      try {
        const { data } = await axios.post(`/api/events/${event.id}/reminder/send-now`, already ? { force: true } : {});
        alert(`Reminder sent for "${event.name}": ${data.sent} sent, ${data.failed} failed, ${data.total} recipient(s).`);
        await loadEvents();
        if (editingEvent.value && editingEvent.value.id === event.id) {
          editingEvent.value = { ...editingEvent.value, reminder_sent_at: data.event.reminder_sent_at };
        }
      } catch (err) {
        alert(err.response?.data?.error || 'Could not send the reminder');
      } finally {
        sendingReminder.value = false;
      }
    };

    const openGuestListModal = (event) => {
      guestListEvent.value = event;
      guestListRecipients.value = '';
      guestListError.value = '';
      showGuestListModal.value = true;
    };

    const closeGuestListModal = () => {
      showGuestListModal.value = false;
      guestListEvent.value = null;
    };

    // Comma, whitespace or newline - whatever someone naturally types when
    // pasting a couple of addresses in.
    const parseRecipients = (raw) => (raw || '')
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const sendGuestListEmail = async () => {
      const event = guestListEvent.value;
      if (!event) return;
      const recipients = parseRecipients(guestListRecipients.value);
      if (recipients.length === 0) {
        guestListError.value = 'Enter at least one email address';
        return;
      }
      guestListSending.value = true;
      guestListError.value = '';
      try {
        const { data } = await axios.post(`/api/events/${event.id}/guest-list/email`, { recipients });
        alert(`Guest list sent to ${recipients.join(', ')}: ${data.guestCount} guest(s), ${data.totalTickets} ticket(s).`);
        closeGuestListModal();
      } catch (err) {
        guestListError.value = err.response?.data?.error || 'Could not send the guest list';
      } finally {
        guestListSending.value = false;
      }
    };

    const deleteEvent = async (event) => {
      if (event.ticket_count > 0) return;
      if (!confirm(`Delete "${event.name}"? This cannot be undone.`)) return;
      try {
        await axios.delete(`/api/events/${event.id}`);
        await loadEvents();
      } catch (err) {
        alert(err.response?.data?.error || 'Failed to delete event');
      }
    };

    const archiveEvent = async (event) => {
      const msg = `Archive "${event.name}"? It will be hidden from the dashboard and stats, and its tickets will no longer be scannable. You can unarchive it later.`;
      if (!confirm(msg)) return;
      try {
        await axios.post(`/api/events/${event.id}/archive`);
        await loadEvents();
      } catch (err) {
        alert(err.response?.data?.error || 'Failed to archive event');
      }
    };

    const unarchiveEvent = async (event) => {
      try {
        await axios.post(`/api/events/${event.id}/unarchive`);
        await loadEvents();
      } catch (err) {
        alert(err.response?.data?.error || 'Failed to unarchive event');
      }
    };

    const formatDate = (dateStr) => {
      if (!dateStr) return '';
      return new Date(dateStr).toLocaleDateString();
    };

    const showChangePassword = () => { isChangePasswordOpen.value = true; };
    const handleLogout = () => { authStore.logout(); router.push('/login'); };

    onMounted(() => {
      authStore.initAuth();
      loadEvents();
    });

    return {
      authStore, events, loading, error, isChangePasswordOpen, showModal,
      editingEvent, saving, modalError, form, showArchived, showHelp, openHelpFromModal,
      types, addType, removeType, isMapped, mappingLabel, removeTitle, capacityState,
      embedded, picking, pickFor, adminProductUrl,
      openCreateModal, openEditModal, closeModal, saveEvent, deleteEvent,
      archiveEvent, unarchiveEvent, loadEvents,
      publishing, publishEvent, unpublishEvent, dismissPublishWarning,
      formatDate, formatWhen, onHasEndChanged, showChangePassword, handleLogout,
      reminderLabel, prettyTime, prettyDate, splitStamp,
      sendingReminder, sendReminderNow,
      showGuestListModal, guestListEvent, guestListRecipients, guestListSending, guestListError,
      openGuestListModal, closeGuestListModal, sendGuestListEmail
    };
  }
};
</script>

<style scoped>
.events { min-height: 100vh; background: #f5f5f5; }
.container { max-width: 1400px; margin: 0 auto; padding: 30px; }
.nav-tabs { display: flex; gap: 10px; margin-bottom: 30px; border-bottom: 2px solid #e0e0e0; }
.nav-tab { padding: 12px 24px; text-decoration: none; color: #666; border-bottom: 3px solid transparent; margin-bottom: -2px; transition: all 0.2s; font-weight: 500; }
.nav-tab:hover { color: #667eea; }
.nav-tab.active { color: #667eea; border-bottom-color: #667eea; }

.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; }
.page-header h2 { margin: 0; color: #333; font-size: 28px; }
.page-header-actions { display: flex; align-items: center; gap: 16px; }
.show-archived-toggle { display: flex; align-items: center; gap: 6px; font-size: 14px; color: #555; cursor: pointer; user-select: none; }
.show-archived-toggle input { width: auto; cursor: pointer; }

.events-list { display: flex; flex-direction: column; gap: 16px; }
.empty-state { text-align: center; padding: 60px 20px; color: #888; background: white; border-radius: 12px; }

.event-card {
  background: white; padding: 24px; border-radius: 12px;
  box-shadow: 0 2px 8px rgba(0,0,0,0.1); display: flex;
  justify-content: space-between; align-items: flex-start; gap: 20px;
  transition: transform 0.2s;
}
.event-card:hover { transform: translateY(-1px); }
.event-card.inactive { opacity: 0.7; }
.event-card.archived { opacity: 0.6; background: #fafafa; border-left: 4px solid #999; }

.event-header { display: flex; align-items: center; gap: 12px; margin-bottom: 8px; }
.event-header h3 { margin: 0; color: #333; }
.event-desc { color: #666; margin: 0 0 12px 0; font-size: 14px; }

.event-meta { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; color: #555; margin-bottom: 8px; }
.event-meta .reminder-sent { color: #2e7d32; }

.ticket-types { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; }
.type-chip {
  display: inline-flex; align-items: baseline; gap: 8px;
  background: #eef0fb; color: #3f4a8a; border: 1px solid #dfe3f7;
  padding: 4px 10px; border-radius: 12px; font-size: 12px;
}
.type-chip .type-name { font-weight: 600; }
.type-chip .type-count { color: #5c68a8; }
.type-chip.type-inactive { opacity: 0.55; }
.type-chip.unmapped { background: #fff6e5; border-color: #ffe0a3; color: #8a5a00; }
.type-chip.type-full { background: #eef7ee; border-color: #cfe6cf; color: #2e6b2e; }
.type-chip.type-over { background: #fdecec; border-color: #f6c5c5; color: #a32020; }
.type-warn { font-weight: 600; }
.type-link { color: #3f4a8a; text-decoration: underline; font-size: 11px; }
.type-link:hover { color: #202a5a; }

.event-stats { display: flex; gap: 16px; font-size: 13px; }
.event-stats .stat { background: #f0f0f0; padding: 4px 10px; border-radius: 12px; }

.badge { padding: 4px 10px; border-radius: 12px; font-size: 12px; font-weight: 600; }
.badge.active { background: #e8f5e9; color: #2e7d32; }
.badge.inactive { background: #fce4ec; color: #c62828; }
.badge.archived-badge { background: #eceff1; color: #546e7a; }
.badge.published { background: #e8f0fe; color: #1a4fa0; }
.badge.unpublished { background: #f3f3f3; color: #777; }
.publish-error { margin: 8px 0 0; font-size: 12px; color: #c33; }
.publish-warning { margin: 8px 0 0; padding: 6px 8px; font-size: 12px; color: #7a5200; background: #fff7e0; border: 1px solid #f3dfa6; border-radius: 4px; }
.publish-warning .link-button { margin-left: 6px; padding: 0; border: none; background: none; color: #7a5200; text-decoration: underline; cursor: pointer; font-size: 12px; }
.btn-publish { border-color: #c9d0f5; color: #3f4a8a; }
.btn-publish:hover { background: #f0f2ff; }

.event-actions { display: flex; gap: 8px; flex-shrink: 0; }
.btn-small { padding: 8px 16px; border: 1px solid #ddd; border-radius: 6px; background: white; cursor: pointer; font-size: 13px; transition: background 0.2s; }
.btn-small:hover { background: #f5f5f5; }
.btn-danger { color: #c33; border-color: #fcc; }
.btn-danger:hover { background: #fee; }
.btn-danger:disabled { opacity: 0.4; cursor: not-allowed; }

.btn-primary { padding: 10px 24px; background: #667eea; color: white; border: none; border-radius: 8px; cursor: pointer; font-size: 14px; transition: background 0.2s; }
.btn-primary:hover { background: #5568d3; }
.btn-primary:disabled { opacity: 0.6; cursor: not-allowed; }
.btn-secondary { padding: 10px 24px; background: white; color: #667eea; border: 1px solid #667eea; border-radius: 8px; cursor: pointer; font-size: 14px; }
.btn-help {
  padding: 10px 18px; background: white; color: #667eea; border: 1px solid #c9d0f5;
  border-radius: 8px; cursor: pointer; font-size: 14px;
}
.btn-help:hover { background: #f2f4ff; }
.empty-hint { max-width: 60ch; margin: 6px auto 18px; line-height: 1.6; }
.hint-link { color: #667eea; margin-left: 6px; }
.btn-link { background: none; border: none; color: #667eea; cursor: pointer; font-size: 13px; padding: 0; }
.btn-link:hover { text-decoration: underline; }

.modal-overlay { position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 1000; }
.modal { background: white; padding: 32px; border-radius: 12px; width: 100%; max-width: 620px; max-height: 90vh; overflow-y: auto; }
.modal.modal-narrow { max-width: 480px; }
.modal h3 { margin: 0 0 24px 0; font-size: 22px; color: #333; }

.form-group { margin-bottom: 18px; }
.form-group label { display: block; margin-bottom: 6px; font-weight: 500; color: #333; font-size: 14px; }
.form-group input[type="text"], .form-group input[type="date"], .form-group input[type="time"], .form-group input[type="number"], .form-group textarea {
  width: 100%; padding: 10px 12px; border: 1px solid #ddd; border-radius: 6px; font-size: 14px; box-sizing: border-box;
}
.form-group textarea { resize: vertical; }
.form-row { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
.hint { font-size: 12px; color: #888; margin-top: 4px; margin-bottom: 10px; }
.reminder-row { margin-top: 10px; margin-bottom: 0; }
.reminder-sent-hint { color: #2e7d32; margin-top: 8px; }
.checkbox-label { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.checkbox-label input { width: auto; }
.checkbox-label.small { font-size: 13px; font-weight: 400; margin: 0; }

.section-head { display: flex; justify-content: space-between; align-items: center; }
.section-head label { margin-bottom: 0; }

.type-row { border: 1px solid #e6e6e6; border-radius: 8px; padding: 12px; margin-bottom: 10px; background: #fbfbfd; }
.type-row-main { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
.type-row-main .name { flex: 1; font-weight: 600; }
.type-row-fields { display: grid; grid-template-columns: 1fr 1fr 90px 90px; gap: 8px; }
.type-row-fields .mini { font-size: 11px; color: #777; font-weight: 400; margin: 0; }
.type-row-fields .mini input { margin-top: 3px; }
.type-input { width: 100%; padding: 8px 10px; border: 1px solid #ddd; border-radius: 6px; font-size: 13px; box-sizing: border-box; }
.type-row-foot { display: flex; align-items: center; gap: 14px; margin-top: 8px; flex-wrap: wrap; }
.issued-note { font-size: 12px; color: #666; }
.unmapped-note { font-size: 12px; color: #8a5a00; }
.btn-pick { padding: 6px 12px; border: 1px solid #667eea; color: #667eea; background: white; border-radius: 6px; cursor: pointer; font-size: 12px; white-space: nowrap; }
.btn-pick:hover { background: #f0f2ff; }
.btn-pick:disabled { opacity: 0.5; cursor: not-allowed; }
.picked-label { margin: 0 0 8px; font-size: 12px; color: #3f4a8a; }
.btn-remove { padding: 6px 12px; border: 1px solid #fcc; color: #c33; background: white; border-radius: 6px; cursor: pointer; font-size: 12px; }
.btn-remove:disabled { opacity: 0.35; cursor: not-allowed; }

.modal-actions { display: flex; justify-content: flex-end; gap: 12px; margin-top: 24px; }

.loading { text-align: center; padding: 40px; color: #666; }
.error-message { background: #fee; color: #c33; padding: 12px; border-radius: 6px; margin-bottom: 12px; }
</style>
