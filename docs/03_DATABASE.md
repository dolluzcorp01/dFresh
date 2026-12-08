# 03 - Database (`dfresh`, MySQL 8)

Files: `database/01_schema.sql` (structure) and `database/02_seed.sql` (data).
Both were run and checked on a real MariaDB 10.11 before handover; they are MySQL 8 compatible.

## The translation model (why it scales to any number of languages)
Every customer-facing entity has a base table (lang-neutral data) and a `*_translations` table
with primary key `(entity_key, lang_code)`. Read with English fallback:

```sql
SELECT p.product_id,
       COALESCE(t.name, e.name) AS name
FROM products p
JOIN product_translations e ON e.product_id = p.product_id AND e.lang_code = 'en'      -- always exists
LEFT JOIN product_translations t ON t.product_id = p.product_id AND t.lang_code = ?    -- may be missing
WHERE p.is_active = 1 AND p.variant_of IS NULL
ORDER BY p.sort_order;
```
Put this pattern in ONE helper (`src/backend_routes/i18n-sql.js`) and reuse it. Never duplicate it per route.

## Tables
| Table | Purpose | Key facts |
|---|---|---|
| `languages` | Active languages | `lang_code` = URL prefix; `html_lang` for `<html lang>`/hreflang; `dir` (ltr/rtl); `font_family`; exactly one `is_default` |
| `ui_text_keys` | Registry of every page/UI text key | `group_name` for the admin grid; `allows_html` (0 = plain text); `max_chars` = length counter in Translations (group "Google and sharing": title 60, description 160). Group "Staff e-mails" (ma_*, mc_*) is read in the default language only and never sent to the site. Any text may hold {products} {categories} {towns} {languages} (+ `_word`, words from `num_words`), filled in by the server |
| `ui_text` | Value of each key per language | PK `(text_key, lang_code)`; 154 keys: EN 154, TA 152, HI 152 (the two legal bodies are English-only and fall back) |
| `categories` / `category_translations` | 6 categories | `rep_product_id` = photo on the range ring |
| `products` | 25 cards + 3 colour variants | `variant_of` NULL = card; set = colour of that card. `sort_order` INT position 1, 2, 3 ...: unique among the main products of a category, and among the colour versions of a main product (migration 20261014_positions.sql; `featured_order` unique among featured products, empty when not featured; categories / kits / banners `sort_order` unique in their list; rules in `positions.js`). `swatch_hex` on parent and variants. `show_for_home` drives the "For Home" chip. `spec_status` is INTERNAL |
| `product_translations` | Name, one-liner, keywords, description, best for, colour name, optional spec/pack override (other languages only: the default language's value is `products.specification` / `pack`; empty = the main value), alt text, WhatsApp message | alt + WhatsApp only in English today -> fallback |
| `product_images` | 3 photos per product incl. variants (84 rows) | `file_name` under `/media/products/` |
| `size_picker` | "Pick a size" napkin widget: `size_id` key, `sort_order` (dragged, 1..n), size label (not translated), drawing scale 0.1-1, `is_default` (one row at most; none = first active), `is_active` | 5 sizes, 30x30 is default |
| `banners` / `banner_translations` | 11 "dFresh moods" slides | text-free images; headline + CTA translated; `cta_action` + `cta_target`; funky/neon/rainbow seeded inactive, all 11 active since the Director approved them (13 Oct 2026, migration `20261013_all_banners_active.sql`) |
| `kits` / `kit_translations` / `kit_products` | 4 business kits | `business_type` prefills the quote form |
| `towns` / `town_translations` | (dropped in phase 24) | merged into `delivery_areas` (one town list, owner); see below |
| `delivery_areas` (map columns) / `delivery_area_translations` | Masters > Delivery areas, also the "Where we deliver" map (phase 24) | `show_on_map` = on the map; `map_key` (old town key, or `area-<id>`), `map_sort`, `is_base` (one at most), `map_x/map_y`, `label_dx/label_dy/label_anchor`, `lat/lng` (base only, Google); the map name per language in `delivery_area_translations` (empty = the area label). A town only on the old map became an inactive area (no delivery charge change) |
| `form_fields` | Form rules (phase 24): one row per form and field | `form_type` + `field_name`, `field_type`, `list_key`, `max_len` (the column's length, read only), `is_required` (Admin edits), `locked` = Phone (always required); the API and the React forms (bootstrap `formRules`) read it. Limits: `site_settings.lead_rate_max` (1 to 20 per 10 min, not public), `lead_max_products` (public) |
| `menu_links` | Header, phone menu and footer links (phase 24) | `link_key`, `text_key` (its name per language = a ui_text key; added links `nav_l<n>`), `target_kind` page / section + `target` (src/shared/siteTargets.js lists only), `sort_order`, `in_header/in_phone/in_footer`, `is_active` |
| `visit_cards` | The Contact band cards, footer visit line and Google address (phase 24) | `name_key`, `address_key`, `hours_key` (ui_text keys; added cards `vc_<id>_n/_a/_h`), `map_query` (map search text or a lat,lng pin), `phone`, `godown_id` (filled from, copy only), `sort_order`, `is_active` |
| `form_options` / `form_option_translations` | Drop-downs (business type, monthly sales, yes/no) | leads store the English `option_value` |
| `site_settings` | Phones, e-mails, company, CIN, GSTIN (footer company line), GA4 id, sheet id, About photo (`about_image`) and share picture (`share_image`, both uploaded in Settings), home door photos (`door_home_product` / `door_biz_product`). Addresses are NOT here: Translations `c_office_a` / `c_godown_a` are the only copy (13 Oct 2026) | `is_public = 1` rows only go to the browser |
| `brochures` | One PDF per language | file at `private/brochures/<lang_code>/<file_name>`; English fallback |
| `leads` + `lead_products` | Every form submission | one table, `form_type` enum; distributor extras in `details_json` (brochure: `{ brochure_lang }` = PDF language actually served, null when none); status workflow; `staff_notes`, `ip_hash` INTERNAL |
| `lead_counters` | Running lead number per year | one row per 2-digit year (IST); bumped inside the lead transaction (row lock = unique `lead_ref`, also serialises the rate-limit count) |
| `mail_outbox` | E-mails waiting to be sent (`purpose`: `lead_alert`, `brochure_copy`, `lead_ack`, `admin_otp`, `logo_test` = admin Settings "Send test mail", cancelled when it could not be sent at once) | worker retries with back-off; never lose a lead e-mail. Sender and header logo are read at send time from `site_settings.mail_from` / `mail_from_name` / `mail_logo_url` (not stored per row; `mail_logo_url` is used only while its last check passed - saved only after a check, re-checked at start-up and every 6 hours - otherwise the inline CID logo). `lead_id` -> `leads` ON DELETE CASCADE; status `cancelled` = its lead no longer exists (never sent). `admin_otp` rows (sign-in codes) are wiped once sent, or cancelled and wiped after 10 minutes. `provider_msg_id` = SendGrid x-message-id of a sent row |
| `sync_outbox` | Google Sheet rows waiting | same retry model, same cascade and `cancelled` rule |
| `admin_users` | Who may use the admin + role | `emp_id` VARCHAR(20); seeded DZIND002 + DZIND148 as admin |
| `audit_log` | Every admin change | before/after JSON |

## Lead reference
`lead_ref` = `DFL-` + 2-digit year + 4-digit running number per year, e.g. `DFL-260001`. Generated inside the
lead transaction: `INSERT INTO lead_counters ... ON DUPLICATE KEY UPDATE last_no = last_no + 1`, then read back
(the row stays locked until commit; a rollback, e.g. on 429, gives the number back). Proven with 20 parallel
submits in Phase 6: 20 unique, consecutive refs.

## Seed numbers (verified)
25 product cards + 3 variants, 84 translations rows, 84 images, 6 categories (7/6/2/5/4/1), 5 featured
(DF007, DF017, DF028, DF037, DF044), 10 "For Home" products, 11 banners (8 active in the seed; all 11 after the 13 Oct 2026 migration), 4 kits, 6 towns,
13 form options, 154 UI keys (EN 154 rows, TA 152, HI 152 - only `legal_privacy_body` and `legal_terms_body` fall back to English; `lg_en` is intentionally empty in English), 2 admin users.

## Rules
- Never edit `02_seed.sql` by hand after Phase 0. Content changes go through the admin or the Excel import.
- Every schema change = `database/migrations/YYYYMMDD_short_name.sql` + update this file. Data added outside the
  admin (e.g. new UI keys a phase needs) also goes in a migration, with `INSERT IGNORE` so admin edits survive.
- Migrations so far: `20261009_shell_ui_text.sql` (Phase 2: 9 UI keys `wa_float`, `lang_label`, `home_link`,
  `lbl_whatsapp`, `legal1_gst`, `copyright`, `load_err_h`, `load_err_p`, `retry`; EN + TA/HI drafts).
  After it: 163 UI keys (EN 163 rows, TA 161, HI 161).
  `20261009_short_ta_nav.sql` (shorter Tamil nav labels, data only).
  `20261009_phase3_home_ui_text.sql` (8 keys: `bn_k`, `bn_label`, `bn_prev`, `bn_next`, `bn_goto`, `ring_prev`,
  `ring_next`, `sheet_label`). `20261009_phase4_products_ui_text.sql` (4 keys: `feat_prev`, `feat_next`,
  `card_photo`, `search_label`).
  `20261010_phase5_home_rest.sql` (**schema**: `towns.label_dx`, `label_dy` SMALLINT and `label_anchor`
  ENUM('start','middle','end'), default 0 / -20 / middle = name centred above the pin, the preview's placements
  set for Kanchipuram, Chennai, Wallajabad, Ambur; 6 keys: `roll_aria`, `size_aria`, `unit_cm`, `map_aria`,
  `map_frame`, `ab_alt`). After it: 181 UI keys (EN 181 rows, TA 179, HI 179).
  `20261010_about_image.sql` (data: public site setting `about_image` = path under /media of the About photo,
  default the about banner's desktop file; the About section no longer depends on that banner being active).
  `20261010_phase6_forms_leads.sql` (**schema**: table `lead_counters`, index `leads.idx_leads_ip (ip_hash, created_at)`;
  data: `mail_from` = `connect@dolluzcorp.com` (plain address, the verified SendGrid sender), new `mail_from_name` =
  `dFresh`; 5 keys `sending`, `thanks_name`, `e_net`, `e_rate`, `bro_expired`; `ok_bro` reworded without the preview's
  "On the live site" (EN/TA/HI, only where the seeded text was unchanged)). After it: 186 UI keys (EN 186 rows, TA 184, HI 184).
  `20261012_mail_logo_url.sql` (data: non-public setting `mail_logo_url`, empty = inline CID logo; set it to the https URL
  of the hosted transparent PNG 124x68 from `node scripts/mail-logo.js`).
  `20261012_form_close_confirm.sql` (2 keys `close_confirm`, `keep_editing`, EN/TA/HI; TA/HI drafts for native review,
  open item 9). After it (local DB, counted 2026-10-12): 193 UI keys (EN 193 rows, TA 191, HI 191).
  `20261012_card_photo_of.sql` (1 key `card_photo_of` "Photo {n} of {total}", EN/TA/HI; TA/HI drafts for native
  review, open item 9). After it (local DB, counted 2026-10-12): 194 UI keys (EN 194 rows, TA 192, HI 192).
  `20261012_tissue_pickup_text.sql` (data: new texts for `touch` and `sheet_label` in EN/TA/HI, only where the seeded
  text was unchanged; TA/HI drafts for native review, open item 9). UI key count unchanged.
  `20261114_stage2_24_01_website_pages.sql` (phase 24, **schema + data**: banners `show_from` / `show_until` DATE and
  `banner_translations.alt_text`; home door targets `door_home_action/_target`, `door_biz_action/_target`; `form_fields`
  seeded from the old rules.json (26 rows, Phone locked) + `lead_rate_max` 5, `lead_max_products` 40; delivery areas get the
  map columns and `delivery_area_translations`, the towns are merged into them (a town on both lists becomes one; a town
  only on the map becomes an inactive area) and `towns` / `town_translations` are dropped; `menu_links` (the 5 links of the
  old navLinks.js + `range` in the footer) and `visit_cards` (Office and Godown, from `c_office`/`c_godown` texts); 1 key `c_phone_l`).
- `01_schema.sql` is for a fresh database only (it adds one FK with ALTER at the end).
- dFresh reads no other database (phase 25). `staff` holds the people who sign in (emp_id, names, work e-mail, mobile,
  photo, bcrypt `account_pass`, job title and department as text, active / `deleted_time`); `login_otp` the hashed
  sign-in codes; `login_session_revoke` "sign out everywhere" (UTC). Today's people were copied once from dAdmin with
  `npm run staff:import` (read only there); new people are added on Admin > Users and security > Staff.
