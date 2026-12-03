// Users / roles / permissions routes — mirrors Laravel UserController,
// RoleController, PermissionController.
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, loadUserWithAccess, publicUser, can } = require('../auth');
const { PERMISSIONS } = require('../seed');
const SYSTEM_PERMS = new Set(PERMISSIONS);

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

const router = express.Router();
router.use(authMiddleware);

// ---- Users ----
function throwValidation(errors) {
  const firstKey = Object.keys(errors)[0];
  const firstMsg = firstKey && errors[firstKey]?.[0] ? errors[firstKey][0] : 'Validation failed';
  const err = new Error(firstMsg);
  err.status = 422;
  err.body = { message: firstMsg, errors };
  throw err;
}

async function resolveRoleIds(conn, rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  if (!list.length) return [];
  const [allRoles] = await conn.query('SELECT id, name FROM roles');
  const byId = new Set(allRoles.map((r) => Number(r.id)));
  const byName = new Map(allRoles.map((r) => [String(r.name).toLowerCase(), Number(r.id)]));
  const resolved = [];
  for (const item of list) {
    if (typeof item === 'number' || /^\d+$/.test(String(item))) {
      const id = Number(item);
      if (!byId.has(id)) {
        throwValidation({ roles: [`Role id ${item} does not exist.`] });
      }
      resolved.push(id);
    } else {
      const id = byName.get(String(item || '').trim().toLowerCase());
      if (!id) {
        throwValidation({ roles: [`Role "${item}" does not exist.`] });
      }
      resolved.push(id);
    }
  }
  return [...new Set(resolved)];
}

async function resolvePermissionIds(conn, rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  if (!list.length) return [];
  const [allPerms] = await conn.query('SELECT id, name FROM permissions');
  const byId = new Set(allPerms.map((p) => Number(p.id)));
  const byName = new Map(allPerms.map((p) => [String(p.name).toLowerCase(), Number(p.id)]));
  const resolved = [];
  for (const item of list) {
    if (typeof item === 'number' || /^\d+$/.test(String(item))) {
      const id = Number(item);
      if (!byId.has(id)) {
        throwValidation({ permissions: [`Permission id ${item} does not exist.`] });
      }
      resolved.push(id);
    } else {
      const id = byName.get(String(item || '').trim().toLowerCase());
      if (!id) {
        throwValidation({ permissions: [`Permission "${item}" does not exist.`] });
      }
      resolved.push(id);
    }
  }
  return [...new Set(resolved)];
}

// POST /api/users/bulk-action
router.post('/users/bulk-action', requirePerm('user.update'), async (req, res, next) => {
  try {
    const { action, user_ids } = req.body || {};
    if (!Array.isArray(user_ids) || !user_ids.length) {
      return validationError(res, { user_ids: ['The user ids field is required.'] });
    }
    // R13-BUG-04: validate that every id exists before acting — the old code
    // INSERTed role rows (and reported success) for ids that do not exist,
    // leaving orphan model_has_roles rows and an inflated count.
    const targetIds = user_ids.map(Number).filter((id) => Number.isInteger(id) && id > 0);
    if (!targetIds.length) {
      return validationError(res, { user_ids: ['The selected user ids are invalid.'] });
    }
    const [existingUsers] = await pool.query(
      `SELECT id FROM users WHERE id IN (${targetIds.map(() => '?').join(',')})`, targetIds);
    const existingSet = new Set(existingUsers.map((r) => Number(r.id)));
    const missingIds = [...new Set(targetIds.filter((id) => !existingSet.has(id)))];
    if (missingIds.length) {
      return validationError(res, { user_ids: [`The selected user ids are invalid: ${missingIds.join(', ')}.`] });
    }
    if (action === 'activate' || action === 'deactivate') {
      const status = action === 'activate' ? 'active' : 'inactive';
      const [upd] = await pool.query(`UPDATE users SET status = ? WHERE id IN (${targetIds.map(() => '?').join(',')})`, [status, ...targetIds]);
      return res.json({ message: `Users ${action}d`, updated: upd.affectedRows });
    }
    if (action === 'delete') {
      const deleteIds = targetIds.filter((id) => id !== Number(req.user.id));
      if (deleteIds.length) {
        const ph = deleteIds.map(() => '?').join(',');
        await withTx(async (conn) => {
          await conn.query(`DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id IN (${ph})`, ['App\\Models\\User', 'AppModelsUser', ...deleteIds]);
          await conn.query(`DELETE FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id IN (${ph})`, ['App\\Models\\User', 'AppModelsUser', ...deleteIds]);
          await conn.query(`DELETE FROM users WHERE id IN (${ph})`, deleteIds);
        });
      }
      return res.json({ message: 'Users deleted' });
    }
    if (action === 'assign_role') {
      const roleRaw = req.body?.role ?? req.body?.role_id ?? req.body?.roles;
      if (roleRaw === undefined || roleRaw === null || roleRaw === '') {
        return validationError(res, { role: ['The role field is required.'] });
      }
      if (!can(req.user, 'user.assign.roles')) {
        return res.status(403).json({ message: 'You do not have permission to assign roles.' });
      }
      try {
        const roleIds = await resolveRoleIds(pool, Array.isArray(roleRaw) ? roleRaw : [roleRaw]);
        await withTx(async (conn) => {
          for (const uid of targetIds) {
            await conn.query("DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?", ['App\\Models\\User', 'AppModelsUser', uid]);
            for (const rid of roleIds) {
              await conn.query("INSERT IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)", [rid, uid]);
            }
          }
        });
      } catch (e) {
        if (e.status && e.body) return res.status(e.status).json(e.body);
        throw e;
      }
      return res.json({ message: `Role assigned to ${targetIds.length} user(s)`, updated: targetIds.length });
    }
    return validationError(res, { action: ['The selected action is invalid.'] });
  } catch (e) { next(e); }
});

