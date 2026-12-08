// Test double for the sidecar as it behaved BEFORE the exit-42 change
// (commit 2c459a0): when its port is already held it exits 0 SILENTLY —
// no console output, no error line — instead of 42. The supervisor must
// still recover (kill the stale sidecar holding the port and respawn).
// On a free port it binds and serves /status + /shutdown like the real
// sidecar (current API key only), and writes agent-runtime.json.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.WHATSAPP_AGENT_PORT || 3002);
const HOST = process.env.WHATSAPP_AGENT_HOST || '127.0.0.1';
const API_KEY = process.env.WHATSAPP_AGENT_API_KEY || '';
const STORAGE_DIR = process.env.WHATSAPP_AGENT_STORAGE_DIR || process.cwd();

const server = http.createServer((req, res) => {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== API_KEY) {
    // Same marker body the real sidecar returns: the supervisor's port
    // probe uses it to tell a sidecar apart from another program.
    return sendJson(401, { ok: false, message: 'Invalid Local WhatsApp Agent API Key' });
  }
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, {
      ok: true, status: 'qr_ready', running: true,
      user: null, qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && req.url === '/shutdown') {
    sendJson(200, { ok: true, stopped: true });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
    return;
  }
  return sendJson(404, { ok: false, message: 'Not found' });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Pre-F4 behaviour, exactly: silent exit 0, no console output.
    process.exit(0);
  }
  console.error('Old-sidecar fixture server error:', err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  try {
    fs.mkdirSync(STORAGE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(STORAGE_DIR, 'agent-runtime.json'),
      JSON.stringify(
        { pid: process.pid, host: HOST, port: PORT, status: 'qr_ready', started_at: new Date().toISOString() },
        null,
        2,
      ),
      'utf8',
    );
  } catch { /* best effort */ }
});
