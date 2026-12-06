-- Field Force Management & Live GPS Tracking (SQLite)
-- Extends existing customers, booker_areas, and booker_area_assignments tables
-- and adds tracking sessions, GPS location points, shop visits, and settings.
-- Idempotent: migrate.js ignores duplicate column / already exists errors.

-- 1. Extend customers with location verification metadata (latitude/longitude already exist)
ALTER TABLE customers ADD COLUMN location_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN location_source VARCHAR(32) NULL;
ALTER TABLE customers ADD COLUMN location_updated_at TEXT NULL;
CREATE INDEX IF NOT EXISTS idx_customers_location ON customers ("latitude", "longitude");

-- 2. Extend booker_areas with territory polygon metadata
ALTER TABLE booker_areas ADD COLUMN code VARCHAR(64) NULL;
ALTER TABLE booker_areas ADD COLUMN color VARCHAR(16) NOT NULL DEFAULT '#0F766E';
ALTER TABLE booker_areas ADD COLUMN boundary_geojson TEXT NULL;
ALTER TABLE booker_areas ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS booker_areas_code_unique ON booker_areas ("code") WHERE code IS NOT NULL;

-- 3. Extend booker_area_assignments to support multiple bookers per area + effective dates + active flag
DROP INDEX IF EXISTS booker_area_assignments_area_unique;
ALTER TABLE booker_area_assignments ADD COLUMN effective_from TEXT NULL;
ALTER TABLE booker_area_assignments ADD COLUMN effective_to TEXT NULL;
ALTER TABLE booker_area_assignments ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS booker_area_assignments_area_booker_unique ON booker_area_assignments ("area_id", "booker_user_id");

-- 4. Booker tracking sessions (tied to active work sessions; no off-duty tracking)
CREATE TABLE IF NOT EXISTS booker_tracking_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  booker_user_id INTEGER NOT NULL,
  device_id VARCHAR(255) NULL,
  pairing_id INTEGER NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  started_at TEXT NOT NULL,
  ended_at TEXT NULL,
  last_heartbeat_at TEXT NULL,
  last_location_at TEXT NULL,
  last_latitude NUMERIC(10,7) NULL,
  last_longitude NUMERIC(10,7) NULL,
  last_accuracy NUMERIC(8,2) NULL,
  last_speed NUMERIC(8,2) NULL,
  last_heading NUMERIC(8,2) NULL,
  points_count INTEGER NOT NULL DEFAULT 0,
  start_latitude NUMERIC(10,7) NULL,
  start_longitude NUMERIC(10,7) NULL,
  end_latitude NUMERIC(10,7) NULL,
  end_longitude NUMERIC(10,7) NULL,
  notes TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (booker_user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_bts_booker_status ON booker_tracking_sessions ("booker_user_id", "status");
CREATE INDEX IF NOT EXISTS idx_bts_started_at ON booker_tracking_sessions ("started_at");
CREATE INDEX IF NOT EXISTS idx_bts_last_location_at ON booker_tracking_sessions ("last_location_at");

-- 5. GPS location points (idempotent per booker + client_event_id)
CREATE TABLE IF NOT EXISTS booker_location_points (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  session_id INTEGER NOT NULL,
  booker_user_id INTEGER NOT NULL,
  client_event_id VARCHAR(100) NOT NULL,
  latitude NUMERIC(10,7) NOT NULL,
  longitude NUMERIC(10,7) NOT NULL,
  accuracy NUMERIC(8,2) NULL,
  speed NUMERIC(8,2) NULL,
  heading NUMERIC(8,2) NULL,
  sequence_no INTEGER NULL,
  captured_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (session_id) REFERENCES booker_tracking_sessions (id) ON DELETE CASCADE,
  FOREIGN KEY (booker_user_id) REFERENCES users (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS blp_booker_event_unique ON booker_location_points ("booker_user_id", "client_event_id");
CREATE INDEX IF NOT EXISTS idx_blp_session_captured ON booker_location_points ("session_id", "captured_at");
CREATE INDEX IF NOT EXISTS idx_blp_booker_captured ON booker_location_points ("booker_user_id", "captured_at");

-- 6. Shop visits (check-in / check-out + geofence metadata + order linkage)
CREATE TABLE IF NOT EXISTS booker_shop_visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  booker_user_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
  area_id INTEGER NULL,
  session_id INTEGER NULL,
  order_request_id INTEGER NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'checked_in',
  arrived_at TEXT NOT NULL,
  departed_at TEXT NULL,
  arrival_latitude NUMERIC(10,7) NULL,
  arrival_longitude NUMERIC(10,7) NULL,
  departure_latitude NUMERIC(10,7) NULL,
  departure_longitude NUMERIC(10,7) NULL,
  accuracy NUMERIC(8,2) NULL,
  distance_from_shop_m NUMERIC(10,2) NULL,
  geofence_matched INTEGER NOT NULL DEFAULT 0,
  notes TEXT NULL,
  client_checkin_event_id VARCHAR(100) NULL,
  client_checkout_event_id VARCHAR(100) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (booker_user_id) REFERENCES users (id) ON DELETE CASCADE,
  FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS bsv_checkin_event_unique ON booker_shop_visits ("client_checkin_event_id") WHERE client_checkin_event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_bsv_booker_arrived ON booker_shop_visits ("booker_user_id", "arrived_at");
CREATE INDEX IF NOT EXISTS idx_bsv_customer_arrived ON booker_shop_visits ("customer_id", "arrived_at");
CREATE INDEX IF NOT EXISTS idx_bsv_session ON booker_shop_visits ("session_id");

-- 7. Field Force & Map settings (single-row config id=1)
CREATE TABLE IF NOT EXISTS field_force_settings (
  id INTEGER PRIMARY KEY NOT NULL DEFAULT 1,
  live_threshold_sec INTEGER NOT NULL DEFAULT 120,
  delayed_threshold_sec INTEGER NOT NULL DEFAULT 600,
  offline_threshold_sec INTEGER NOT NULL DEFAULT 1800,
  accuracy_warning_m INTEGER NOT NULL DEFAULT 50,
  geofence_distance_m INTEGER NOT NULL DEFAULT 100,
  retention_days INTEGER NOT NULL DEFAULT 90,
  update_frequency_sec INTEGER NOT NULL DEFAULT 15,
  default_center_lat NUMERIC(10,7) NOT NULL DEFAULT 31.5204000,
  default_center_lng NUMERIC(10,7) NOT NULL DEFAULT 74.3587000,
  default_zoom INTEGER NOT NULL DEFAULT 12,
  map_provider VARCHAR(64) NOT NULL DEFAULT 'openfreemap',
  map_style_key VARCHAR(64) NOT NULL DEFAULT 'liberty',
  map_style_url VARCHAR(500) NOT NULL DEFAULT 'https://tiles.openfreemap.org/styles/liberty',
  geocoding_provider VARCHAR(64) NOT NULL DEFAULT 'none',
  updated_by_user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO field_force_settings (id) VALUES (1);

-- 8. Field Force permissions + Admin grant
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('field_force.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('field_force.manage', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('field_force.tracking.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('field_force.settings.manage', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name IN ('field_force.view', 'field_force.manage', 'field_force.tracking.view', 'field_force.settings.manage')
    AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
