import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';

// Live Field Force state hook:
// - Loads initial snapshot from GET /api/field-force/live
// - Connects authenticated WebSocket to /ws/field-force?token=...
// - Updates booker markers in-place on `booker.location.updated`, `booker.session.started`, `booker.session.ended`
// - Falls back to polling every 12s when WebSocket is unavailable or disconnected
export function useFieldForceLive(enabled = true) {
  const [data, setData] = useState({
    bookers: [],
    territories: [],
    shops: [],
    settings: null,
    server_time: null,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [wsStatus, setWsStatus] = useState('connecting'); // 'connected' | 'connecting' | 'polling'
  const wsRef = useRef(null);
  const pollTimerRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const mountedRef = useRef(true);

  const fetchSnapshot = useCallback(async () => {
    try {
      const res = await axios.get('/api/field-force/live');
      if (!mountedRef.current) return;
      setData(res.data);
      setError(null);
    } catch (e) {
      if (!mountedRef.current) return;
      setError(e?.response?.data?.message || 'Failed to load live tracking data.');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!enabled) return () => { mountedRef.current = false; };

    fetchSnapshot();

    const startPollingFallback = () => {
      if (pollTimerRef.current) return;
      pollTimerRef.current = setInterval(fetchSnapshot, 12000);
    };

    const stopPollingFallback = () => {
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };

    const connectWs = () => {
      const authHeader = axios.defaults.headers.common?.Authorization || '';
      const token = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : (localStorage.getItem('token') || localStorage.getItem('auth_token') || '').trim();

      if (!token) {
        setWsStatus('polling');
        startPollingFallback();
        return;
      }

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws/field-force?token=${encodeURIComponent(token)}`;

      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;
        setWsStatus('connecting');

        ws.onopen = () => {
          if (!mountedRef.current) return;
          setWsStatus('connected');
          stopPollingFallback();
        };

        ws.onmessage = (evt) => {
          if (!mountedRef.current) return;
          try {
            const msg = JSON.parse(evt.data);
            if (msg.event === 'booker.location.updated' && msg.payload) {
              const p = msg.payload;
              setData((prev) => ({
                ...prev,
                bookers: prev.bookers.map((b) => {
                  if (Number(b.id) !== Number(p.booker_user_id)) return b;
                  return {
                    ...b,
                    tracking_status: 'live',
                    session: {
                      ...(b.session || {}),
                      id: p.session_id,
                      status: 'active',
                      last_location_at: p.captured_at,
                      latitude: p.latitude,
                      longitude: p.longitude,
                      accuracy: p.accuracy,
                      speed: p.speed,
                      heading: p.heading,
                    },
                  };
                }),
              }));
            } else if (
              msg.event === 'booker.session.started' ||
              msg.event === 'booker.session.ended' ||
              msg.event === 'booker.visit.updated'
            ) {
              fetchSnapshot();
            }
          } catch {
            // ignore malformed frame
          }
        };

        ws.onclose = () => {
          if (!mountedRef.current) return;
          setWsStatus('polling');
          startPollingFallback();
          reconnectTimerRef.current = setTimeout(connectWs, 10000);
        };

        ws.onerror = () => {
          ws.close();
        };
      } catch {
        setWsStatus('polling');
        startPollingFallback();
      }
    };

    connectWs();

    return () => {
      mountedRef.current = false;
      stopPollingFallback();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (wsRef.current) {
        try { wsRef.current.close(); } catch { /* ignore */ }
      }
    };
  }, [enabled, fetchSnapshot]);

  return { data, loading, error, wsStatus, refresh: fetchSnapshot };
}
