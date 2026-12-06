-- Field Force Management & Live GPS Tracking (MySQL)
-- Extends existing customers, booker_areas, and booker_area_assignments tables
-- and adds tracking sessions, GPS location points, shop visits, and settings.

ALTER TABLE customers ADD COLUMN location_verified TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN location_source VARCHAR(32) NULL;
ALTER TABLE customers ADD COLUMN location_updated_at DATETIME NULL;
CREATE INDEX idx_customers_location ON customers (latitude, longitude);

ALTER TABLE booker_areas ADD COLUMN code VARCHAR(64) NULL;
ALTER TABLE booker_areas ADD COLUMN color VARCHAR(16) NOT NULL DEFAULT '#0F766E';
ALTER TABLE booker_areas ADD COLUMN boundary_geojson LONGTEXT NULL;
ALTER TABLE booker_areas ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX booker_areas_code_unique ON booker_areas (code);

ALTER TABLE booker_area_assignments ADD COLUMN effective_from DATE NULL;
ALTER TABLE booker_area_assignments ADD COLUMN effective_to DATE NULL;
ALTER TABLE booker_area_assignments ADD COLUMN is_active TINYINT(1) NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX booker_area_assignments_area_booker_unique ON booker_area_assignments (area_id, booker_user_id);

CREATE TABLE IF NOT EXISTS booker_tracking_sessions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  device_id VARCHAR(255) NULL,
  pairing_id BIGINT UNSIGNED NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  started_at DATETIME NOT NULL,
  ended_at DATETIME NULL,
  last_heartbeat_at DATETIME NULL,
  last_location_at DATETIME NULL,
  last_latitude DECIMAL(10,7) NULL,
  last_longitude DECIMAL(10,7) NULL,
  last_accuracy DECIMAL(8,2) NULL,
  last_speed DECIMAL(8,2) NULL,
  last_heading DECIMAL(8,2) NULL,
  points_count INT NOT NULL DEFAULT 0,
  start_latitude DECIMAL(10,7) NULL,
  start_longitude DECIMAL(10,7) NULL,
  end_latitude DECIMAL(10,7) NULL,
  end_longitude DECIMAL(10,7) NULL,
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_bts_booker_status (booker_user_id, status),
  INDEX idx_bts_started_at (started_at),
  INDEX idx_bts_last_location_at (last_location_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS booker_location_points (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  session_id BIGINT UNSIGNED NOT NULL,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  client_event_id VARCHAR(100) NOT NULL,
  latitude DECIMAL(10,7) NOT NULL,
  longitude DECIMAL(10,7) NOT NULL,
  accuracy DECIMAL(8,2) NULL,
  speed DECIMAL(8,2) NULL,
  heading DECIMAL(8,2) NULL,
  sequence_no INT NULL,
  captured_at DATETIME NOT NULL,
  received_at DATETIME NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY blp_booker_event_unique (booker_user_id, client_event_id),
  INDEX idx_blp_session_captured (session_id, captured_at),
  INDEX idx_blp_booker_captured (booker_user_id, captured_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS booker_shop_visits (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  area_id BIGINT UNSIGNED NULL,
  session_id BIGINT UNSIGNED NULL,
  order_request_id BIGINT UNSIGNED NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'checked_in',
  arrived_at DATETIME NOT NULL,
  departed_at DATETIME NULL,
  arrival_latitude DECIMAL(10,7) NULL,
  arrival_longitude DECIMAL(10,7) NULL,
  departure_latitude DECIMAL(10,7) NULL,
  departure_longitude DECIMAL(10,7) NULL,
  accuracy DECIMAL(8,2) NULL,
  distance_from_shop_m DECIMAL(10,2) NULL,
  geofence_matched TINYINT(1) NOT NULL DEFAULT 0,
  notes TEXT NULL,
  client_checkin_event_id VARCHAR(100) NULL,
  client_checkout_event_id VARCHAR(100) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY bsv_checkin_event_unique (client_checkin_event_id),
  INDEX idx_bsv_booker_arrived (booker_user_id, arrived_at),
  INDEX idx_bsv_customer_arrived (customer_id, arrived_at),
  INDEX idx_bsv_session (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS field_force_settings (
  id INT NOT NULL DEFAULT 1 PRIMARY KEY,
  live_threshold_sec INT NOT NULL DEFAULT 120,
  delayed_threshold_sec INT NOT NULL DEFAULT 600,
  offline_threshold_sec INT NOT NULL DEFAULT 1800,
  accuracy_warning_m INT NOT NULL DEFAULT 50,
  geofence_distance_m INT NOT NULL DEFAULT 100,
  retention_days INT NOT NULL DEFAULT 90,
  update_frequency_sec INT NOT NULL DEFAULT 15,
  default_center_lat DECIMAL(10,7) NOT NULL DEFAULT 31.5204000,
  default_center_lng DECIMAL(10,7) NOT NULL DEFAULT 74.3587000,
  default_zoom INT NOT NULL DEFAULT 12,
  map_provider VARCHAR(64) NOT NULL DEFAULT 'openfreemap',
  map_style_key VARCHAR(64) NOT NULL DEFAULT 'liberty',
  map_style_url VARCHAR(500) NOT NULL DEFAULT 'https://tiles.openfreemap.org/styles/liberty',
  geocoding_provider VARCHAR(64) NOT NULL DEFAULT 'none',
  updated_by_user_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT IGNORE INTO field_force_settings (id) VALUES (1);

INSERT IGNORE INTO permissions (name, guard_name) VALUES ('field_force.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('field_force.manage', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('field_force.tracking.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('field_force.settings.manage', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name IN ('field_force.view', 'field_force.manage', 'field_force.tracking.view', 'field_force.settings.manage')
    AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
