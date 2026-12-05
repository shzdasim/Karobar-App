-- Routes & areas (Order Booker, 2026-12-05): logical areas group shops; one
-- area has one booker in v1 (booking days live on the area+booker assignment);
-- delivery days + delivery assignee live on the area itself (there is no
-- delivery-person role yet — delivery_user_id may hold any user id).
-- One shop belongs to at most one area (UNIQUE customer_id). Deleting an area
-- unassigns its shops and drops its booker assignment — shops are never
-- deleted. A booker's route = directly assigned shops (booker_shop_assignments)
-- OR shops in areas assigned to them (see booker.js routeShopIds/isShopOnRoute).
-- Idempotent: re-running ignores duplicate table/column/key errors (1050/1060/1061).
CREATE TABLE IF NOT EXISTS booker_areas (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  description TEXT NULL,
  delivery_days TEXT NULL,
  delivery_user_id BIGINT UNSIGNED NULL,
  created_by_user_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY booker_areas_name_unique (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS booker_area_shops (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  area_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  assigned_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  assigned_by_user_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY booker_area_shops_customer_unique (customer_id),
  KEY booker_area_shops_area_idx (area_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS booker_area_assignments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  area_id BIGINT UNSIGNED NOT NULL,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  booking_days TEXT NULL,
  assigned_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  assigned_by_user_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY booker_area_assignments_area_unique (area_id),
  KEY booker_area_assignments_booker_idx (booker_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Desk routes permissions. The Booker role does NOT get these — they are desk
-- permissions, granted to Admin by the seeder.
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.routes.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.routes.manage', 'sanctum');
