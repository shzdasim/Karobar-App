// Authenticated WebSocket for the live billing window (Phase 1E).
// Attached to the HTTP server in server/src/index.js on
// `/ws/live-billing`. Modelled on fieldForceWs.js: same token auth,
// heartbeat, broadcast — plus the `live-billing.view` permission
// (events carry amounts; no permission = no stream) and seq catch-up:
// connect with ?since=<seq> and the server replays every outbox event
// after it, in order, before live events. Per-client last-sent seq
// dedupes the replay/live overlap; clients dedupe by seq too, so a
// publisher redelivery after a crash is harmless.
const { WebSocketServer } = require('ws');
const url = require('url');
const { findTokenRow, tokenExpired, loadUserWithAccess, can } = require('../auth');
const {
  recentEvents, subscribeLiveBilling,
} = require('./liveBilling');

const MAX_BUFFERED_BYTES = 1024 * 1024;
let wss = null;
const clients = new Set();

function attachLiveBillingWs(httpServer) {
  if (wss) return wss;
  wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', async (req, socket, head) => {
    try {
      const parsed = url.parse(req.url || '', true);
      if (parsed.pathname !== '/ws/live-billing') {
        return; // Let other upgrade handlers handle or close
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
      if (!can(user, 'live-billing.view')) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const sinceRaw = parsed.query.since;
      const since = sinceRaw === undefined || sinceRaw === '' ? null : Number(sinceRaw);

      wss.handleUpgrade(req, socket, head, async (ws) => {
        ws.userId = user.id;
        ws.isAlive = true;
        clients.add(ws);

        // Subscribe BEFORE replaying so no live event slips between
        // the replay query and the subscription; buffer live events
        // until replay finishes, then flush in seq order.
        let replaying = true;
        let lastSentSeq = Number.isFinite(since) ? since : 0;
        const buffered = [];
        const sendEvent = (event) => {
          if (ws.readyState !== 1) return false;
          if (event.seq <= lastSentSeq) return true; // dedupe overlap
          if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
            // Slow consumer: drop the socket rather than stall the
            // publisher for every other window. It reconnects and
            // catches up by seq.
            try { ws.terminate(); } catch { /* ignore */ }
            return false;
          }
          ws.send(JSON.stringify({ event: 'billing', payload: event }));
          lastSentSeq = event.seq;
          return true;
        };
        const unsubscribe = subscribeLiveBilling((event) => {
          if (replaying) {
            buffered.push(event);
            return true;
          }
          return sendEvent(event);
        });

        const cleanup = () => {
          clients.delete(ws);
          unsubscribe();
        };
        ws.on('pong', () => { ws.isAlive = true; });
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
        ws.on('close', cleanup);
        ws.on('error', cleanup);

        try {
          let latestSeq = lastSentSeq;
          if (Number.isFinite(since)) {
            // Replay in batches until caught up.
            let cursor = since;
            for (;;) {
              const page = await recentEvents({ since: cursor, limit: 500 });
              latestSeq = page.latest_seq;
              for (const event of page.events) {
                sendEvent(event);
                cursor = event.seq;
              }
              if (page.events.length < 500) break;
            }
          } else {
            const page = await recentEvents({ limit: 1 });
            latestSeq = page.latest_seq;
            lastSentSeq = Math.max(lastSentSeq, latestSeq);
          }
          replaying = false;
          buffered.sort((a, b) => a.seq - b.seq);
          for (const event of buffered) sendEvent(event);
          if (ws.readyState === 1) {
            ws.send(JSON.stringify({
              event: 'connected',
              payload: {
                user_id: user.id,
                latest_seq: Math.max(latestSeq, lastSentSeq),
                server_time: new Date().toISOString(),
              },
            }));
          }
        } catch (e) {
          replaying = false;
          console.error('[live-billing] ws catch-up failed:', e.message);
          try { ws.close(1011, 'catch-up failed'); } catch { /* ignore */ }
          cleanup();
        }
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

function getLiveBillingClientCount() {
  return clients.size;
}

module.exports = {
  attachLiveBillingWs,
  getLiveBillingClientCount,
};
