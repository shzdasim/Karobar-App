# Karobar-App — Field Force Tracking Mobile API & Remote Connectivity

## 1. Remote Connectivity Architecture

Order bookers travel outside the office Wi-Fi network. Local LAN IPs (e.g. `192.168.x.x`) are insufficient for remote live tracking.

Karobar-App supports **two** production-safe remote transports sharing the exact same `/api/booker/*` HTTP contract and `booker_device` token authentication:

1. **HTTPS Remote Gateway (Recommended for Sub-second Live Tracking)**
   - Terminate TLS (HTTPS) via a reverse proxy (Caddy, Nginx, or Cloudflare Tunnel) in front of the Node.js Express server (`PORT=3001` on `127.0.0.1`).
   - Mobile clients connect to `https://<your-domain>/api/booker/*`.
   - Never expose SQLite (`karobar.sqlite`) or an unauthenticated local HTTP port directly to the public internet.

2. **Firebase Firestore Mailbox Relay (`bookerMailboxApi.js`)**
   - Already integrated into Karobar-App for shops without a public static IP or tunnel.
   - The Android app writes request documents to `booker_api_requests` (`type` + `params` + `body` + `device_token`), and the shop PC's `bookerMailboxApi` forwards them over loopback to `/api/booker/*` and writes the response back.
   - All new tracking & visit endpoints are registered in `DISPATCH` (`tracking_session_start`, `tracking_session_heartbeat`, `tracking_session_stop`, `tracking_point`, `tracking_points_batch`, `tracking_territories`, `tracking_points_list`, `visit_checkin`, `visit_checkout`, `visits_list`).

---

## 2. Authentication

All mobile endpoints require:
```
Authorization: Bearer <booker_device_token>
```
The booker's identity (`booker_user_id`) is derived strictly from the server-side `booker_pairings` + `personal_access_tokens` lookup (`bookerAuth`). Client-supplied booker IDs are never trusted.

---

## 3. Mobile Tracking & Visit Endpoints

### Start Tracking Session
`POST /api/booker/tracking/sessions/start`
```json
// Request
{ "latitude": 31.5204, "longitude": 74.3587, "notes": "Morning route" }
// Response (201 Created, or 200 if active session reused)
{ "data": { "id": 12, "booker_user_id": 5, "status": "active", "started_at": "2026-12-06 08:30:00" } }
```

### Session Heartbeat
`POST /api/booker/tracking/sessions/heartbeat`
```json
{ "session_id": 12 }
```

### Stop Tracking Session
`POST /api/booker/tracking/sessions/stop`
```json
{ "session_id": 12, "latitude": 31.5210, "longitude": 74.3595 }
```

### Submit Single GPS Point (Idempotent)
`POST /api/booker/tracking/points`
```json
{
  "session_id": 12,
  "client_event_id": "evt-uuid-001",
  "latitude": 31.5205123,
  "longitude": 74.3588456,
  "accuracy": 12.5,
  "speed": 4.2,
  "heading": 180.0,
  "sequence_no": 1,
  "captured_at": "2026-12-06T08:31:00Z"
}
```

### Submit Batch GPS Points (Offline Sync, up to 500 points)
`POST /api/booker/tracking/points/batch`
```json
{
  "session_id": 12,
  "points": [
    {
      "client_event_id": "evt-uuid-002",
      "latitude": 31.5208,
      "longitude": 74.3590,
      "accuracy": 14.0,
      "captured_at": "2026-12-06T08:31:15Z"
    }
  ]
}
// Response: { "accepted": 1, "duplicates": 0, "rejected": [], "server_time": "..." }
```

### Retrieve Assigned Territories
`GET /api/booker/tracking/territories`

### Shop Check-In (Idempotent, Geofence Suggestion)
`POST /api/booker/visits/check-in`
```json
{
  "customer_id": 42,
  "session_id": 12,
  "client_checkin_event_id": "chk-uuid-001",
  "latitude": 31.5204,
  "longitude": 74.3587,
  "accuracy": 10.0,
  "arrived_at": "2026-12-06T08:35:00Z"
}
```

### Shop Check-Out
`POST /api/booker/visits/check-out`
```json
{
  "visit_id": 7,
  "order_request_id": 105,
  "latitude": 31.5204,
  "longitude": 74.3587,
  "departed_at": "2026-12-06T08:48:00Z"
}
```

### Visit History
`GET /api/booker/visits?page=1&per_page=25`

---

## 4. Real-Time WebSocket Events (Web Dashboard)

Endpoint: `wss://<host>/ws/field-force?token=<web_bearer_token>` (rejects `booker_device` tokens).

Events emitted:
- `connected`: `{ user_id, server_time }`
- `booker.location.updated`: `{ booker_user_id, booker_name, session_id, latitude, longitude, accuracy, speed, heading, captured_at, received_at, tracking_status }`
- `booker.session.started`: `{ booker_user_id, booker_name, session }`
- `booker.session.ended`: `{ booker_user_id, session_id, ended_at }`
- `booker.visit.updated`: `{ booker_user_id, visit }`
