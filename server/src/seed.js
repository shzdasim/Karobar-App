// Seed Phase 1: Admin role + all permissions + admin user + defaults.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcryptjs');
const { pool } = require('./db');

const PERMISSIONS = [
  "account.adjust",
  "account.create",
  "account.delete",
  "account.transfer",
  "account.update",
  "account.view",
  "barcode-pos.create",
  "barcode-pos.view",
  "barcode.create",
  "barcode.delete",
  "barcode.print",
  "barcode.update",
  "barcode.view",
  "batch-expiry.update",
  "batch-expiry.view",
  "booker.manage",
  "booker.orders.manage",
  "booker.orders.view",
  "booker.pairing.manage",
  "booker.pairing.view",
  "booker.routes.manage",
  "booker.routes.view",
  "booker.view",
  "cash-drawer.close",
  "cash-drawer.open",
  "cash-drawer.transaction",
  "cash-drawer.view",
  "customer_app.orders.manage",
  "customer_app.orders.view",
  "customer_app.settings",
  "customer-ledger.create",
  "customer-ledger.delete",
  "customer-ledger.update",
  "customer-ledger.view",
  "customer.create",
  "customer.delete",
  "customer.update",
  "customer.view",
  "distribution.view",
  "distribution.manage",
  "distribution.documents.view",
  "distribution.documents.manage",
  "distribution.company_ledger",
  "distribution.company_ledger.view",
  "distribution.company_ledger.manage",
  "distribution.company_ledger.approve-opening",
  "distribution.routes",
  "distribution.routes.view",
  "distribution.routes.manage",
  "distribution.medrep",
  "distribution.medrep.view",
  "distribution.medrep.manage",
  "distribution.medrep.convert",
  "phone_upload.view",
  "phone_upload.manage",
  "claims.view",
  "claims.create",
  "claims.approve",
  "claims.settle",
  "recovery.view",
  "recovery.collect",
  "distribution.reports.view",
  "distribution.reports.export",
  "reports.matrix",
  "reports.scheme_cost",
  "reports.compare",
  "reports.mode_picture",
  // Missing-features Modules 8-14.
  "printing.urdu_reports", "printing.urdu_reports.view",
  "distribution.excel_formats", "distribution.excel_formats.view",
  "distribution.excel_formats.manage",
  "sales.warranty", "sales.warranty.view", "sales.warranty.manage",
  "money.cheques", "money.cheques.view", "money.cheques.manage",
  "distribution.samples", "distribution.samples.view",
  "distribution.samples.manage",
  "money.shifts", "money.shifts.view", "money.shifts.manage",
  "money.shifts.approve",
  "sales.invoice_books", "sales.invoice_books.view",
  "sales.invoice_books.manage",
  "books.view",
  "books.close",
  "dead-stock.view",
  "dead-stock.action",
  "gatepass.view",
  "gatepass.create",
  "gatepass.pack",
  "gatepass.issue",
  "gatepass.close",
  "gatepass.collect",
  "gatepass.cancel",
  "schemes.view",
  "schemes.declare",
  "schemes.approve",
  "schemes.manual-override",
  "rates.declare",
  "late_discount.view",
  "late_discount.create",
  "late_discount.approve",
  "period.view",
  "period.close",
  "period.unlock",
  "excel_pack.view",
  "excel_pack.generate",
  "excel_pack.share",
  "urdu_print.view",
  "doctor.create",
  "doctor.delete",
  "doctor.update",
  "doctor.view",
  "expense.create",
  "expense.delete",
  "expense.update",
  "expense.view",
  "field_force.manage",
  "field_force.settings.manage",
  "field_force.tracking.view",
  "field_force.view",
  "hr.manage",
  "hr.view",
  "invoice.create",
  "invoice.delete",
  "invoice.update",
  "invoice.view",
  "insurance.view",
  "insurance.manage",
  "insurance.claims.manage",
  "insurance.payment.create",
  "advance-tax.view",
  "advance-tax.manage",
  "zakat.view",
  "zakat.manage",
  "home-issue.view",
  "home-issue.create",
  "home-issue.manage",
  "home-issue.approve",
  "home-issue.migrate",
  "refill.view",
  "refill.manage",
  "loyalty.adjust",
  "loyalty.view",
  "live-billing.view",
  "payment.create",
  "payment.delete",
  "payment.update",
  "payment.view",
  "purchase-invoice.create",
  "purchase-invoice.delete",
  "purchase-invoice.update",
  "purchase-invoice.view",
  "permission.create",
  "permission.delete",
  "permission.view",
  "product.create",
  "product.delete",
  "product.update",
  "product.view",
  "purchase-order.cancel",
  "purchase-order.create",
  "purchase-order.delete",
  "purchase-order.generate",
  "purchase-order.update",
  "purchase-order.view",
  "report.cost-of-sale-detail.export",
  "report.cost-of-sale-detail.view",
  "report.cost-of-sale.export",
  "report.cost-of-sale.view",
  "report.current-stock.export",
  "report.current-stock.view",
  "report.near-expiry-product.export",
  "report.near-expiry-product.view",
  "report.net-profit.export",
  "report.net-profit.view",
  "report.narcotics.export",
  "report.narcotics.view",
  "report.outstanding-aging.export",
  "report.outstanding-aging.view",
  "report.prescriptions.export",
  "report.prescriptions.view",
  "report.product-comprehensive.export",
  "report.product-comprehensive.view",
  "report.purchase-detail.export",
  "report.purchase-detail.view",
  "report.purchase-returns.export",
  "report.purchase-returns.view",
  "report.purchase-summary.export",
  "report.purchase-summary.view",
  "report.reorder.export",
  "report.reorder.view",
  "report.sale-detail.edit",
  "report.sale-detail.export",
  "report.sale-detail.view",
  "report.sale-returns.export",
  "report.sale-returns.view",
  "report.stock-adjustment.export",
  "report.stock-adjustment.view",
  "report.tax-return.export",
  "report.tax-return.view",
  "operator-pin.manage",
  "operator-pin.view",
  "fbr.view",
  "fbr.sync",
  "role.create",
  "role.delete",
  "role.sync.permissions",
  "role.update",
  "role.view",
  "sale-invoice.credit-override",
  "sale-invoice.create",
  "sale-invoice.retail",
  "sale-invoice.wholesale",
  "sale-invoice.delete",
  "sale-invoice.discount-override",
  "sale-invoice.expired-override",
  "sale-invoice.rx-override",
  "sale-invoice.clinical-override",
  "sale-invoice.update",
  "sale-invoice.view",
  "stock-adjustment.create",
  "stock-adjustment.delete",
  "stock-adjustment.view",
  "stock-disposal.create",
  "stock-disposal.delete",
  "stock-disposal.dispose",
  "stock-disposal.restore",
  "stock-disposal.view",
  "system.view",
  "stocktake.create",
  "stocktake.delete",
  "stocktake.finalize",
  "stocktake.update",
  "stocktake.view",
  "server.view",
  "server.manage",
  "sqlite-import.manage",
  "storage-location.view",
  "supplier-ledger.create",
  "supplier-ledger.delete",
  "supplier-ledger.update",
  "supplier-ledger.view",
  "tax.view",
  "trade-scheme.create",
  "trade-scheme.delete",
  "trade-scheme.update",
  "trade-scheme.view",
  "user-demands.create",
  "user-demands.delete",
  "user-demands.update",
  "user-demands.view",
  "user.assign.permissions",
  "user.assign.roles",
  "user.create",
  "user.delete",
  "user.manage",
  "user.update",
  "user.view",
  "whatsapp.manage",
  "backup.create",
  "backup.delete",
  "backup.download",
  "backup.restore",
  "backup.upload",
  "backup.view",
  "brand.create",
  "brand.delete",
  "brand.update",
  "brand.view",
  "category.create",
  "category.delete",
  "category.update",
  "category.view",
  "product.export",
  "purchase-return.create",
  "purchase-return.delete",
  "purchase-return.update",
  "purchase-return.view",
  "sale-return.create",
  "sale-return.delete",
  "sale-return.update",
  "sale-return.view",
  "setting.update",
  "setting.view",
  "stock-adjustment.update",
  "supplier.import",
  "supplier.view",
  "supplier.create",
  "supplier.update",
  "brand.import",
  "category.import",
  "customer.import",
  "product.import",
  "storage-location.create",
  "expense-category.create",
  "whatsapp.view"
];

