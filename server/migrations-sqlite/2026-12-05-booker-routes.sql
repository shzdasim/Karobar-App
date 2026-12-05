-- Routes & areas (Order Booker, 2026-12-05): logical areas group shops; one
-- area has one booker in v1 (booking days live on the area+booker assignment);
-- delivery days + delivery assignee live on the area itself (there is no
-- delivery-person role yet — delivery_user_id may hold any user id).
-- One shop belongs to at most one area (UNIQUE customer_id). Deleting an area
-- unassigns its shops and drops its booker assignment — shops are never
-- deleted. A booker's route = directly assigned shops (booker_shop_assignments)
-- OR shops in areas assigned to them (see booker.js routeShopIds/isShopOnRoute).
CREATE TABLE IF NOT EXISTS booker_areas (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(100) NOT NULL,
  description TEXT NULL,
  delivery_days TEXT NULL,
  delivery_user_id INTEGER NULL,
  created_by_user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_areas_name_unique ON booker_areas ("name");

CREATE TABLE IF NOT EXISTS booker_area_shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  area_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
  assigned_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  assigned_by_user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_area_shops_customer_unique ON booker_area_shops ("customer_id");
CREATE INDEX IF NOT EXISTS booker_area_shops_area_idx ON booker_area_shops ("area_id");

CREATE TABLE IF NOT EXISTS booker_area_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  area_id INTEGER NOT NULL,
  booker_user_id INTEGER NOT NULL,
  booking_days TEXT NULL,
  assigned_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  assigned_by_user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_area_assignments_area_unique ON booker_area_assignments ("area_id");
CREATE INDEX IF NOT EXISTS booker_area_assignments_booker_idx ON booker_area_assignments ("booker_user_id");

INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.routes.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.routes.manage', 'sanctum');
