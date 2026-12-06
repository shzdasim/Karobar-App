// Authenticated WebSocket server for Field Force live tracking.
// Attached to the HTTP server in server/src/index.js on `/ws/field-force`.
// Uses the same Sanctum-compatible personal_access_tokens auth as HTTP routes,
// rejecting booker_device tokens and requiring field-force/booker view perms.
const { WebSocketServer } = require('ws');
const url = require('url');
const { findTokenRow, tokenExpired, loadUserWithAccess, can } = require('../auth');

let wss = null;
const clients = new Set();

function attachFieldForceWs(httpServer) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', async (req, socket, head) => {
    try {
      const parsed = url.parse(req.url || '', true);
      if (parsed.pathname !== '/ws/field-force') {
        return; // Let other upgrade handlers (if any) handle or close
      }

      const authHeader = req.headers.authorization || '';
      const bearerFromHeader = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const token = String(parsed.query.token || bearerFromHeader || '').trim();
      if (!token) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const row = await findTokenRow(token);
      if (!row || row.name === 'booker_device' || tokenExpired(row)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const user = await loadUserWithAccess(row.tokenable_id);
      if (!user || (user.status || 'active') !== 'active') {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      const allowed = can(
        user,
        'field_force.tracking.view',
        'field_force.view',
        'field_force.manage',
        'booker.view',
        'booker.manage'
      );
      if (!allowed) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.userId = user.id;
        ws.isAlive = true;
        clients.add(ws);

        ws.on('pong', () => {
          ws.isAlive = true;
        });

        ws.on('message', (raw) => {
          try {
            const msg = JSON.parse(String(raw));
            if (msg && msg.type === 'ping') {
              ws.send(JSON.stringify({ event: 'pong', timestamp: new Date().toISOString() }));
            }
          } catch {
            // Ignore malformed client messages
          }
        });

        ws.on('close', () => {
          clients.delete(ws);
        });

        ws.on('error', () => {
          clients.delete(ws);
        });

        ws.send(JSON.stringify({
          event: 'connected',
          payload: { user_id: user.id, server_time: new Date().toISOString() },
        }));
      });
    } catch (err) {
      try {
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  // Heartbeat interval to clean up dead connections
  const interval = setInterval(() => {
    for (const ws of clients) {
      if (ws.isAlive === false) {
        clients.delete(ws);
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  interval.unref();

  return wss;
}

function broadcastFieldForceEvent(event, payload) {
  if (!wss || clients.size === 0) return;
  const frame = JSON.stringify({
    event,
    payload,
    timestamp: new Date().toISOString(),
  });
  for (const ws of clients) {
    if (ws.readyState === 1) {
      try {
        ws.send(frame);
      } catch {
        clients.delete(ws);
      }
    }
  }
}

function getConnectedClientCount() {
  return clients.size;
}

module.exports = {
  attachFieldForceWs,
  broadcastFieldForceEvent,
  getConnectedClientCount,
};
