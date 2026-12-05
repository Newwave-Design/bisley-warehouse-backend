/**
 * Warehouse Database Schema
 * PostgreSQL migration for warehouse management system
 */

export const WAREHOUSE_SCHEMA = `
-- ================================================================================
-- WAREHOUSE LOCATIONS (rows and pallets, plus the holding row)
-- ================================================================================
CREATE TABLE IF NOT EXISTS warehouse_locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  aisle_code VARCHAR(10),
  bay_code VARCHAR(10) NOT NULL,
  bin_code VARCHAR(10) NOT NULL,
  location_code VARCHAR(30) NOT NULL UNIQUE,
  description TEXT,
  max_weight_kg DECIMAL(8,2),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_bay_bin UNIQUE(bay_code, bin_code)
);
-- Add aisle_code to existing deployments
ALTER TABLE warehouse_locations ADD COLUMN IF NOT EXISTS aisle_code VARCHAR(10);
-- Widen location_code to fit three-level codes (e.g. A-10-20)
ALTER TABLE warehouse_locations ALTER COLUMN location_code TYPE VARCHAR(30);

-- ================================================================================
-- BARCODE MAPPINGS (Supercode / SKU+Colour lookups)
-- ================================================================================
CREATE TABLE IF NOT EXISTS barcode_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  barcode VARCHAR(100) NOT NULL UNIQUE,
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  colour_name VARCHAR(100),
  product_name VARCHAR(255),
  thumbnail_url VARCHAR(500),
  medusa_product_id VARCHAR(100),
  medusa_variant_id VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Add thumbnail_url to existing installations that predate this column
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS thumbnail_url VARCHAR(500);
-- Who assigned a barcode by hand from the handheld (null for codes that came from the Medusa sync)
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS assigned_by VARCHAR;
-- Where a mapping came from: null = Medusa sync / handheld, 'bisley_export' = Bisley's full barcode list
-- (large; kept out of the handheld download), 'manual_sku' = SKU typed on the scanner for an unrecognised code.
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS source VARCHAR(30);
-- A mapping usable straight away that the desk still has to check against the catalogue
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS reviewed_by VARCHAR;
ALTER TABLE barcode_mappings ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_barcode_needs_review ON barcode_mappings(needs_review) WHERE needs_review = true;

-- ================================================================================
-- WMS PRODUCTS (Local Medusa cache — synced via POST /api/products/sync)
-- ================================================================================
CREATE TABLE IF NOT EXISTS wms_products (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  medusa_product_id VARCHAR(100) NOT NULL,
  medusa_variant_id VARCHAR(100) NOT NULL,
  product_title VARCHAR(255) NOT NULL,
  product_subtitle VARCHAR(500),
  product_handle VARCHAR(255),
  product_status VARCHAR(50) DEFAULT 'draft',
  product_thumbnail VARCHAR(500),
  product_description TEXT,
  product_material VARCHAR(255),
  gallery_images JSONB DEFAULT '[]'::jsonb,
  metadata JSONB DEFAULT '{}'::jsonb,
  weight_grams INTEGER,
  height_mm INTEGER,
  width_mm INTEGER,
  depth_mm INTEGER,
  variant_sku VARCHAR(100) NOT NULL,
  variant_title VARCHAR(255),
  colour_code VARCHAR(30),
  colour_name VARCHAR(100),
  variant_thumbnail VARCHAR(500),
  manage_inventory BOOLEAN DEFAULT false,
  allow_backorder BOOLEAN DEFAULT false,
  price_gbp DECIMAL(10,2),
  variant_barcode VARCHAR(100),
  variant_weight_grams INTEGER,
  variant_height_mm INTEGER,
  variant_width_mm INTEGER,
  variant_depth_mm INTEGER,
  is_kit BOOLEAN DEFAULT false,
  kit_components JSONB DEFAULT '[]'::jsonb,
  inventory_qty INTEGER DEFAULT 0,
  last_synced_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_medusa_variant_id UNIQUE(medusa_variant_id)
);
-- Extend existing installations with new columns (safe to re-run)
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS product_subtitle VARCHAR(500);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS product_description TEXT;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS product_material VARCHAR(255);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS gallery_images JSONB DEFAULT '[]'::jsonb;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS weight_grams INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS height_mm INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS width_mm INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS depth_mm INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS allow_backorder BOOLEAN DEFAULT false;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS price_gbp DECIMAL(10,2);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS variant_barcode VARCHAR(100);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS variant_weight_grams INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS variant_height_mm INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS variant_width_mm INTEGER;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS variant_depth_mm INTEGER;
-- Per-SKU cost (Phase 6: Financials) — wms_products is the live 1:1 Medusa product cache,
-- so this is the correct place for cost (sku_mappings is paused/only for external supplier codes).
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS unit_cost_gbp DECIMAL(10,2);

-- Archive (soft-delete) support: a full re-sync marks any row NOT seen in the current Medusa
-- pull as archived rather than deleting it — preserves SKU-keyed side data (barcode_mappings,
-- reorder_rules, product_fulfillment_profiles, historic pick_list_items) that references the
-- SKU string directly with no FK to wms_products.id.
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_wms_products_archived ON wms_products(is_archived);
-- Marks which sync run last touched a row — a plain string comparison, not a timestamp
-- comparison, so it can never be corrupted by client/DB clock or timezone differences
-- (last_synced_at is a "timestamp without time zone" column; comparing it against a JS Date
-- parameter sent from a non-UTC machine silently shifted by the local UTC offset and archived
-- almost the entire table on 2026-09-24 — never repeat that comparison).
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS last_sync_run_id VARCHAR(40);
CREATE INDEX IF NOT EXISTS idx_wms_products_sync_run ON wms_products(last_sync_run_id);

-- Supplier (New Wave) part-number + colour code, e.g. "162-bx6" — lets a supplier order line or
-- a physical box label be matched directly to a wms_products row without a sku_mappings join.
-- Kept in sync with sku_mappings.nw_code (the canonical source) whenever an order PDF is parsed.
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS nw_code VARCHAR(50);
-- Supplier's own part number + colour code (from the barcode spreadsheet); not touched by the Medusa sync — see data-ops/populate-supplier-codes.mjs
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS supplier_part_code VARCHAR(100);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS supplier_colour_code VARCHAR(30);
-- 'barcode_sheet' = read from the supplier barcode list; 'inferred' = code taken from sibling colours, colour from our SKU
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS supplier_code_source VARCHAR(20);
CREATE INDEX IF NOT EXISTS idx_wms_products_nw_code ON wms_products(nw_code);

-- ================================================================================
-- WAREHOUSE INVENTORY (Current stock levels by location)
-- ================================================================================
CREATE TABLE IF NOT EXISTS warehouse_inventory (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  location_id UUID NOT NULL REFERENCES warehouse_locations(id),
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  quantity INT NOT NULL DEFAULT 0,
  quantity_reserved INT NOT NULL DEFAULT 0,
  quantity_available INT GENERATED ALWAYS AS (quantity - quantity_reserved) STORED,
  last_counted_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  -- Functional unique index handles NULL colour_code (PostgreSQL NULLs are not equal in plain UNIQUE)
  CONSTRAINT unique_location_sku_colour UNIQUE(location_id, product_sku, colour_code)
);
-- Fix NULL colour_code uniqueness: replace plain UNIQUE with functional COALESCE index
-- Note: runs as separate ALTER + CREATE to avoid a DO block, since the migration runner splits on the semicolon character
ALTER TABLE warehouse_inventory DROP CONSTRAINT IF EXISTS unique_location_sku_colour;
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_sku_loc_coalesce
  ON warehouse_inventory(location_id, product_sku, COALESCE(colour_code, ''));

-- Bisley/Ovara stock liability tracking (Phase 6: Financials)
ALTER TABLE warehouse_inventory ADD COLUMN IF NOT EXISTS liability_status VARCHAR(20) NOT NULL DEFAULT 'Bisley';
CREATE INDEX IF NOT EXISTS idx_inventory_liability ON warehouse_inventory(liability_status);

-- ================================================================================
-- INVENTORY SYNC LOG (Phase 3: Audit trail for Medusa inventory sync)
-- ================================================================================
CREATE TABLE IF NOT EXISTS inventory_sync_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_sku VARCHAR(100) NOT NULL,
  medusa_variant_id VARCHAR(100),
  medusa_product_id VARCHAR(100),
  product_name VARCHAR(255),                    -- Human-readable product name for audit trail
  product_dimensions VARCHAR(100),              -- Format: WxDxH in mm (e.g., '1050x600x25')
  available_qty INTEGER NOT NULL DEFAULT 0,
  stocked_qty_before INTEGER,
  stocked_qty_after INTEGER,
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SYNCED', 'FAILED', 'SKIPPED')),
  error_message TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_retry_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
-- Add product_name and product_dimensions columns to existing installations (safe to re-run)
ALTER TABLE inventory_sync_log ADD COLUMN IF NOT EXISTS product_name VARCHAR(255);
ALTER TABLE inventory_sync_log ADD COLUMN IF NOT EXISTS product_dimensions VARCHAR(100);

CREATE INDEX IF NOT EXISTS idx_inventory_sync_log_status ON inventory_sync_log(status);
CREATE INDEX IF NOT EXISTS idx_inventory_sync_log_created ON inventory_sync_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_sync_log_sku ON inventory_sync_log(product_sku);

-- Add Medusa variant tracking to wms_products
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS medusa_product_id VARCHAR(100);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS medusa_variant_id VARCHAR(100);
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMP;
ALTER TABLE wms_products ADD COLUMN IF NOT EXISTS last_sync_status VARCHAR(20);

-- ================================================================================
-- WMS SETTINGS (Phase 6: single key/value store for global toggles)
-- ================================================================================
CREATE TABLE IF NOT EXISTS wms_settings (
  key VARCHAR(100) PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMP DEFAULT NOW()
);
INSERT INTO wms_settings (key, value) VALUES ('default_liability_status', 'Bisley') ON CONFLICT (key) DO NOTHING;
-- One-time reminder date, set 3 months from first go-live, to review switching the default
-- from Bisley to Ovara. Seeded once; not re-seeded on every deploy (ON CONFLICT DO NOTHING).
INSERT INTO wms_settings (key, value) VALUES ('liability_review_date', (CURRENT_DATE + INTERVAL '3 months')::date::text) ON CONFLICT (key) DO NOTHING;

-- ================================================================================
-- GENERATED REPORTS (Phase 6: archive of auto-generated weekly SKU summary CSVs)
-- ================================================================================
CREATE TABLE IF NOT EXISTS generated_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_type VARCHAR(50) NOT NULL DEFAULT 'weekly_sku_summary',
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  csv_content TEXT NOT NULL,
  row_count INT NOT NULL DEFAULT 0,
  generated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_generated_reports_period ON generated_reports(report_type, period_end DESC);

-- ================================================================================
-- WAREHOUSE MOVEMENTS (Audit trail: receives, picks, adjustments)
-- ================================================================================
CREATE TABLE IF NOT EXISTS warehouse_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  movement_type VARCHAR(50) NOT NULL,
  -- Types: RECEIVE, PICK, RETURN, ADJUST, RECOUNT
  location_id UUID REFERENCES warehouse_locations(id),
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  quantity INT NOT NULL,
  notes TEXT,
  performed_by UUID NOT NULL,
  -- References warehouse_users.id
  order_id VARCHAR(100),
  -- Optional: ties to Medusa order or Genero replenishment request
  movement_date TIMESTAMP DEFAULT NOW(),
  created_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- PICK LISTS (Orders to be picked from warehouse)
-- ================================================================================
CREATE TABLE IF NOT EXISTS packaging_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  package_type VARCHAR(50) NOT NULL DEFAULT 'parcel',
  inner_length_mm INTEGER,
  inner_width_mm INTEGER,
  inner_height_mm INTEGER,
  max_weight_grams INTEGER,
  tare_weight_grams INTEGER,
  default_cost_gbp DECIMAL(10,2) DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS packaging_checklist_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(50) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  checklist_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS shipping_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  courier_code VARCHAR(50) NOT NULL,
  courier_name VARCHAR(255) NOT NULL,
  service_code VARCHAR(80) NOT NULL UNIQUE,
  service_name VARCHAR(255) NOT NULL,
  service_level VARCHAR(50) DEFAULT 'standard',
  shipment_mode VARCHAR(50) NOT NULL DEFAULT 'parcel',
  integration_type VARCHAR(50) NOT NULL DEFAULT 'manual',
  constraints JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN DEFAULT true,
  sort_order INTEGER DEFAULT 100,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS product_fulfillment_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_sku VARCHAR(100) NOT NULL UNIQUE,
  packaging_profile_code VARCHAR(50) REFERENCES packaging_profiles(code),
  checklist_template_code VARCHAR(50) REFERENCES packaging_checklist_templates(code),
  shipping_group VARCHAR(50),
  fulfilment_tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  preferred_service_code VARCHAR(80) REFERENCES shipping_services(service_code),
  requires_manual_review BOOLEAN DEFAULT false,
  is_fragile BOOLEAN DEFAULT false,
  is_multi_box BOOLEAN DEFAULT false,
  pack_instructions TEXT,
  estimated_shipping_cost_gbp DECIMAL(10,2),
  estimated_shipping_currency VARCHAR(10),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pick_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  medusa_order_id VARCHAR(100) NOT NULL UNIQUE,
  medusa_fulfillment_id VARCHAR(100),
  pick_list_number VARCHAR(50) NOT NULL UNIQUE,
  status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
  -- Statuses: PENDING, IN_PROGRESS, PICKED, PACKING, PACKED, LABEL_PRINTED, DISPATCHED, CANCELLED,
  -- AWAITING_STOCK (split off / blocked on a supplier reorder — excluded from picking queues)
  customer_name VARCHAR(255),
  customer_email VARCHAR(255),
  shipping_method_name VARCHAR(255),
  shipping_method_code VARCHAR(100),
  shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb,
  selected_courier_code VARCHAR(50),
  selected_service_code VARCHAR(80) REFERENCES shipping_services(service_code),
  shipping_requirements JSONB NOT NULL DEFAULT '{}'::jsonb,
  parcel_count INTEGER NOT NULL DEFAULT 0,
  packaging_cost_gbp DECIMAL(10,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT NOW(),
  started_at TIMESTAMP,
  completed_at TIMESTAMP,
  packing_started_at TIMESTAMP,
  packed_at TIMESTAMP,
  label_printed_at TIMESTAMP,
  dispatched_at TIMESTAMP,
  picked_by UUID REFERENCES warehouse_locations(id),
  packing_notes TEXT,
  notes TEXT,
  is_sandbox BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMP DEFAULT NOW()
  -- parent_pick_list_id: set when this list was split off another (backordered items)
);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS customer_name VARCHAR(255);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS customer_email VARCHAR(255);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shipping_method_name VARCHAR(255);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shipping_method_code VARCHAR(100);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shipping_address JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS selected_courier_code VARCHAR(50);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS selected_service_code VARCHAR(80);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shipping_requirements JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS parcel_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS packaging_cost_gbp DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS packing_started_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS packed_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS label_printed_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS packing_notes TEXT;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS is_sandbox BOOLEAN NOT NULL DEFAULT false;
-- Medusa's payment_status for the order (captured = paid); lists only reach the pick queue once paid
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS payment_status VARCHAR(40);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS payment_checked_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS purchase_order_number VARCHAR(80);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS parent_pick_list_id UUID REFERENCES pick_lists(id) ON DELETE SET NULL;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS medusa_fulfillment_id VARCHAR(100);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS deferred_at TIMESTAMP;
-- A delivery day chosen for this order. Collection is the day before. Shared by every desk and the scanner.
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS named_delivery_on DATE;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS tracking_number VARCHAR(100);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS tracking_url VARCHAR(500);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS carrier VARCHAR(50);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS synced_to_medusa_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shop_shipped_at TIMESTAMP;
-- Cached Medusa order value (net = gross less VAT) for sales reporting
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_gross_gbp DECIMAL(10,2);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_net_gbp DECIMAL(10,2);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_vat_gbp DECIMAL(10,2);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_refunded_gbp DECIMAL(10,2);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_currency VARCHAR(10);
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS order_value_checked_at TIMESTAMP;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS is_return BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS planned_at TIMESTAMP;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS desk_status VARCHAR(40);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS how_back VARCHAR(40);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS hold_refund BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS courier_problem VARCHAR(40);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS tracking_number VARCHAR(120);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS pick_list_id UUID;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS decision VARCHAR(40);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS refund_shipping BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS report_sent BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS sold_stock_hold BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS legacy_key VARCHAR(160);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS outcome VARCHAR(20);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS desk_ref VARCHAR(60);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS desk_requested_by VARCHAR(160);
CREATE UNIQUE INDEX IF NOT EXISTS idx_return_authorizations_legacy_key ON return_authorizations (legacy_key);
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS item_scanned BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS bay_scanned VARCHAR(40);
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS unopened_confirmed BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS stock_scanned_at TIMESTAMP;
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS decision VARCHAR(40);
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS decided_at TIMESTAMP;
ALTER TABLE return_items ADD COLUMN IF NOT EXISTS decided_by VARCHAR(255);
-- Spares and seconds from returns are held apart from the pick bays, so a damaged unit can never be picked as new.
CREATE TABLE IF NOT EXISTS return_held_stock (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_authorization_id UUID NOT NULL REFERENCES return_authorizations(id) ON DELETE CASCADE,
  return_item_id UUID REFERENCES return_items(id) ON DELETE SET NULL,
  product_sku VARCHAR(50) NOT NULL,
  units INT NOT NULL CHECK (units > 0),
  kind VARCHAR(20) NOT NULL,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  released_at TIMESTAMP
);
ALTER TABLE return_held_stock ADD COLUMN IF NOT EXISTS released_by VARCHAR(255);
ALTER TABLE return_held_stock ADD COLUMN IF NOT EXISTS release_reason VARCHAR(40);
CREATE INDEX IF NOT EXISTS idx_return_held_stock_open ON return_held_stock (product_sku) WHERE released_at IS NULL;
CREATE TABLE IF NOT EXISTS return_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_authorization_id UUID NOT NULL REFERENCES return_authorizations(id) ON DELETE CASCADE,
  kind VARCHAR(20) NOT NULL,
  note TEXT,
  report_name VARCHAR(160),
  created_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pick_lists_parent ON pick_lists(parent_pick_list_id);
CREATE INDEX IF NOT EXISTS idx_pick_lists_archived ON pick_lists(is_archived);

-- ================================================================================
-- PICK LIST NOTES (staff notes on a customer order; an unresolved flag shows as an alert)
-- ================================================================================
CREATE TABLE IF NOT EXISTS pick_list_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID NOT NULL REFERENCES pick_lists(id) ON DELETE CASCADE,
  note_text TEXT NOT NULL,
  is_flagged BOOLEAN NOT NULL DEFAULT false,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  resolved_at TIMESTAMP,
  resolved_by VARCHAR(255)
);
ALTER TABLE pick_list_notes ADD COLUMN IF NOT EXISTS dispatch_acknowledged_at TIMESTAMP;
ALTER TABLE pick_list_notes ADD COLUMN IF NOT EXISTS dispatch_acknowledged_by VARCHAR(255);
CREATE INDEX IF NOT EXISTS idx_pick_list_notes_list ON pick_list_notes(pick_list_id);
CREATE INDEX IF NOT EXISTS idx_pick_list_notes_active_flag ON pick_list_notes(pick_list_id) WHERE is_flagged AND resolved_at IS NULL;

-- ================================================================================
-- PICK LIST ITEMS (Individual line items in a pick list)
-- ================================================================================
CREATE TABLE IF NOT EXISTS pick_list_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID NOT NULL REFERENCES pick_lists(id) ON DELETE CASCADE,
  line_number INT NOT NULL,
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  quantity_required INT NOT NULL,
  quantity_picked INT DEFAULT 0,
  picked_from_location_id UUID REFERENCES warehouse_locations(id),
  status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
  -- Statuses: PENDING, PICKING, PICKED, SHORT
  notes TEXT,
  is_sandbox BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_line_per_picklist UNIQUE(pick_list_id, line_number)
);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS is_sandbox BOOLEAN NOT NULL DEFAULT false;
-- Stamped at dispatch time so sales history stays fixed even if the liability default later flips
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS liability_status VARCHAR(20);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS unit_price_gbp DECIMAL(10,2);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS unit_cost_gbp DECIMAL(10,2);
-- A line someone force-added: it is served stock and boxes before every other order.
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS forced_at TIMESTAMP;
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS forced_by VARCHAR(255);
-- Medusa order line item IDs — required for fulfillment sync to Medusa Admin API
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS medusa_order_line_item_id VARCHAR(100);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS medusa_variant_id VARCHAR(100);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS medusa_product_id VARCHAR(100);
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
-- Order lines with no SKU (custom items): picked and reported as sold. Re-ordered from the part code in the title.
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS is_custom BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pick_list_items ADD COLUMN IF NOT EXISTS item_title TEXT;
CREATE INDEX IF NOT EXISTS idx_pick_list_items_archived ON pick_list_items(is_archived);
-- Parts that have arrived for a custom line: which line they are set aside for, from the part code in its title.
-- Separate from order_stock_holds, which is rebuilt from catalogue lines only. consumed_at is set when the order ships.
CREATE TABLE IF NOT EXISTS custom_line_arrivals (
  pick_list_item_id UUID PRIMARY KEY REFERENCES pick_list_items(id) ON DELETE CASCADE,
  sku VARCHAR(50) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  matched_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  consumed_at TIMESTAMP,
  -- true when a person linked this part on the desk (a near-miss SKU); the match keeps it
  manual BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE custom_line_arrivals ADD COLUMN IF NOT EXISTS manual BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_custom_line_arrivals_sku ON custom_line_arrivals(sku);
-- Desk stock reconciliation: stock put under a different SKU, one row per move so it can be explained and undone.
CREATE TABLE IF NOT EXISTS stock_reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  from_sku VARCHAR(50) NOT NULL,
  to_sku VARCHAR(50) NOT NULL,
  location_id UUID NOT NULL REFERENCES warehouse_locations(id),
  quantity INT NOT NULL CHECK (quantity > 0),
  reason TEXT,
  performed_by UUID,
  performed_by_email VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  reverses_id UUID,
  undone_at TIMESTAMP,
  undone_by VARCHAR(255)
);
CREATE INDEX IF NOT EXISTS idx_stock_reconciliations_created ON stock_reconciliations(created_at DESC);

-- ================================================================================
-- PICK SCANS (Individual scan history — supports partial-quantity picking,
-- editing/deleting a scan, and resetting a pick list back to a clean state)
-- ================================================================================
CREATE TABLE IF NOT EXISTS pick_scans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID NOT NULL REFERENCES pick_lists(id) ON DELETE CASCADE,
  pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  quantity INT NOT NULL,
  location_id UUID REFERENCES warehouse_locations(id),
  scanned_barcode VARCHAR(100),
  performed_by UUID,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pick_scans_item ON pick_scans(pick_list_item_id);
CREATE INDEX IF NOT EXISTS idx_pick_scans_list ON pick_scans(pick_list_id);
ALTER TABLE pick_scans ADD COLUMN IF NOT EXISTS component_sku VARCHAR(100);

CREATE TABLE IF NOT EXISTS pick_list_packages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID NOT NULL REFERENCES pick_lists(id) ON DELETE CASCADE,
  package_number INTEGER NOT NULL,
  packaging_profile_code VARCHAR(50) REFERENCES packaging_profiles(code),
  courier_service_code VARCHAR(80) REFERENCES shipping_services(service_code),
  label_status VARCHAR(50) NOT NULL DEFAULT 'NOT_PRINTED',
  tracking_number VARCHAR(255),
  package_weight_grams INTEGER,
  package_length_mm INTEGER,
  package_width_mm INTEGER,
  package_height_mm INTEGER,
  package_cost_gbp DECIMAL(10,2) NOT NULL DEFAULT 0,
  contents_summary TEXT,
  checklist_state JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_package_per_picklist UNIQUE(pick_list_id, package_number)
);

CREATE TABLE IF NOT EXISTS pick_list_package_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  package_id UUID NOT NULL REFERENCES pick_list_packages(id) ON DELETE CASCADE,
  pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  quantity INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_package_item_assignment UNIQUE(package_id, pick_list_item_id)
);

-- ================================================================================
-- USER GROUPS & PERMISSIONS (tick-box access control, per-user overrides)
-- ================================================================================
CREATE TABLE IF NOT EXISTS user_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL UNIQUE,
  description TEXT,
  is_system BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS group_permissions (
  group_id UUID NOT NULL REFERENCES user_groups(id) ON DELETE CASCADE,
  permission_key VARCHAR(50) NOT NULL,
  allowed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (group_id, permission_key)
);

CREATE TABLE IF NOT EXISTS user_permission_overrides (
  user_id UUID NOT NULL REFERENCES warehouse_users(id) ON DELETE CASCADE,
  permission_key VARCHAR(50) NOT NULL,
  allowed BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, permission_key)
);

-- ================================================================================
-- WAREHOUSE USERS (Staff with warehouse access)
-- ================================================================================
CREATE TABLE IF NOT EXISTS warehouse_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  medusa_user_id VARCHAR(100) UNIQUE,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL UNIQUE,
  role VARCHAR(50) NOT NULL DEFAULT 'PICKER',
  -- Legacy display field, kept in sync with the user's group name — access control
  -- itself now runs on group_id + group_permissions + user_permission_overrides.
  group_id UUID REFERENCES user_groups(id),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  -- Statuses: INVITED (no password yet), ACTIVE, DISABLED
  invite_token VARCHAR(100),
  invite_token_expires_at TIMESTAMP,
  invited_by UUID REFERENCES warehouse_users(id),
  password_hash VARCHAR(255),
  is_active BOOLEAN DEFAULT true,
  last_login_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS password_hash VARCHAR(255);
ALTER TABLE warehouse_users ALTER COLUMN medusa_user_id DROP NOT NULL;
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES user_groups(id);
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS invite_token VARCHAR(100);
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS invite_token_expires_at TIMESTAMP;
ALTER TABLE warehouse_users ADD COLUMN IF NOT EXISTS invited_by UUID REFERENCES warehouse_users(id);

-- Seed the two system groups (idempotent) and migrate any existing users onto them.
INSERT INTO user_groups (name, description, is_system)
VALUES
  ('Admin', 'Full access, including Medusa/UPS sync and system maintenance.', true),
  ('WMS', 'Full warehouse operations access, excluding Medusa/UPS sync and system maintenance.', true)
ON CONFLICT (name) DO NOTHING;

INSERT INTO group_permissions (group_id, permission_key, allowed)
SELECT g.id, p.key, true
FROM user_groups g
CROSS JOIN (VALUES
  ('system_admin'), ('manage_orders'), ('manage_reorder_rules'), ('manage_settings'),
  ('manage_sku_mappings'), ('manage_financials'), ('manage_error_log'), ('manage_operations'), ('manage_users'), ('manage_crm')
) AS p(key)
WHERE g.name = 'Admin'
ON CONFLICT (group_id, permission_key) DO NOTHING;

INSERT INTO group_permissions (group_id, permission_key, allowed)
SELECT g.id, p.key, true
FROM user_groups g
CROSS JOIN (VALUES
  ('manage_orders'), ('manage_reorder_rules'), ('manage_settings'),
  ('manage_sku_mappings'), ('manage_financials'), ('manage_error_log'), ('manage_operations'), ('manage_crm')
) AS p(key)
WHERE g.name = 'WMS'
ON CONFLICT (group_id, permission_key) DO NOTHING;
INSERT INTO group_permissions (group_id, permission_key, allowed)
SELECT g.id, 'system_admin', false FROM user_groups g WHERE g.name = 'WMS'
ON CONFLICT (group_id, permission_key) DO NOTHING;
INSERT INTO group_permissions (group_id, permission_key, allowed)
SELECT g.id, 'manage_users', false FROM user_groups g WHERE g.name = 'WMS'
ON CONFLICT (group_id, permission_key) DO NOTHING;

-- Existing accounts: ADMIN role -> Admin group, everyone else -> WMS group.
UPDATE warehouse_users SET group_id = (SELECT id FROM user_groups WHERE name = 'Admin')
WHERE group_id IS NULL AND role = 'ADMIN';
UPDATE warehouse_users SET group_id = (SELECT id FROM user_groups WHERE name = 'WMS')
WHERE group_id IS NULL;

-- ================================================================================
-- SUPPLIER ORDERS / REPLENISHMENT REQUESTS (Integration with Genero)
-- ================================================================================
CREATE TABLE IF NOT EXISTS supplier_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number VARCHAR(100) NOT NULL UNIQUE,
  status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
  colour_palette VARCHAR(20),
  triggered_by UUID,
  created_at TIMESTAMP DEFAULT NOW(),
  submitted_at TIMESTAMP,
  expected_delivery_date DATE,
  received_date DATE,
  notes TEXT,
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Add Phase 2 columns to existing installations
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS expected_delivery DATE;
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS genero_dispatch_ref VARCHAR(100);
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS created_by VARCHAR(100);
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS supplier VARCHAR(100) DEFAULT 'New Wave';
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS dispatched_at TIMESTAMP;
ALTER TABLE supplier_orders ADD COLUMN IF NOT EXISTS received_at TIMESTAMP;
UPDATE supplier_orders SET expected_delivery = expected_delivery_date WHERE expected_delivery IS NULL AND expected_delivery_date IS NOT NULL;

-- ================================================================================
-- SUPPLIER ORDER ITEMS (SKU quantities in a replenishment request)
-- ================================================================================
CREATE TABLE IF NOT EXISTS supplier_order_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_order_id UUID NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  quantity_ordered INT NOT NULL,
  quantity_received INT DEFAULT 0,
  status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
  -- Statuses: PENDING, PARTIAL, COMPLETE
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- AUDIT LOG (Security/compliance: who did what when)
-- ================================================================================
CREATE TABLE IF NOT EXISTS audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action VARCHAR(255) NOT NULL,
  entity_type VARCHAR(50),
  entity_id VARCHAR(100),
  user_id UUID REFERENCES warehouse_users(id),
  old_values JSONB,
  new_values JSONB,
  ip_address VARCHAR(45),
  user_agent TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

INSERT INTO shipping_services (courier_code, courier_name, service_code, service_name, service_level, shipment_mode, integration_type, constraints, metadata, sort_order)
VALUES
  ('ups', 'UPS', 'ups_standard', 'UPS Standard', 'standard', 'parcel', 'manual', '{"max_weight_kg": 70}'::jsonb, '{"ready_for_api": true, "category": "parcel"}'::jsonb, 5),
  ('ups', 'UPS', 'ups_express', 'UPS Express Saver', 'express', 'parcel', 'manual', '{"max_weight_kg": 70}'::jsonb, '{"ready_for_api": true, "category": "parcel"}'::jsonb, 6),
  ('manual', 'Manual Selection', 'manual_standard', 'Manual Standard', 'standard', 'parcel', 'manual', '{}'::jsonb, '{"ready_for_api": false}'::jsonb, 10),
  ('manual', 'Manual Selection', 'manual_express', 'Manual Express', 'express', 'parcel', 'manual', '{}'::jsonb, '{"ready_for_api": false}'::jsonb, 20),
  ('dpd', 'DPD', 'dpd_next_day', 'DPD Next Day', 'standard', 'parcel', 'manual', '{"max_weight_kg": 30}'::jsonb, '{"ready_for_api": false, "category": "parcel"}'::jsonb, 30),
  ('dhl', 'DHL', 'dhl_parcel_uk', 'DHL Parcel UK', 'standard', 'parcel', 'weight_size_tiers', '{"required_packaging_type": "parcel", "max_weight_kg": 25}'::jsonb, '{"ready_for_api": false, "category": "parcel", "integration_type": "weight_size_tiers", "tiers": [{"name": "Small", "max_weight_kg": 5, "max_length_mm": 350, "max_width_mm": 350, "max_height_mm": 350, "cost_gbp": 3.78}, {"name": "Medium", "max_weight_kg": 10, "max_length_mm": 600, "max_width_mm": 600, "max_height_mm": 600, "cost_gbp": 3.84}, {"name": "Large", "max_weight_kg": 20, "max_length_mm": 600, "max_width_mm": 600, "max_height_mm": 600, "cost_gbp": 5.10}, {"name": "Extra-Large", "max_weight_kg": 25, "max_length_mm": 1200, "max_width_mm": 700, "max_height_mm": 700, "cost_gbp": 5.10}]}'::jsonb, 40),
  ('dx', 'DX Freight', 'dx_freight_two_man', 'DX Freight Two-Man', 'standard', 'freight', 'manual', '{"oversized": true}'::jsonb, '{"ready_for_api": false, "category": "freight"}'::jsonb, 50),
  ('palletways', 'Palletways', 'palletways_economy', 'Palletways Economy', 'economy', 'pallet', 'manual', '{"pallet_required": true}'::jsonb, '{"ready_for_api": false, "category": "pallet"}'::jsonb, 60),
  ('palletforce', 'Palletforce', 'palletforce_premium', 'Palletforce Premium', 'express', 'pallet', 'manual', '{"pallet_required": true}'::jsonb, '{"ready_for_api": false, "category": "pallet"}'::jsonb, 70),
  ('manual', 'Manual Selection', 'manual_pallet', 'Manual Pallet', 'economy', 'pallet', 'manual', '{}'::jsonb, '{"ready_for_api": false}'::jsonb, 80),
  ('ait', 'AIT', 'ait_freight', 'AIT Freight (Oversized / Non-Parcel)', 'standard', 'freight', 'weight_tiers', '{"required_packaging_type": "freight"}'::jsonb, '{"ready_for_api": false, "category": "freight", "integration_type": "weight_tiers", "weight_tiers": [{"max_weight_kg": 29, "cost_gbp": 40}, {"max_weight_kg": 68, "cost_gbp": 52.5}], "percentage_of_price": 10}'::jsonb, 45)
ON CONFLICT (service_code) DO NOTHING;

-- Default size/weight/volume rules used by the shipping estimator.
UPDATE shipping_services
SET constraints = constraints || '{"max_weight_kg":70,"max_length_mm":2740,"max_girth_plus_length_mm":4000,"max_volume_litres":1200}'::jsonb
WHERE service_code IN ('ups_standard', 'ups_express');

UPDATE shipping_services
SET constraints = constraints || '{"max_weight_kg":30,"max_length_mm":1750,"max_girth_plus_length_mm":3000,"max_volume_litres":500}'::jsonb
WHERE service_code = 'dpd_next_day';

UPDATE shipping_services
SET constraints = constraints || '{"max_weight_kg":25,"max_length_mm":1200,"max_girth_plus_length_mm":3000,"max_volume_litres":350}'::jsonb
WHERE service_code = 'dhl_parcel_uk';

UPDATE shipping_services
SET constraints = constraints || '{"required_packaging_type":"pallet","max_weight_kg":700,"max_length_mm":1200,"max_width_mm":1000,"max_height_mm":2200,"max_volume_litres":2640}'::jsonb
WHERE service_code = 'palletforce_premium';

UPDATE shipping_services
SET constraints = constraints || '{"required_packaging_type":"pallet","max_weight_kg":700,"max_length_mm":1200,"max_width_mm":1000,"max_height_mm":2200,"max_volume_litres":2640}'::jsonb
WHERE service_code = 'palletways_economy';

INSERT INTO packaging_profiles (code, name, package_type, inner_length_mm, inner_width_mm, inner_height_mm, max_weight_grams, tare_weight_grams, default_cost_gbp, notes)
VALUES
  ('BOX-SMALL', 'Small Carton', 'parcel', 350, 250, 180, 10000, 250, 1.25, 'Generic small parcel carton'),
  ('BOX-MEDIUM', 'Medium Carton', 'parcel', 500, 350, 250, 18000, 450, 2.10, 'Generic medium parcel carton'),
  ('PALLET-HALF', 'Half Pallet', 'pallet', 1200, 800, 1200, 350000, 12000, 18.00, 'For bulky mixed furniture orders'),
  ('PALLET-FULL', 'Full Pallet', 'pallet', 1200, 1000, 1800, 700000, 18000, 24.00, 'For larger consolidated dispatches')
ON CONFLICT (code) DO NOTHING;

INSERT INTO packaging_checklist_templates (code, name, checklist_items)
VALUES
  ('STD-PARCEL', 'Standard Parcel', '["Check finish and colour","Add protection wrap","Add packing slip","Seal carton","Apply shipping label"]'::jsonb),
  ('FRAGILE-PARCEL', 'Fragile Parcel', '["Check finish and colour","Add corner protection","Add fragile wrap","Add packing slip","Seal carton","Apply fragile sticker","Apply shipping label"]'::jsonb),
  ('PALLET-FREIGHT', 'Pallet Freight', '["Check all picked items","Strap to pallet","Apply corner boards","Shrink wrap pallet","Attach dispatch paperwork","Apply pallet label"]'::jsonb)
ON CONFLICT (code) DO NOTHING;

-- ================================================================================
-- RECEIVING PALLETS (Phase 5.5: Grouping multiple items into a pallet)
-- ================================================================================
CREATE TABLE IF NOT EXISTS receiving_pallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pallet_number SERIAL UNIQUE,
  pallet_code VARCHAR(50) NOT NULL UNIQUE,
  session_id UUID REFERENCES checkin_sessions(id) ON DELETE SET NULL,
  order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  status TEXT CHECK (status IN ('OPEN', 'COMPLETED', 'ASSIGNED', 'STOCKED')) DEFAULT 'OPEN',
  location_id UUID REFERENCES warehouse_locations(id) ON DELETE SET NULL,
  total_items INT NOT NULL DEFAULT 0,
  total_qty INT NOT NULL DEFAULT 0,
  assigned_by VARCHAR,
  assigned_at TIMESTAMP,
  stocked_at TIMESTAMP,
  completed_at TIMESTAMP,
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Add pallet_number to existing installations (sequences will auto-continue)
ALTER TABLE receiving_pallets ADD COLUMN IF NOT EXISTS pallet_number SERIAL UNIQUE;

-- ================================================================================
-- REQUIRES LOCATION QUEUE (Phase 5: Items checked in, awaiting bay assignment)
-- ================================================================================
CREATE TABLE IF NOT EXISTS requires_location_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID REFERENCES checkin_sessions(id) ON DELETE SET NULL,
  order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  pallet_id UUID REFERENCES receiving_pallets(id) ON DELETE CASCADE,
  nw_code VARCHAR NOT NULL,
  colour VARCHAR,
  medusa_sku VARCHAR,
  quantity INT NOT NULL DEFAULT 0,
  location_id UUID REFERENCES warehouse_locations(id) ON DELETE SET NULL,
  status TEXT CHECK (status IN ('PENDING', 'ASSIGNED', 'STOCKED')) DEFAULT 'PENDING',
  assigned_by VARCHAR,
  assigned_at TIMESTAMP,
  stocked_at TIMESTAMP,
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Add pallet_id to existing requires_location_queue (safe for existing installations)
ALTER TABLE requires_location_queue ADD COLUMN IF NOT EXISTS pallet_id UUID REFERENCES receiving_pallets(id) ON DELETE CASCADE;

-- ================================================================================
-- CHECKIN SESSIONS (Phase 3: Receiving sessions when stock arrives)
-- ================================================================================
CREATE TABLE IF NOT EXISTS checkin_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  status TEXT CHECK (status IN ('OPEN', 'COMPARING', 'COMPLETE', 'CANCELLED')) DEFAULT 'OPEN',
  started_by VARCHAR,
  notes TEXT,
  completed_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Abandoned sessions are stored as CANCELLED; widen the constraint on existing databases
ALTER TABLE checkin_sessions DROP CONSTRAINT IF EXISTS checkin_sessions_status_check;
ALTER TABLE checkin_sessions ADD CONSTRAINT checkin_sessions_status_check CHECK (status IN ('OPEN', 'COMPARING', 'COMPLETE', 'CANCELLED'));

-- ================================================================================
-- CHECKIN ITEMS (Phase 3: Items scanned during a check-in session)
-- ================================================================================
CREATE TABLE IF NOT EXISTS checkin_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES checkin_sessions(id) ON DELETE CASCADE,
  nw_code VARCHAR NOT NULL,
  colour VARCHAR,
  medusa_sku VARCHAR,
  quantity_scanned INT NOT NULL DEFAULT 1,
  notes TEXT,
  scanned_at TIMESTAMP DEFAULT NOW(),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Add updated_at to existing installations
ALTER TABLE checkin_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();
-- Soft delete: stock-in 'remove' keeps the row (struck through in scan history) so it can be restored
ALTER TABLE checkin_items ADD COLUMN IF NOT EXISTS removed_at TIMESTAMP;

-- One row per individual stock-in scan (checkin_items stays one cumulative row per SKU+colour)
CREATE TABLE IF NOT EXISTS checkin_scans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES checkin_sessions(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES checkin_items(id) ON DELETE CASCADE,
  quantity INT NOT NULL DEFAULT 1,
  scanned_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_checkin_scans_session ON checkin_scans(session_id, scanned_at DESC);
-- Soft delete of a single scan: its units come off the item's count and it shows struck through until restored
ALTER TABLE checkin_scans ADD COLUMN IF NOT EXISTS removed_at TIMESTAMP;
ALTER TABLE checkin_scans ADD COLUMN IF NOT EXISTS scanned_input VARCHAR(255);
-- Seed one history row for items in still-open sessions that pre-date scan logging
INSERT INTO checkin_scans (session_id, item_id, quantity, scanned_at)
SELECT ci.session_id, ci.id, ci.quantity_scanned, COALESCE(ci.updated_at, ci.scanned_at, NOW())
FROM checkin_items ci JOIN checkin_sessions s ON s.id = ci.session_id
WHERE s.status = 'OPEN' AND NOT EXISTS (SELECT 1 FROM checkin_scans cs WHERE cs.item_id = ci.id);

-- ================================================================================
-- MOVE SESSIONS (handheld bay-to-bay moves: scan items, review, pick destination bay, tick to move)
-- ================================================================================
CREATE TABLE IF NOT EXISTS move_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status TEXT CHECK (status IN ('OPEN', 'COMPLETE', 'CANCELLED')) DEFAULT 'OPEN',
  started_by VARCHAR,
  completed_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS move_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES move_sessions(id) ON DELETE CASCADE,
  product_sku VARCHAR NOT NULL,
  colour_code VARCHAR,
  colour_name VARCHAR,
  product_name VARCHAR,
  quantity INT NOT NULL DEFAULT 1,
  from_location VARCHAR,
  to_location VARCHAR,
  moved_at TIMESTAMP,
  move_log JSONB,
  removed_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS move_scans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES move_sessions(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES move_items(id) ON DELETE CASCADE,
  quantity INT NOT NULL DEFAULT 1,
  scanned_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_move_sessions_status ON move_sessions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_move_items_session ON move_items(session_id);
CREATE INDEX IF NOT EXISTS idx_move_scans_session ON move_scans(session_id, scanned_at DESC);

-- Orders whose pick list was deliberately deleted, so the Medusa order catch-up never recreates them
CREATE TABLE IF NOT EXISTS suppressed_orders (
  medusa_order_id VARCHAR(100) PRIMARY KEY,
  pick_list_number VARCHAR(50),
  deleted_by VARCHAR,
  deleted_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- CHECKIN DISCREPANCIES (Phase 3: Auto-flagged mismatches vs order)
-- ================================================================================
CREATE TABLE IF NOT EXISTS checkin_discrepancies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES checkin_sessions(id) ON DELETE CASCADE,
  order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  nw_code VARCHAR NOT NULL,
  colour VARCHAR,
  medusa_sku VARCHAR,
  quantity_ordered INT NOT NULL DEFAULT 0,
  quantity_received INT NOT NULL DEFAULT 0,
  discrepancy_type TEXT CHECK (discrepancy_type IN ('SHORT', 'OVERAGE', 'MISSING', 'UNEXPECTED')) NOT NULL,
  status TEXT CHECK (status IN ('FLAGGED', 'ACCEPTED', 'RESOLVED')) DEFAULT 'FLAGGED',
  resolution_notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- ORDER LINE ITEMS (Phase 2: Individual products within a supplier order)
-- (supplier_orders is defined earlier — see SUPPLIER ORDERS section above.
--  A duplicate CREATE TABLE for supplier_orders used to live here; removed —
--  its extra columns are now ALTERed onto the original definition instead.)
-- ================================================================================
CREATE TABLE IF NOT EXISTS order_line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES supplier_orders(id) ON DELETE CASCADE,
  nw_code VARCHAR NOT NULL,
  medusa_sku VARCHAR,
  product_name VARCHAR,
  family VARCHAR,
  colour VARCHAR,
  quantity_ordered INT NOT NULL DEFAULT 0,
  quantity_received INT NOT NULL DEFAULT 0,
  unit_cost DECIMAL(10,2),
  notes TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- INVENTORY THRESHOLDS (Phase 2: Reorder trigger levels per NW code + colour)
-- ================================================================================
CREATE TABLE IF NOT EXISTS inventory_thresholds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nw_code VARCHAR NOT NULL,
  colour VARCHAR,
  min_quantity INT NOT NULL DEFAULT 0,
  reorder_quantity INT NOT NULL DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(nw_code, colour)
);

-- ================================================================================
-- GENERO DISPATCH NOTES (Phase 2: Incoming dispatch notifications from Genero)
-- ================================================================================
CREATE TABLE IF NOT EXISTS genero_dispatch_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dispatch_ref VARCHAR(100) NOT NULL UNIQUE,
  order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  dispatch_date DATE,
  expected_delivery DATE,
  carrier VARCHAR(100),
  tracking_number VARCHAR(100),
  raw_payload JSONB,
  processed BOOLEAN DEFAULT false,
  created_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- SKU MAPPINGS (Phase 1: NW codes to Medusa SKUs and Genero codes)
-- ================================================================================
CREATE TABLE IF NOT EXISTS sku_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nw_code VARCHAR UNIQUE NOT NULL,
  medusa_sku VARCHAR,
  genero_code VARCHAR,
  product_name VARCHAR,
  family VARCHAR,
  colour VARCHAR,
  status TEXT CHECK (status IN ('UNMAPPED', 'ASSUMED', 'VALIDATED', 'REJECTED')) DEFAULT 'UNMAPPED',
  notes TEXT,
  mapped_by VARCHAR,
  mapped_at TIMESTAMP,
  confidence FLOAT DEFAULT 0,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- NW STOCKING ITEMS (Phase 1: Inventory items from NW stocking programme)
-- ================================================================================
CREATE TABLE IF NOT EXISTS nw_stocking_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nw_code VARCHAR NOT NULL,
  description VARCHAR,
  family VARCHAR,
  colour VARCHAR,
  quantity_ordered INT,
  unit_cost DECIMAL(10,2),
  mapping_id UUID REFERENCES sku_mappings(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- INDEXES (Performance optimization)
-- ================================================================================
CREATE INDEX IF NOT EXISTS idx_barcode_sku ON barcode_mappings(product_sku);
CREATE INDEX IF NOT EXISTS idx_barcode_active ON barcode_mappings(is_active);
CREATE INDEX IF NOT EXISTS idx_wms_products_variant_id ON wms_products(medusa_variant_id);
CREATE INDEX IF NOT EXISTS idx_wms_products_sku ON wms_products(variant_sku);
CREATE INDEX IF NOT EXISTS idx_wms_products_product_id ON wms_products(medusa_product_id);
CREATE INDEX IF NOT EXISTS idx_wms_products_status ON wms_products(product_status);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_nw_code ON sku_mappings(nw_code);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_status ON sku_mappings(status);
CREATE INDEX IF NOT EXISTS idx_sku_mappings_family ON sku_mappings(family);
CREATE INDEX IF NOT EXISTS idx_nw_stocking_nw_code ON nw_stocking_items(nw_code);
CREATE INDEX IF NOT EXISTS idx_nw_stocking_mapping_id ON nw_stocking_items(mapping_id);
CREATE INDEX IF NOT EXISTS idx_nw_stocking_family ON nw_stocking_items(family);
CREATE INDEX IF NOT EXISTS idx_inventory_location ON warehouse_inventory(location_id);
CREATE INDEX IF NOT EXISTS idx_inventory_sku ON warehouse_inventory(product_sku);
CREATE INDEX IF NOT EXISTS idx_movements_location ON warehouse_movements(location_id);
CREATE INDEX IF NOT EXISTS idx_movements_sku ON warehouse_movements(product_sku);
CREATE INDEX IF NOT EXISTS idx_movements_date ON warehouse_movements(movement_date);
ALTER TABLE warehouse_movements ADD COLUMN IF NOT EXISTS pick_list_item_id UUID;
ALTER TABLE warehouse_movements ADD COLUMN IF NOT EXISTS checkin_session_id UUID;
CREATE INDEX IF NOT EXISTS idx_movements_pick_item ON warehouse_movements(pick_list_item_id) WHERE pick_list_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_pick_lists_status ON pick_lists(status);
CREATE INDEX IF NOT EXISTS idx_pick_lists_medusa_id ON pick_lists(medusa_order_id);
CREATE INDEX IF NOT EXISTS idx_pick_lists_dispatched_at ON pick_lists(dispatched_at);
CREATE INDEX IF NOT EXISTS idx_pick_items_status ON pick_list_items(status);
CREATE INDEX IF NOT EXISTS idx_pick_items_sku ON pick_list_items(product_sku);
CREATE INDEX IF NOT EXISTS idx_pick_items_liability ON pick_list_items(liability_status);
CREATE INDEX IF NOT EXISTS idx_supplier_orders_status ON supplier_orders(status);
CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_line_items(order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_nw_code ON order_line_items(nw_code);
CREATE INDEX IF NOT EXISTS idx_thresholds_nw_code ON inventory_thresholds(nw_code);
CREATE INDEX IF NOT EXISTS idx_dispatch_notes_order ON genero_dispatch_notes(order_id);
CREATE INDEX IF NOT EXISTS idx_checkin_sessions_order ON checkin_sessions(order_id);
CREATE INDEX IF NOT EXISTS idx_checkin_sessions_status ON checkin_sessions(status);
CREATE INDEX IF NOT EXISTS idx_checkin_items_session ON checkin_items(session_id);
CREATE INDEX IF NOT EXISTS idx_checkin_discrepancies_session ON checkin_discrepancies(session_id);
CREATE INDEX IF NOT EXISTS idx_receiving_pallets_session ON receiving_pallets(session_id);
CREATE INDEX IF NOT EXISTS idx_receiving_pallets_status ON receiving_pallets(status);
CREATE INDEX IF NOT EXISTS idx_receiving_pallets_order ON receiving_pallets(order_id);
CREATE INDEX IF NOT EXISTS idx_requires_location_session ON requires_location_queue(session_id);
CREATE INDEX IF NOT EXISTS idx_requires_location_status ON requires_location_queue(status);
CREATE INDEX IF NOT EXISTS idx_requires_location_pallet ON requires_location_queue(pallet_id);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

-- ================================================================================
-- FIELD MAPPINGS (Medusa → WMS and WMS → Genero field configuration)
-- ================================================================================
CREATE TABLE IF NOT EXISTS field_mappings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mapping_direction VARCHAR(20) NOT NULL CHECK (mapping_direction IN ('MEDUSA_TO_WMS', 'WMS_TO_GENERO')),
  source_field VARCHAR(100) NOT NULL,
  source_label VARCHAR(200) NOT NULL,
  target_field VARCHAR(100),
  target_label VARCHAR(200),
  transform VARCHAR(500),
  notes TEXT,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_direction_source UNIQUE(mapping_direction, source_field)
);

-- WMS_TO_SUPPLIER = columns of the re-order spreadsheet emailed to the supplier. WMS-only data: nothing here is written back to Medusa.
ALTER TABLE field_mappings DROP CONSTRAINT IF EXISTS field_mappings_mapping_direction_check;
ALTER TABLE field_mappings ADD CONSTRAINT field_mappings_mapping_direction_check
  CHECK (mapping_direction IN ('MEDUSA_TO_WMS', 'WMS_TO_GENERO', 'WMS_TO_SUPPLIER'));

-- Seed default Medusa → WMS field mappings (idempotent)
INSERT INTO field_mappings (mapping_direction, source_field, source_label, target_field, target_label, notes) VALUES
  ('MEDUSA_TO_WMS', 'variant.sku',                   'Variant SKU',            'sku_mappings.medusa_sku',            'Medusa SKU',          'Primary identifier for matching variants to WMS records'),
  ('MEDUSA_TO_WMS', 'product.title',                 'Product Title',          'sku_mappings.product_name',          'Product Name',        'Human-readable product name shown in WMS'),
  ('MEDUSA_TO_WMS', 'product.handle',                'URL Handle',             'sku_mappings.handle',                'Handle',              'Medusa URL slug — used for deep-linking to storefront'),
  ('MEDUSA_TO_WMS', 'variant.title',                 'Variant Title',          'sku_mappings.colour',                'Colour Label',        'Option label on the variant e.g. "Bisley Blue"'),
  ('MEDUSA_TO_WMS', 'variant.thumbnail',             'Thumbnail URL',          'barcode_mappings.image_url',         'Image URL',           'S3/CDN URL for variant swatch image'),
  ('MEDUSA_TO_WMS', 'variant.manage_inventory',      'Manage Inventory',       'warehouse_inventory.tracked',        'Track Stock',         'When true the WMS tracks physical stock for this variant'),
  ('MEDUSA_TO_WMS', 'inventory_item.sku',            'Inventory Item SKU',     'warehouse_inventory.product_sku',    'WMS Product SKU',     'SKU used as the primary key in WMS stock tables'),
  ('MEDUSA_TO_WMS', 'inventory_item.available_qty',  'Available Quantity',     'warehouse_inventory.quantity',       'WMS Stock Qty',       'Current available stock level pushed to/from Medusa'),
  ('MEDUSA_TO_WMS', 'inventory_item.required_qty',   'Kit Required Qty',       'kit_component_qty',                  'Kit Component Qty',   'Quantity of this component required per assembled kit unit'),
  ('MEDUSA_TO_WMS', 'product.status',                'Product Status',         'product_status',                     'Product Status',      'published / draft / proposed — display only, not synced'),
  ('WMS_TO_GENERO', 'sku_mappings.medusa_sku',          'Bisley SKU',           'sku',        'sku',          'Bisley product SKU in format PRODUCTCODE-colourcode e.g. AOC4-av4. Required by Genero.'),
  ('WMS_TO_GENERO', 'order_line_items.product_name',    'Product Name',         'name',       'name',         'Product description sent to Genero with the order line'),
  ('WMS_TO_GENERO', 'order_line_items.quantity_ordered','Quantity Ordered',     'quantity',   'quantity',     'Integer quantity to order. Required by Genero.'),
  ('WMS_TO_GENERO', 'supplier_orders.order_number',     'WMS Order Reference',  'order_ref',  'order_ref',    'Our WMS order reference, returned unchanged for correlation'),
  ('WMS_TO_GENERO', '(env) GENERO_ACCOUNT_NO',          'NW Account Number',    'account',    'account',      'Bisley New Wave account number — configured as GENERO_ACCOUNT_NO env var. Required.'),
  ('WMS_TO_GENERO', 'genero_order_lines.bisley_order',  'Bisley Order No',      'order_id',   'order_id',     'Genero returns bisley_order on first submit; pass as order_id on subsequent polls'),
  ('WMS_TO_GENERO', '(returned) status',                'Order Status',         null,         'status',       'Returned by Genero: Open / In Production / Dispatched etc. Update on each poll.'),
  ('WMS_TO_GENERO', '(returned) Est_delivery',          'Est. Delivery Date',   null,         'Est_delivery', 'Returned by Genero: estimated delivery date. Poll periodically as it updates.'),
  ('WMS_TO_SUPPLIER', 'wms_products.supplier_part_code',   'Supplier SKU',   'SKU',      'SKU',      'Supplier part number: "Product Code" in Bisley Product Barcodes.xlsx, matched via EAN (data-ops/populate-supplier-codes.mjs). Stored in the WMS only; never written to Medusa. Rows without one use the line title as the SKU.'),
  ('WMS_TO_SUPPLIER', 'wms_products.product_title',        'Product Title',  'Title',    'Title',    'Product name from the Medusa sync (read-only copy)'),
  ('WMS_TO_SUPPLIER', 'wms_products.supplier_colour_code', 'Supplier Colour', 'Colour',  'Colour',   'Supplier colour code: "Colour" in Bisley Product Barcodes.xlsx. Stored in the WMS only.'),
  ('WMS_TO_SUPPLIER', 'pick_list_items.quantity_required', 'Quantity',       'Quantity', 'Quantity', 'Customer-order quantity; kits expand to components (qty x kit required qty). Summed per supplier SKU + colour in the spreadsheet'),
  ('WMS_TO_SUPPLIER', 'wms_products.supplier_part_code + supplier_colour_code', 'Full SKU', 'Full SKU', 'Full SKU', 'Supplier part number and colour joined as PART-COLOUR, as on the supplier order PDFs')
ON CONFLICT (mapping_direction, source_field) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_field_mappings_direction ON field_mappings(mapping_direction);

-- ================================================================================
-- GENERO ORDER LINES (Bisley NW API line-item submissions and their poll status)
-- ================================================================================
CREATE TABLE IF NOT EXISTS genero_order_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_order_id UUID REFERENCES supplier_orders(id) ON DELETE CASCADE,
  order_line_item_id UUID REFERENCES order_line_items(id) ON DELETE SET NULL,
  -- Fields sent to Genero POST API
  account VARCHAR(50) NOT NULL,
  order_ref VARCHAR(100),
  name VARCHAR(255),
  sku VARCHAR(100) NOT NULL,
  quantity INTEGER NOT NULL,
  -- Fields returned by Genero
  bisley_order INTEGER,
  genero_status VARCHAR(50),
  est_delivery DATE,
  -- Polling metadata
  submitted_at TIMESTAMP,
  last_polled_at TIMESTAMP,
  poll_error TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  CONSTRAINT unique_genero_line_item UNIQUE(order_line_item_id)
);
CREATE INDEX IF NOT EXISTS idx_genero_lines_order ON genero_order_lines(supplier_order_id);
CREATE INDEX IF NOT EXISTS idx_genero_lines_bisley_order ON genero_order_lines(bisley_order);
CREATE INDEX IF NOT EXISTS idx_genero_lines_status ON genero_order_lines(genero_status);

-- ================================================================================
-- REORDER RULES (Automatic replenishment rules per SKU)
-- ================================================================================
CREATE TABLE IF NOT EXISTS reorder_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku VARCHAR(100) NOT NULL UNIQUE,
  product_name VARCHAR(255),
  family VARCHAR(100),
  -- Benchmark: 2-month stock quantity set on first initialization or manually edited
  benchmark_quantity INTEGER NOT NULL DEFAULT 0,
  -- Derived from benchmark: reorder when current_stock < (benchmark * 0.60)
  -- Kept for backwards compatibility / audit, not user-edited
  reorder_point INTEGER NOT NULL DEFAULT 1,
  -- Derived from benchmark: order quantity = benchmark
  reorder_qty INTEGER NOT NULL DEFAULT 2,
  -- Deprecated: kept for audit trail only
  monthly_demand DECIMAL(8,2),
  lead_time_weeks INTEGER NOT NULL DEFAULT 8,
  is_active BOOLEAN DEFAULT true,
  notes TEXT,
  last_triggered_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
-- Add benchmark_quantity to existing installations (idempotent)
ALTER TABLE reorder_rules ADD COLUMN IF NOT EXISTS benchmark_quantity INTEGER NOT NULL DEFAULT 0;

-- ================================================================================
-- PENDING REORDERS (Triggered suggestions awaiting approval)
-- ================================================================================
CREATE TABLE IF NOT EXISTS pending_reorders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reorder_rule_id UUID REFERENCES reorder_rules(id) ON DELETE SET NULL,
  sku VARCHAR(100) NOT NULL,
  product_name VARCHAR(255),
  qty_to_order INTEGER NOT NULL,
  current_stock INTEGER DEFAULT 0,
  reorder_point INTEGER NOT NULL,
  status TEXT CHECK (status IN ('PENDING','APPROVED','DELAYED','CANCELLED')) DEFAULT 'PENDING',
  triggered_at TIMESTAMP DEFAULT NOW(),
  delayed_until DATE,
  delay_reason TEXT,
  approved_at TIMESTAMP,
  approved_by VARCHAR(100),
  supplier_order_id UUID REFERENCES supplier_orders(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
  -- source: 'THRESHOLD' (reorder rule) or 'BACKORDER' (split from a short customer order)
);
ALTER TABLE pending_reorders ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'THRESHOLD';
ALTER TABLE pending_reorders ADD COLUMN IF NOT EXISTS origin_pick_list_id UUID REFERENCES pick_lists(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_pending_reorders_status ON pending_reorders(status);
CREATE INDEX IF NOT EXISTS idx_pending_reorders_sku ON pending_reorders(sku);
CREATE INDEX IF NOT EXISTS idx_reorder_rules_sku ON reorder_rules(sku);
CREATE INDEX IF NOT EXISTS idx_reorder_rules_active ON reorder_rules(is_active);

-- ================================================================================
-- WMS ERROR LOG (Centralised error tracking for all external integrations)
-- ================================================================================
CREATE TABLE IF NOT EXISTS wms_error_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source VARCHAR(50) NOT NULL,
  severity VARCHAR(10) NOT NULL DEFAULT 'ERROR',
  message TEXT NOT NULL,
  context JSONB,
  stack TEXT,
  resolved BOOLEAN DEFAULT false,
  resolved_at TIMESTAMP,
  resolved_by VARCHAR(100),
  created_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_error_log_source ON wms_error_log(source);
CREATE INDEX IF NOT EXISTS idx_error_log_severity ON wms_error_log(severity);
CREATE INDEX IF NOT EXISTS idx_error_log_resolved ON wms_error_log(resolved);
CREATE INDEX IF NOT EXISTS idx_error_log_created ON wms_error_log(created_at DESC);

-- ================================================================================
-- WMS NOTIFICATIONS (Site-wide alerts and operational events)
-- ================================================================================
CREATE TABLE IF NOT EXISTS wms_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type VARCHAR(50) NOT NULL,
  -- DELIVERY_TODAY, DELIVERY_UPCOMING, DELIVERY_DATE_CHANGE, DELIVERY_DISPATCHED,
  -- INVENTORY_UNASSIGNED, API_ERROR, SYNC_ERROR, ORDER, SYSTEM
  title VARCHAR(200) NOT NULL,
  body TEXT,
  link VARCHAR(300),
  severity VARCHAR(20) NOT NULL DEFAULT 'info',
  -- info, warning, error
  is_read BOOLEAN NOT NULL DEFAULT false,
  is_dismissed BOOLEAN NOT NULL DEFAULT false,
  metadata JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notif_read ON wms_notifications(is_read, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notif_type ON wms_notifications(type);

-- ================================================================================
-- GENERO DELIVERIES (Incoming dispatch batches detected from Genero poll)
-- ================================================================================
CREATE TABLE IF NOT EXISTS genero_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bisley_order_ref VARCHAR(50) NOT NULL,
  est_delivery DATE,
  status VARCHAR(30) NOT NULL DEFAULT 'UPCOMING',
  -- UPCOMING, TODAY, IN_TRANSIT, ARRIVED, CHECKED_IN, CANCELLED
  total_lines INT NOT NULL DEFAULT 0,
  total_units INT NOT NULL DEFAULT 0,
  skus JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- [{sku, quantity, name, genero_status}]
  prev_est_delivery DATE,
  -- tracks last known date for change detection
  notification_created_at TIMESTAMP,
  checkin_session_id UUID,
  last_updated TIMESTAMP DEFAULT NOW(),
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(bisley_order_ref)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_est ON genero_deliveries(est_delivery);
CREATE INDEX IF NOT EXISTS idx_deliveries_status ON genero_deliveries(status);

-- ================================================================================
-- CUSTOMER QUERIES (Phase 7: CRM module for customer inquiries)
-- ================================================================================
CREATE TABLE IF NOT EXISTS customer_queries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  query_number VARCHAR(50) NOT NULL UNIQUE,
  customer_name VARCHAR(255) NOT NULL,
  customer_email VARCHAR(255),
  customer_phone TEXT,
  subject VARCHAR(500) NOT NULL,
  description TEXT,
  status VARCHAR(50) NOT NULL DEFAULT 'open',
  -- Statuses: open, in_progress, resolved, closed
  priority VARCHAR(20) NOT NULL DEFAULT 'normal',
  -- Priorities: low, normal, high, urgent
  assigned_to UUID REFERENCES warehouse_users(id) ON DELETE SET NULL,
  created_by UUID NOT NULL REFERENCES warehouse_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_customer_queries_status ON customer_queries(status);
CREATE INDEX IF NOT EXISTS idx_customer_queries_assigned_to ON customer_queries(assigned_to);
CREATE INDEX IF NOT EXISTS idx_customer_queries_created_at ON customer_queries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_customer_queries_customer_email ON customer_queries(customer_email);
-- Existing databases were created with VARCHAR(20), which rejects two phone numbers.
ALTER TABLE customer_queries ALTER COLUMN customer_phone TYPE TEXT;

-- ================================================================================
-- QUERY RECORDS (Communication history for a customer query)
-- ================================================================================
CREATE TABLE IF NOT EXISTS query_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  query_id UUID NOT NULL REFERENCES customer_queries(id) ON DELETE CASCADE,
  record_type VARCHAR(50) NOT NULL,
  -- Types: note, action, status_change, system_event
  record_title VARCHAR(255),
  -- e.g. "Part refund (£25)", "Return initiated", "Order cancelled"
  record_value DECIMAL(10,2),
  -- For financial actions: refund amount, etc.
  content TEXT,
  -- The full note or description
  created_by UUID NOT NULL REFERENCES warehouse_users(id),
  created_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_query_records_query_id ON query_records(query_id);
CREATE INDEX IF NOT EXISTS idx_query_records_type ON query_records(record_type);
CREATE INDEX IF NOT EXISTS idx_query_records_created_at ON query_records(created_at DESC);

-- ================================================================================
-- QUERY LINKED ORDERS (Join table: customer queries to pick lists/Medusa orders)
-- ================================================================================
CREATE TABLE IF NOT EXISTS query_linked_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  query_id UUID NOT NULL REFERENCES customer_queries(id) ON DELETE CASCADE,
  pick_list_id UUID REFERENCES pick_lists(id) ON DELETE SET NULL,
  medusa_order_id VARCHAR(100),
  -- Optional: reference to Medusa order if not yet in WMS
  customer_name_on_order VARCHAR(255),
  order_value_gbp DECIMAL(10,2),
  order_status VARCHAR(100),
  tagged_at TIMESTAMP DEFAULT NOW(),
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(query_id, pick_list_id, medusa_order_id)
);
CREATE INDEX IF NOT EXISTS idx_query_linked_orders_query_id ON query_linked_orders(query_id);
CREATE INDEX IF NOT EXISTS idx_query_linked_orders_pick_list_id ON query_linked_orders(pick_list_id);
CREATE INDEX IF NOT EXISTS idx_query_linked_orders_medusa_order_id ON query_linked_orders(medusa_order_id);

-- ================================================================================
-- QUERY ACTIONS (Action log: part refunds, returns, cancellations per query)
-- ================================================================================
CREATE TABLE IF NOT EXISTS query_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  query_id UUID NOT NULL REFERENCES customer_queries(id) ON DELETE CASCADE,
  action_type VARCHAR(50) NOT NULL,
  -- Types: part_refund, full_refund, return, cancel_order, reorder, other
  action_value DECIMAL(10,2),
  -- For refunds: amount; for other actions: NULL
  action_description TEXT,
  linked_pick_list_id UUID REFERENCES pick_lists(id) ON DELETE SET NULL,
  medusa_sync_status VARCHAR(50) NOT NULL DEFAULT 'pending',
  -- Status: pending, synced, failed, retry
  medusa_sync_error TEXT,
  -- Error message if sync failed
  synced_at TIMESTAMP,
  synced_by UUID REFERENCES warehouse_users(id),
  created_by UUID NOT NULL REFERENCES warehouse_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_query_actions_query_id ON query_actions(query_id);
CREATE INDEX IF NOT EXISTS idx_query_actions_type ON query_actions(action_type);
CREATE INDEX IF NOT EXISTS idx_query_actions_sync_status ON query_actions(medusa_sync_status);
CREATE INDEX IF NOT EXISTS idx_query_actions_created_at ON query_actions(created_at DESC);

-- ================================================================================
-- DPD SHIPPING RATES (Pricing tables from official rate card)
-- ================================================================================

-- Rate zones
CREATE TABLE IF NOT EXISTS dpd_rate_zones (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_code VARCHAR(1) NOT NULL UNIQUE, -- A, B, C, D
  zone_label VARCHAR(100) NOT NULL,
  description TEXT,
  zone_number INTEGER NOT NULL UNIQUE,
  examples VARCHAR(500),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Base rates by zone and service type (first parcel vs 2nd+, up to 25kg)
CREATE TABLE IF NOT EXISTS dpd_base_rates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_code VARCHAR(1) NOT NULL REFERENCES dpd_rate_zones(zone_code),
  service_type VARCHAR(50) NOT NULL, -- 'next_working_day' or 'second_subsequent'
  max_weight_kg DECIMAL(8,2) NOT NULL DEFAULT 25.00,
  base_cost_gbp DECIMAL(10,2) NOT NULL,
  per_kg_over_max DECIMAL(10,2) NOT NULL,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(zone_code, service_type, max_weight_kg)
);

-- Heavy weight surcharges (when item weight exceeds threshold)
CREATE TABLE IF NOT EXISTS dpd_weight_surcharges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  min_kg DECIMAL(8,2) NOT NULL,
  max_kg DECIMAL(8,2) NOT NULL,
  surcharge_gbp DECIMAL(10,2) NOT NULL,
  description VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(min_kg, max_kg)
);

-- Long length surcharges (when longest dimension exceeds thresholds)
CREATE TABLE IF NOT EXISTS dpd_length_surcharges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  min_cm DECIMAL(8,2) NOT NULL,
  max_cm DECIMAL(8,2) NOT NULL,
  surcharge_gbp DECIMAL(10,2) NOT NULL,
  description VARCHAR(100),
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  UNIQUE(min_cm, max_cm)
);

-- Additional services (Isle of Wight, Return to Sender, etc.)
CREATE TABLE IF NOT EXISTS dpd_additional_services (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  service_code VARCHAR(50) NOT NULL UNIQUE,
  service_name VARCHAR(255) NOT NULL,
  charge_gbp DECIMAL(10,2) NOT NULL,
  charge_type VARCHAR(50), -- 'per_shipment', 'per_item', 'per_kg', etc.
  applicable_zones VARCHAR(10) DEFAULT 'A,B,C,D',
  description TEXT,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- DPD rate configuration and constants
CREATE TABLE IF NOT EXISTS dpd_config (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  config_key VARCHAR(100) NOT NULL UNIQUE,
  config_value VARCHAR(500) NOT NULL,
  data_type VARCHAR(20), -- 'string', 'number', 'json'
  description TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX IF NOT EXISTS idx_dpd_base_rates_zone ON dpd_base_rates(zone_code);
CREATE INDEX IF NOT EXISTS idx_dpd_base_rates_service ON dpd_base_rates(service_type);
CREATE INDEX IF NOT EXISTS idx_dpd_weight_surcharges_min_kg ON dpd_weight_surcharges(min_kg);
CREATE INDEX IF NOT EXISTS idx_dpd_length_surcharges_min_cm ON dpd_length_surcharges(min_cm);
CREATE INDEX IF NOT EXISTS idx_dpd_additional_services_active ON dpd_additional_services(is_active);

-- ================================================================================
-- RETURN AUTHORIZATIONS (RMA tracking for customer returns)
-- ================================================================================
CREATE TABLE IF NOT EXISTS return_authorizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rma_number VARCHAR(50) NOT NULL UNIQUE,
  medusa_order_id VARCHAR(100) NOT NULL,
  medusa_return_id VARCHAR(100),
  status VARCHAR(50) NOT NULL DEFAULT 'AUTHORIZED',
  -- Statuses: AUTHORIZED, RECEIVED, APPROVED, REJECTED, REFUNDED, EXCHANGED
  redeem_to_warehouse BOOLEAN NOT NULL DEFAULT true,
  -- If true: add items back to inventory + sync to Medusa
  -- If false: items are discarded (damaged, hygiene, etc.) - no sync
  customer_name VARCHAR(255),
  customer_email VARCHAR(255),
  return_reason VARCHAR(255),
  notes TEXT,
  authorized_at TIMESTAMP NOT NULL DEFAULT NOW(),
  received_at TIMESTAMP,
  approved_at TIMESTAMP,
  rejected_at TIMESTAMP,
  refunded_at TIMESTAMP,
  approved_by UUID REFERENCES warehouse_users(id),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_return_authorizations_medusa_order_id ON return_authorizations(medusa_order_id);
CREATE INDEX IF NOT EXISTS idx_return_authorizations_status ON return_authorizations(status);
CREATE INDEX IF NOT EXISTS idx_return_authorizations_rma_number ON return_authorizations(rma_number);

-- ================================================================================
-- RETURN ITEMS (Individual items within a return authorization)
-- ================================================================================
CREATE TABLE IF NOT EXISTS return_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_authorization_id UUID NOT NULL REFERENCES return_authorizations(id) ON DELETE CASCADE,
  medusa_order_line_item_id VARCHAR(100),
  product_sku VARCHAR(50) NOT NULL,
  colour_code VARCHAR(20),
  quantity_requested INT NOT NULL DEFAULT 1,
  quantity_received INT DEFAULT 0,
  unit_price_gbp DECIMAL(10,2),
  status VARCHAR(50) NOT NULL DEFAULT 'PENDING',
  -- Statuses: PENDING, RECEIVED, APPROVED, REJECTED, REFUNDED
  item_condition VARCHAR(50),
  -- e.g., 'unused', 'lightly_used', 'damaged', 'hygiene_issue', 'wrong_item'
  item_notes TEXT,
  received_at TIMESTAMP,
  approved_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_return_items_authorization_id ON return_items(return_authorization_id);
CREATE INDEX IF NOT EXISTS idx_return_items_status ON return_items(status);
CREATE INDEX IF NOT EXISTS idx_return_items_sku ON return_items(product_sku);

-- ================================================================================
-- MOBILE APP RELEASES (APKs for the Android handheld's in-app update; the app downloads the newest one)
-- ================================================================================
CREATE TABLE IF NOT EXISTS mobile_app_releases (
  version_code INT PRIMARY KEY,
  version_name VARCHAR NOT NULL,
  notes TEXT,
  size_bytes INT NOT NULL,
  sha256 VARCHAR(64) NOT NULL,
  apk BYTEA NOT NULL,
  published_by VARCHAR,
  created_at TIMESTAMP DEFAULT NOW()
);

-- ================================================================================
-- FAILED SCANS (codes a handheld scanned that matched no product; kept against the session they happened in)
-- ================================================================================
CREATE TABLE IF NOT EXISTS failed_scans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id VARCHAR(200) UNIQUE,
  source VARCHAR(20) NOT NULL,
  session_id VARCHAR(100),
  code VARCHAR(100) NOT NULL,
  quantity INT NOT NULL DEFAULT 1,
  scanned_by VARCHAR,
  scanned_at TIMESTAMP DEFAULT NOW(),
  resolved_at TIMESTAMP,
  resolution VARCHAR(20),
  resolved_sku VARCHAR(100)
);
CREATE INDEX IF NOT EXISTS idx_failed_scans_session ON failed_scans(source, session_id);
CREATE INDEX IF NOT EXISTS idx_failed_scans_open_code ON failed_scans(code) WHERE resolved_at IS NULL;

-- ================================================================================
-- SUPPLIERS + SUPPLIER RE-ORDER SENDS (spreadsheet emailed to a supplier for ticked customer-order lines)
-- ================================================================================
CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(255),
  email VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_email ON suppliers (LOWER(email));

CREATE TABLE IF NOT EXISTS supplier_reorder_sends (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  sent_to VARCHAR(255) NOT NULL,
  sent_by VARCHAR(255),
  line_count INT NOT NULL,
  sent_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- One row per sent spreadsheet line; (pick_list_item_id, sku) identifies a line (kits expand to components).
CREATE TABLE IF NOT EXISTS supplier_reorder_send_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  send_id UUID NOT NULL REFERENCES supplier_reorder_sends(id) ON DELETE CASCADE,
  pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  sku VARCHAR(100) NOT NULL,
  quantity INT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_srsl_line ON supplier_reorder_send_lines (pick_list_item_id, sku);
CREATE INDEX IF NOT EXISTS idx_srsl_send ON supplier_reorder_send_lines (send_id);

-- ================================================================================
-- STOCK SOLD V2 (pay when sold): frozen demand, allocations of stock to paid order lines, weekly statements, returns
-- ================================================================================
ALTER TABLE checkin_sessions ADD COLUMN IF NOT EXISTS is_sandbox BOOLEAN NOT NULL DEFAULT false;

-- What one pick list line needs, by component SKU; frozen the first time it is seen so later kit edits do not rewrite history
CREATE TABLE IF NOT EXISTS sale_demand (
  pick_list_item_id UUID NOT NULL,
  component_sku VARCHAR(100) NOT NULL,
  per_unit_qty INT NOT NULL DEFAULT 1,
  is_custom BOOLEAN NOT NULL DEFAULT false,
  title TEXT,
  frozen_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pick_list_item_id, component_sku)
);

-- One row per allocation event. status: ACTIVE, RELEASED (taken back before its week was locked), RELEASED_PAID (taken back after).
-- payable_qty comes out of Bisley stock and is on the statement; owned_qty comes out of stock we already own and is not.
CREATE TABLE IF NOT EXISTS sale_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_item_id UUID NOT NULL,
  pick_list_id UUID,
  pick_list_number VARCHAR(50),
  medusa_order_id VARCHAR(100),
  sku VARCHAR(100) NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'STOCK',
  title TEXT,
  qty INT NOT NULL,
  payable_qty INT NOT NULL,
  owned_qty INT NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  ordered_at TIMESTAMPTZ,
  allocated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  week_start DATE NOT NULL,
  released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sale_alloc_week ON sale_allocations (week_start, status);
CREATE INDEX IF NOT EXISTS idx_sale_alloc_line ON sale_allocations (pick_list_item_id, sku, status);
CREATE INDEX IF NOT EXISTS idx_sale_alloc_sku ON sale_allocations (sku, status);

-- How many units of a SKU an open order may pick. Rebuilt from stock on hand, oldest paid order first.
-- Samples are not held. Each part of a kit is held for that order, even when another part is missing.
CREATE TABLE IF NOT EXISTS order_stock_holds (
  pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  sku VARCHAR(100) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  PRIMARY KEY (pick_list_item_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_order_stock_holds_sku ON order_stock_holds (sku);

-- A return replacement has been given units that were held for another open order.
CREATE TABLE IF NOT EXISTS stock_preempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  from_pick_list_item_id UUID NOT NULL REFERENCES pick_list_items(id) ON DELETE CASCADE,
  sku VARCHAR(100) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  created_at TIMESTAMP DEFAULT NOW(),
  UNIQUE (pick_list_item_id, from_pick_list_item_id, sku)
);

-- A return request sits on the Returns tab until the warehouse books the collection.
CREATE TABLE IF NOT EXISTS return_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID NOT NULL REFERENCES pick_lists(id) ON DELETE CASCADE,
  sku VARCHAR(120) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'requested',
  outcome VARCHAR(20),
  booking_id UUID REFERENCES collection_bookings(id) ON DELETE SET NULL,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_return_requests_open
  ON return_requests (pick_list_id, sku)
  WHERE status <> 'cancelled';

CREATE TABLE IF NOT EXISTS return_request_images (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_request_id UUID NOT NULL REFERENCES return_requests(id) ON DELETE CASCADE,
  content_type VARCHAR(40) NOT NULL,
  image BYTEA NOT NULL,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS return_desk_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  return_authorization_id UUID NOT NULL REFERENCES return_authorizations(id) ON DELETE CASCADE,
  return_item_id UUID REFERENCES return_items(id) ON DELETE CASCADE,
  content_type VARCHAR(40) NOT NULL,
  image BYTEA NOT NULL,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW()
);

-- A photo sent by the customer desk carries the desk's own picture id, so sending it twice attaches it once
ALTER TABLE return_desk_photos ADD COLUMN IF NOT EXISTS source_key VARCHAR(80);
CREATE UNIQUE INDEX IF NOT EXISTS idx_return_desk_photos_source ON return_desk_photos (return_authorization_id, source_key) WHERE source_key IS NOT NULL;
-- What a photo shows (item, box, label, inner packing), which SKU, and a caption, so a claim can show the box
ALTER TABLE return_desk_photos ADD COLUMN IF NOT EXISTS photo_kind VARCHAR(20);
ALTER TABLE return_desk_photos ADD COLUMN IF NOT EXISTS sku VARCHAR(120);
ALTER TABLE return_desk_photos ADD COLUMN IF NOT EXISTS caption VARCHAR(200);
-- Who is at fault for damage, decided by staff, and the customer desk enquiry this case belongs to
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS fault VARCHAR(20);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS fault_note TEXT;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS fault_by VARCHAR(255);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS fault_at TIMESTAMP;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS desk_case_id VARCHAR(60);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS customer_wants VARCHAR(20);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS damage_reported_at TIMESTAMP;
CREATE INDEX IF NOT EXISTS idx_return_authorizations_desk_case ON return_authorizations (desk_case_id);
-- The courier's proof of delivery on the outbound parcel: when, who signed, and the GPS of the drop
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS delivered_signed_by VARCHAR(120);
ALTER TABLE return_authorizations ADD COLUMN IF NOT EXISTS delivery_gps VARCHAR(60);
-- A claim moves on from open (sent, accepted, rejected, paid, withdrawn) and records who raised it and any reason it went without the usual photo
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'open';
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS created_by VARCHAR(255);
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS override_note TEXT;
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW();
-- Where and when a claim was emailed from the orders mailbox
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS sent_to VARCHAR(400);
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS sent_at TIMESTAMP;

-- A week (Friday to Thursday) becomes fixed once locked: its statement lines are copied here and never change
CREATE TABLE IF NOT EXISTS settlement_weeks (
  week_start DATE PRIMARY KEY,
  locked_at TIMESTAMPTZ,
  locked_by VARCHAR(255),
  note TEXT
);
CREATE TABLE IF NOT EXISTS settlement_week_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  week_start DATE NOT NULL,
  supplier_sku VARCHAR(100),
  supplier_colour VARCHAR(50),
  full_sku VARCHAR(160),
  title TEXT,
  colour TEXT,
  quantity INT NOT NULL,
  kind VARCHAR(10) NOT NULL DEFAULT 'STOCK',
  note TEXT,
  wms_skus TEXT
);
CREATE INDEX IF NOT EXISTS idx_settlement_lines_week ON settlement_week_lines (week_start);

-- Opening balances and corrections that count as stock received (negative qty removes stock from what we owe for)
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku VARCHAR(100) NOT NULL,
  qty INT NOT NULL,
  kind VARCHAR(20) NOT NULL DEFAULT 'ADJUSTMENT',
  reason TEXT,
  created_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_stock_adjustments_sku ON stock_adjustments (sku);

-- Returned stock waiting for a decision. status: AWAITING, FAULTY (may be reported to Bisley), DAMAGED (our liability), RESELL (back in stock, not counted as received)
CREATE TABLE IF NOT EXISTS stock_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pick_list_id UUID,
  pick_list_item_id UUID,
  medusa_order_id VARCHAR(100),
  sku VARCHAR(100) NOT NULL,
  quantity INT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'AWAITING',
  reason TEXT,
  notes TEXT,
  created_by VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_by VARCHAR(255),
  decided_at TIMESTAMPTZ,
  reported_to_bisley_at TIMESTAMPTZ,
  movement_id UUID
);
CREATE INDEX IF NOT EXISTS idx_stock_returns_status ON stock_returns (status);
CREATE INDEX IF NOT EXISTS idx_stock_returns_sku ON stock_returns (sku, status);

-- Weeks moved from Monday-Sunday to Friday-Thursday: re-key old Monday weeks to the Friday three days earlier (no-op once done)
UPDATE sale_allocations SET week_start = week_start - 3 WHERE EXTRACT(DOW FROM week_start) = 1;
UPDATE settlement_weeks SET week_start = week_start - 3 WHERE EXTRACT(DOW FROM week_start) = 1;
UPDATE settlement_week_lines SET week_start = week_start - 3 WHERE EXTRACT(DOW FROM week_start) = 1;
-- Open weeks follow the allocation date (allocation stamps the then-current week), so orders allocated on a Friday land in that Friday's week
UPDATE sale_allocations a SET week_start = f.wk
FROM (
  SELECT id, (d - ((EXTRACT(DOW FROM d)::int + 2) % 7))::date AS wk
  FROM (SELECT id, (allocated_at AT TIME ZONE 'Europe/London')::date AS d FROM sale_allocations WHERE status = 'ACTIVE') x
) f
WHERE a.id = f.id AND a.week_start <> f.wk
  AND NOT EXISTS (SELECT 1 FROM settlement_weeks s WHERE s.week_start = a.week_start AND s.locked_at IS NOT NULL);

-- Customer-service knowledge base. Articles are the reusable answers.
-- Spare parts are a classification of a SKU: stock quantity stays on warehouse_inventory.
CREATE TABLE IF NOT EXISTS knowledge_articles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(200) NOT NULL,
  question TEXT,
  answer TEXT NOT NULL,
  category VARCHAR(40) NOT NULL DEFAULT 'common_query',
  tags TEXT[] NOT NULL DEFAULT '{}',
  related_skus TEXT[] NOT NULL DEFAULT '{}',
  is_published BOOLEAN NOT NULL DEFAULT true,
  created_by VARCHAR(255),
  updated_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_knowledge_articles_updated ON knowledge_articles(updated_at DESC);

CREATE TABLE IF NOT EXISTS spare_parts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sku VARCHAR(100) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  description TEXT,
  image_url VARCHAR(500),
  notes TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_by VARCHAR(255),
  updated_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_spare_parts_active ON spare_parts(is_active, sku);

-- Re-orders v2. The buying list is still calculated from paid orders.
-- A line leaves that list when the old spreadsheet send already includes it, or when someone marks it sent to Chris.
-- trigger_quantity is the on-hand level at or below which the SKU needs reordering. Blank means no trigger.
CREATE TABLE IF NOT EXISTS reorder_v2_line_marks (
  pick_list_item_id UUID NOT NULL,
  sku VARCHAR(100) NOT NULL,
  sent_to_chris_at TIMESTAMP,
  sent_to_chris_by VARCHAR(255),
  PRIMARY KEY (pick_list_item_id, sku)
);

CREATE TABLE IF NOT EXISTS reorder_v2_sku_flags (
  sku VARCHAR(100) PRIMARY KEY,
  do_not_reorder BOOLEAN NOT NULL DEFAULT false,
  trigger_quantity INTEGER,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_by VARCHAR(255)
);
ALTER TABLE reorder_v2_sku_flags ADD COLUMN IF NOT EXISTS trigger_quantity INTEGER;

-- Everything ordered from Ovara, including opening stock that was checked in.
-- quantity is that baseline. extra is added when a later shortfall is marked sent to Chris.
CREATE TABLE IF NOT EXISTS reorder_v2_ordered (
  sku VARCHAR(100) PRIMARY KEY,
  quantity INTEGER NOT NULL DEFAULT 0,
  extra INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Units of a particular customer order already ordered, on top of the year-to-date quantity.
-- The year-to-date quantity covers the oldest sales. These covers take a chosen order off the list.
CREATE TABLE IF NOT EXISTS reorder_v2_sale_covers (
  pick_list_item_id UUID NOT NULL,
  sku VARCHAR(100) NOT NULL,
  units INTEGER NOT NULL CHECK (units > 0),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pick_list_item_id, sku)
);

UPDATE warehouse_locations
SET is_active = false,
    bay_code = LEFT(REPLACE(id::text, '-', ''), 8),
    bin_code = RIGHT(REPLACE(id::text, '-', ''), 8),
    updated_at = NOW()
WHERE location_code <> 'HOLDING'
  AND location_code !~ '^[1-9]-[0-9]{2}$'
  AND NOT EXISTS (
    SELECT 1 FROM warehouse_inventory i
    WHERE i.location_id = warehouse_locations.id AND i.quantity <> 0
  );

INSERT INTO warehouse_locations (aisle_code, bay_code, bin_code, location_code, description, is_active, created_at, updated_at)
SELECT NULL, r.n::text, LPAD(p.n::text, 2, '0'),
       r.n::text || '-' || LPAD(p.n::text, 2, '0'),
       'Row ' || r.n::text || ', pallet ' || LPAD(p.n::text, 2, '0'),
       true, NOW(), NOW()
FROM generate_series(1, 9) AS r(n)
CROSS JOIN generate_series(1, 25) AS p(n)
ON CONFLICT (location_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS delivery_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  arrives_on DATE NOT NULL,
  title TEXT NOT NULL,
  reference TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_notes_day_title ON delivery_notes (arrives_on, title);

CREATE TABLE IF NOT EXISTS delivery_note_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_note_id UUID NOT NULL REFERENCES delivery_notes(id) ON DELETE CASCADE,
  sku TEXT NOT NULL,
  quantity INT NOT NULL,
  UNIQUE (delivery_note_id, sku)
);

ALTER TABLE checkin_sessions ADD COLUMN IF NOT EXISTS delivery_note_id UUID REFERENCES delivery_notes(id);

-- Delivery upgraded from hallway to room of choice (set from the customer desk); SGK driver notes say so
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS room_of_choice BOOLEAN NOT NULL DEFAULT false;
-- White glove delivery (set from the customer desk): the order can only be booked through SGK
ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS white_glove BOOLEAN NOT NULL DEFAULT false;
DROP INDEX IF EXISTS one_open_delivery_checkin;

-- Which courier a carrier claim is against, and claims sent together as one batch with a spreadsheet and a private link
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS courier VARCHAR(20);
CREATE TABLE IF NOT EXISTS return_claim_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token VARCHAR(64) NOT NULL UNIQUE,
  kind VARCHAR(20) NOT NULL,
  courier VARCHAR(20),
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  sent_to VARCHAR(400),
  sent_at TIMESTAMP,
  created_by VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);
ALTER TABLE return_claims ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES return_claim_batches(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_return_claims_batch ON return_claims (batch_id);

`;