// GET /api/users
router.get('/users', requirePerm('user.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const q = String(req.query.q || req.query.search || '').trim();
    const where = []; const params = [];
    if (q !== '') { where.push('(u.name LIKE ? OR u.email LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM users u${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT u.id, u.name, u.email, u.status, u.email_verified_at, u.created_at, u.updated_at, u.remember_token_expires_at
       FROM users u${whereSql} ORDER BY u.id DESC LIMIT ? OFFSET ?`, [...params, perPage, offset]);
    for (const r of rows) {
      const [roles] = await pool.query(
        `SELECT r.id, r.name, r.guard_name FROM roles r JOIN model_has_roles m ON m.role_id = r.id
         WHERE m.model_type = 'App\\Models\\User' AND m.model_id = ?`, [r.id]);
      r.roles = roles;
    }
    res.json(paginate(req, Number(cnt.n), rows, perPage, page));
  } catch (e) { next(e); }
});

async function syncUserRolesAndPerms(conn, userId, body, actor) {
  // R13-BUG-07: accept the singular `role` field as an alias for `roles`,
  // mirroring the POST /api/users normalization — PUT silently dropped it.
  const rawRoles = body.roles ?? body.role_ids ?? (body.role !== undefined ? [body.role] : undefined);
  if (Array.isArray(rawRoles) && can(actor, 'user.assign.roles')) {
    const roleIds = await resolveRoleIds(conn, rawRoles);
    await conn.query("DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?", ['App\\Models\\User', 'AppModelsUser', userId]);
    for (const rid of roleIds) {
      await conn.query("INSERT IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)", [rid, userId]);
    }
  }
  const rawPerms = body.permissions ?? body.permission_ids;
  if (Array.isArray(rawPerms) && can(actor, 'user.assign.permissions')) {
    const permIds = await resolvePermissionIds(conn, rawPerms);
    await conn.query("DELETE FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?", ['App\\Models\\User', 'AppModelsUser', userId]);
    for (const pid of permIds) {
      await conn.query("INSERT IGNORE INTO model_has_permissions (permission_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)", [pid, userId]);
    }
  }
}

// POST /api/users
router.post('/users', requirePerm('user.create'), async (req, res, next) => {
  try {
    const { name, email, password, status } = req.body || {};
    if (!name || !email || !password) {
      return validationError(res, {
        ...( !name ? { name: ['The name field is required.'] } : {}),
        ...( !email ? { email: ['The email field is required.'] } : {}),
        ...( !password ? { password: ['The password field is required.'] } : {}),
      });
    }
    if (String(name).length > 255) {
      return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return validationError(res, { email: ['The email field must be a valid email address.'] });
    }
    if (String(email).length > 255) {
      return validationError(res, { email: ['The email field must not be greater than 255 characters.'] });
    }
    if (String(password).length < 6) {
      return validationError(res, { password: ['The password field must be at least 6 characters.'] });
    }
    const [dup] = await pool.query('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (dup.length) return validationError(res, { email: ['The email has already been taken.'] });
    const hash = await bcrypt.hash(String(password), 12);
    const newId = await withTx(async (conn) => {
      const [ins] = await conn.query(
        'INSERT INTO users (name, email, password, status) VALUES (?, ?, ?, ?)',
        [name, email, hash, status || 'active']);
      // Accept the singular `role` field as an alias for `roles` — never
      // silently drop it (unknown names/ids still 422 via resolveRoleIds).
      const roleBody = { ...(req.body || {}) };
      if (roleBody.role !== undefined && roleBody.roles === undefined && roleBody.role_ids === undefined) {
        roleBody.roles = [roleBody.role];
      }
      await syncUserRolesAndPerms(conn, ins.insertId, roleBody, req.user);
      return ins.insertId;
    });
    const fresh = await loadUserWithAccess(newId);
    res.status(201).json(serialize(publicUser(fresh)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/users/:user
router.get('/users/:user', requirePerm('user.view'), async (req, res, next) => {
  try {
    const u = await loadUserWithAccess(req.params.user);
    if (!u) return res.status(404).json({ message: 'User not found' });
    res.json(serialize(publicUser(u)));
  } catch (e) { next(e); }
});

// PUT /api/users/:user
router.put('/users/:user', requirePerm('user.update'), async (req, res, next) => {
  try {
    const { name, email, password, status } = req.body || {};
    const [rows] = await pool.query('SELECT * FROM users WHERE id = ? LIMIT 1', [req.params.user]);
    if (!rows.length) return res.status(404).json({ message: 'User not found' });
    const updates = {};
    if (name !== undefined) {
      if (String(name).length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
      updates.name = name;
    }
    if (email !== undefined) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
        return validationError(res, { email: ['The email field must be a valid email address.'] });
      }
      if (String(email).length > 255) {
        return validationError(res, { email: ['The email field must not be greater than 255 characters.'] });
      }
      updates.email = email;
    }
    if (status !== undefined) updates.status = status;
    if (password) {
      if (String(password).length < 6) {
        return validationError(res, { password: ['The password field must be at least 6 characters.'] });
      }
      updates.password = await bcrypt.hash(String(password), 12);
    }
    if (updates.email) {
      const [dup] = await pool.query('SELECT id FROM users WHERE email = ? AND id != ? LIMIT 1', [updates.email, req.params.user]);
      if (dup.length) return validationError(res, { email: ['The email has already been taken.'] });
    }
    await withTx(async (conn) => {
      if (Object.keys(updates).length) {
        const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
        await conn.query(`UPDATE users SET ${sets} WHERE id = ?`, [...Object.values(updates), req.params.user]);
      }
      await syncUserRolesAndPerms(conn, req.params.user, req.body || {}, req.user);
    });
    const fresh = await loadUserWithAccess(req.params.user);
    res.json(serialize(publicUser(fresh)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/users/:user
router.delete('/users/:user', requirePerm('user.delete'), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.user))) {
      return res.status(404).json({ message: 'User not found' });
    }
    const userId = Number(req.params.user);
    if (userId === Number(req.user.id)) {
      return res.status(422).json({ message: 'You cannot delete your own account.' });
    }
    const deleted = await withTx(async (conn) => {
      await conn.query('DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?', ['App\\Models\\User', 'AppModelsUser', userId]);
      await conn.query('DELETE FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?', ['App\\Models\\User', 'AppModelsUser', userId]);
      const [del] = await conn.query('DELETE FROM users WHERE id = ?', [userId]);
      return del.affectedRows > 0;
    });
    if (!deleted) return res.status(404).json({ message: 'User not found' });
    res.status(204).send();
  } catch (e) { next(e); }
});

// PUT /api/users/:user/roles
router.put('/users/:user/roles', requirePerm('user.assign.roles'), async (req, res, next) => {
  try {
    const [uRows] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [req.params.user]);
    if (!uRows.length) return res.status(404).json({ message: 'User not found' });
    const rawList = Array.isArray(req.body?.roles) ? req.body.roles : (Array.isArray(req.body?.role_ids) ? req.body.role_ids : []);
    await withTx(async (conn) => {
      const roleIds = await resolveRoleIds(conn, rawList);
      await conn.query("DELETE FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?", ['App\\Models\\User', 'AppModelsUser', req.params.user]);
      for (const rid of roleIds) {
        await conn.query("INSERT IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)", [rid, req.params.user]);
      }
    });
    const fresh = await loadUserWithAccess(req.params.user);
    res.json(serialize(publicUser(fresh)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/users/:user/permissions
router.put('/users/:user/permissions', requirePerm('user.assign.permissions'), async (req, res, next) => {
  try {
    const [uRows] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [req.params.user]);
    if (!uRows.length) return res.status(404).json({ message: 'User not found' });
    const rawList = Array.isArray(req.body?.permissions) ? req.body.permissions : (Array.isArray(req.body?.permission_ids) ? req.body.permission_ids : []);
    await withTx(async (conn) => {
      const permIds = await resolvePermissionIds(conn, rawList);
      await conn.query("DELETE FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?", ['App\\Models\\User', 'AppModelsUser', req.params.user]);
      for (const pid of permIds) {
        await conn.query("INSERT IGNORE INTO model_has_permissions (permission_id, model_type, model_id) VALUES (?, 'App\\Models\\User', ?)", [pid, req.params.user]);
      }
    });
    const fresh = await loadUserWithAccess(req.params.user);
    res.json(serialize(publicUser(fresh)));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// ---- Roles ----
// GET /api/roles
router.get('/roles', requirePerm('role.view'), async (req, res, next) => {
  try {
    const q = String(req.query.search ?? req.query.q ?? '').trim();
    const [rows] = q
      ? await pool.query('SELECT * FROM roles WHERE name LIKE ? ORDER BY name', [`%${q}%`])
      : await pool.query('SELECT * FROM roles ORDER BY name');
    for (const r of rows) {
      const [perms] = await pool.query(
        'SELECT p.* FROM permissions p JOIN role_has_permissions rp ON rp.permission_id = p.id WHERE rp.role_id = ?', [r.id]);
      r.permissions = perms;
      r.permissions_count = perms.length;
    }
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// POST /api/roles
router.post('/roles', requirePerm('role.create'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return validationError(res, { name: ['The name field is required.'] });
    if (name.length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    const [dup] = await pool.query("SELECT id FROM roles WHERE name = ? AND guard_name = 'sanctum' LIMIT 1", [name]);
    if (dup.length) return validationError(res, { name: ['The name has already been taken.'] });
    const rawPerms = req.body?.permissions ?? req.body?.permission_ids;
    const roleId = await withTx(async (conn) => {
      const permIds = Array.isArray(rawPerms) ? await resolvePermissionIds(conn, rawPerms) : null;
      const [ins] = await conn.query("INSERT INTO roles (name, guard_name) VALUES (?, 'sanctum')", [name]);
      if (permIds) {
        for (const pid of permIds) {
          await conn.query('INSERT IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)', [pid, ins.insertId]);
        }
      }
      return ins.insertId;
    });
    const [rows] = await pool.query('SELECT * FROM roles WHERE id = ? LIMIT 1', [roleId]);
    const [perms] = await pool.query(
      'SELECT p.* FROM permissions p JOIN role_has_permissions rp ON rp.permission_id = p.id WHERE rp.role_id = ?', [roleId]);
    res.status(201).json(serialize({ ...rows[0], permissions: perms, permissions_count: perms.length }));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});
// GET /api/roles/:role
router.get('/roles/:role', requirePerm('role.view'), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.role))) return res.status(404).json({ message: 'Role not found' });
    const [rows] = await pool.query('SELECT * FROM roles WHERE id = ? LIMIT 1', [req.params.role]);
    if (!rows.length) return res.status(404).json({ message: 'Role not found' });
    const [perms] = await pool.query(
      'SELECT p.* FROM permissions p JOIN role_has_permissions rp ON rp.permission_id = p.id WHERE rp.role_id = ?', [req.params.role]);
    res.json(serialize({ ...rows[0], permissions: perms, permissions_count: perms.length }));
  } catch (e) { next(e); }
});
// PUT /api/roles/:role
router.put('/roles/:role', requirePerm('role.update'), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.role))) return res.status(404).json({ message: 'Role not found' });
    const roleId = Number(req.params.role);
    const name = String(req.body?.name || '').trim();
    if (name && name.length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    const rawPerms = req.body?.permissions ?? req.body?.permission_ids;
    const found = await withTx(async (conn) => {
      const [existing] = await conn.query('SELECT * FROM roles WHERE id = ? LIMIT 1 FOR UPDATE', [roleId]);
      if (!existing.length) return false;
      if (name) {
        const [dup] = await conn.query("SELECT id FROM roles WHERE name = ? AND guard_name = 'sanctum' AND id != ? LIMIT 1", [name, roleId]);
        if (dup.length) throwValidation({ name: ['The name has already been taken.'] });
      }
      const permIds = Array.isArray(rawPerms) ? await resolvePermissionIds(conn, rawPerms) : null;
      if (name) {
        await conn.query('UPDATE roles SET name = ? WHERE id = ?', [name, roleId]);
      }
      if (permIds !== null) {
        await conn.query('DELETE FROM role_has_permissions WHERE role_id = ?', [roleId]);
        for (const pid of permIds) {
          await conn.query('INSERT IGNORE INTO role_has_permissions (permission_id, role_id) VALUES (?, ?)', [pid, roleId]);
        }
      }
      return true;
    });
    if (!found) return res.status(404).json({ message: 'Role not found' });
    const [rows] = await pool.query('SELECT * FROM roles WHERE id = ? LIMIT 1', [roleId]);
    const [perms] = await pool.query(
      'SELECT p.* FROM permissions p JOIN role_has_permissions rp ON rp.permission_id = p.id WHERE rp.role_id = ?', [roleId]);
    res.json(serialize({ ...rows[0], permissions: perms, permissions_count: perms.length }));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});
// DELETE /api/roles/:role
router.delete('/roles/:role', requirePerm('role.delete'), async (req, res, next) => {
  try {
    if (!/^\d+$/.test(String(req.params.role))) return res.status(404).json({ message: 'Role not found' });
    const roleId = Number(req.params.role);
    const [rows] = await pool.query('SELECT id, name FROM roles WHERE id = ? LIMIT 1', [roleId]);
    if (!rows.length) return res.status(404).json({ message: 'Role not found' });
    if (String(rows[0].name || '').trim().toLowerCase() === 'admin') {
      return res.status(422).json({ message: 'System role "Admin" cannot be deleted.' });
    }
    const [[assigned]] = await pool.query('SELECT COUNT(*) AS n FROM model_has_roles WHERE role_id = ?', [roleId]);
    if (Number(assigned.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete a role that is assigned to users. Unassign users first.' });
    }
    await withTx(async (conn) => {
      await conn.query('DELETE FROM role_has_permissions WHERE role_id = ?', [roleId]);
      await conn.query('DELETE FROM roles WHERE id = ?', [roleId]);
    });
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Permissions ----
// GET /api/permissions
router.get('/permissions', requirePerm('permission.view'), async (req, res, next) => {
  try {
    const q = String(req.query.search ?? req.query.q ?? '').trim();
    const [rows] = q
      ? await pool.query("SELECT * FROM permissions WHERE guard_name = 'sanctum' AND name LIKE ? ORDER BY name", [`%${q}%`])
      : await pool.query("SELECT * FROM permissions WHERE guard_name = 'sanctum' ORDER BY name");
    res.json(serialize(rows));
  } catch (e) { next(e); }
});
// POST /api/permissions
router.post('/permissions', requirePerm('permission.create'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return validationError(res, { name: ['The name field is required.'] });
    if (name.length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    const [dup] = await pool.query("SELECT id FROM permissions WHERE name = ? AND guard_name = 'sanctum' LIMIT 1", [name]);
    if (dup.length) return validationError(res, { name: ['The name has already been taken.'] });
    const [ins] = await pool.query("INSERT INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
    const [rows] = await pool.query('SELECT * FROM permissions WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
// DELETE /api/permissions/:permission
router.delete('/permissions/:permission', requirePerm('permission.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id, name FROM permissions WHERE id = ? LIMIT 1', [req.params.permission]);
    if (!rows.length) return res.status(404).json({ message: 'Permission not found' });
    if (SYSTEM_PERMS.has(rows[0].name)) {
      return res.status(422).json({ message: `System permission "${rows[0].name}" cannot be deleted.` });
    }
    await pool.query('DELETE FROM permissions WHERE id = ?', [req.params.permission]);
    res.status(204).send();
  } catch (e) { next(e); }
});

module.exports = router;