async function main() {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // Roles
    const [roleRows] = await conn.query(
      "INSERT INTO roles (name, guard_name) VALUES ('Admin', 'sanctum') ON DUPLICATE KEY UPDATE name = VALUES(name)"
    );
    let adminRoleId;
    if (roleRows.insertId) {
      adminRoleId = roleRows.insertId;
    } else {
      const [r] = await conn.query("SELECT id FROM roles WHERE name = 'Admin' AND guard_name = 'sanctum'");
      adminRoleId = r[0].id;
    }

    // Permissions (all 116) + assign to Admin
    for (const name of PERMISSIONS) {
      const [pr] = await conn.query(
        "INSERT INTO permissions (name, guard_name) VALUES (?, 'sanctum') ON DUPLICATE KEY UPDATE name = VALUES(name)",
        [name]
      );
      let permId;
      if (pr.insertId) {
        permId = pr.insertId;
      } else {
        const [r] = await conn.query("SELECT id FROM permissions WHERE name = ? AND guard_name = 'sanctum'", [name]);
        permId = r[0].id;
      }
      await conn.query(
        "INSERT IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)",
        [permId, adminRoleId]
      );
    }

    // Booker role (Order Booker, D2): bookers are users rows with this role.
    // The role itself carries only booker.view — the desk permissions
    // (booker.manage / booker.pairing.*) stay with Admin via the loop above.
    const [bookerRoleRows] = await conn.query(
      "INSERT INTO roles (name, guard_name) VALUES ('Booker', 'sanctum') ON DUPLICATE KEY UPDATE name = VALUES(name)"
    );
    let bookerRoleId;
    if (bookerRoleRows.insertId) {
      bookerRoleId = bookerRoleRows.insertId;
    } else {
      const [r] = await conn.query("SELECT id FROM roles WHERE name = 'Booker' AND guard_name = 'sanctum'");
      bookerRoleId = r[0].id;
    }
    const [bookerPerm] = await conn.query(
      "SELECT id FROM permissions WHERE name = 'booker.view' AND guard_name = 'sanctum'"
    );
    if (bookerPerm.length) {
      await conn.query(
        "INSERT IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)",
        [bookerPerm[0].id, bookerRoleId]
      );
    }

    // Admin user (bcrypt of "password", cost 12)
    const hash = await bcrypt.hash('password', 12);
    const [u] = await conn.query(
      "INSERT INTO users (name, email, password, status) VALUES ('Admin User', 'admin@example.com', ?, 'active') " +
      "ON DUPLICATE KEY UPDATE name = VALUES(name), status = VALUES(status)",
      [hash]
    );
    let adminId;
    if (u.insertId) {
      adminId = u.insertId;
    } else {
      const [r] = await conn.query("SELECT id FROM users WHERE email = 'admin@example.com'");
      adminId = r[0].id;
      // Fix (seed re-run hazard): NEVER reset an existing admin's
      // password. Re-running seed/setup on a live shop must keep the
      // owner's password exactly as it is.
    }
    await conn.query(
      "INSERT IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)",
      [adminRoleId, adminId]
    );

    // Default settings row (id 1). Fresh installs carry an explicit
    // business_mode with grandfathered = 0 so Distribution stays a paid
    // add-on; legacy rows (business_mode NULL) derive + grandfather on
    // first read. Guarded: an unmigrated settings table has no columns.
    try {
      await conn.query(
        "INSERT IGNORE INTO settings (id, business_mode, distribution_grandfathered) VALUES (1, 'both', 0)"
      );
    } catch (_) {
      await conn.query("INSERT IGNORE INTO settings (id) VALUES (1)");
    }

    // Default theme (active)
    const [t] = await conn.query("SELECT id FROM theme_settings WHERE is_active = 1 LIMIT 1");
    if (!t.length) {
      await conn.query("INSERT INTO theme_settings (name, is_active) VALUES ('Default Theme', 1)");
    }

    // Valid license row so the app shell is not blocked
    const [l] = await conn.query("SELECT id FROM licenses LIMIT 1");
    if (!l.length) {
      await conn.query(
        "INSERT INTO licenses (license_key, payload, valid, reason, status, verified_via) VALUES ('node-dev-license', '{}', 0, 'Development / Node.js backend — not verified', 'pending', 'pending')"
      );
    }

    await conn.commit();
    console.log('seed done: admin user id=' + adminId + ', role id=' + adminRoleId + ', permissions=' + new Set(PERMISSIONS).size);
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  await pool.end();
}
if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
module.exports = { PERMISSIONS };
