import React, { useCallback, useEffect, useMemo, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import {
  ClockIcon,
  PlayIcon,
  PauseIcon,
} from '@heroicons/react/24/outline';
import { GlassCard, GlassBtn } from '@/components/Glass.jsx';
import FieldMap from '@/components/FieldForce/FieldMap.jsx';
import FieldSelect from '@/components/FieldForce/FieldSelect.jsx';

export default function VisitHistory() {
  const [tab, setTab] = useState('routes'); // 'routes' | 'visits'
  const [bookers, setBookers] = useState([]);
  const [settings, setSettings] = useState(null);

  // Route history filters
  const [bookerId, setBookerId] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [sessions, setSessions] = useState([]);
  const [selectedSession, setSelectedSession] = useState(null);
  const [points, setPoints] = useState([]);
  const [sessionVisits, setSessionVisits] = useState([]);
  const [playbackIdx, setPlaybackIdx] = useState(0);
  const [playing, setPlaying] = useState(false);

  // Visits table
  const [visits, setVisits] = useState([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    Promise.all([
      axios.get('/api/field-force/assignments'),
      axios.get('/api/field-force/settings'),
    ]).then(([aRes, sRes]) => {
      setBookers(aRes.data?.bookers || []);
      setSettings(sRes.data?.data || null);
    }).catch(() => {});
  }, []);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get('/api/field-force/history/sessions', {
        params: { booker_user_id: bookerId || undefined, date: date || undefined },
      });
      setSessions(res.data?.data || []);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load sessions.');
    } finally {
      setLoading(false);
    }
  }, [bookerId, date]);

  const loadVisits = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get('/api/field-force/visits', {
        params: {
          booker_user_id: bookerId || undefined,
          date_from: date || undefined,
          date_to: date || undefined,
        },
      });
      setVisits(res.data?.data || []);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load visits.');
    } finally {
      setLoading(false);
    }
  }, [bookerId, date]);

  useEffect(() => {
    if (tab === 'routes') loadSessions();
    else loadVisits();
  }, [tab, loadSessions, loadVisits]);

  const loadSessionPoints = async (session) => {
    setSelectedSession(session);
    setPlaying(false);
    setPlaybackIdx(0);
    try {
      const res = await axios.get(`/api/field-force/history/sessions/${session.id}/points`, {
        params: { per_page: 1000 },
      });
      const pts = res.data?.data || [];
      setPoints(pts);
      setSessionVisits(res.data?.visits || []);
      setPlaybackIdx(pts.length ? pts.length - 1 : 0);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load route points.');
    }
  };

  // Route playback timer
  useEffect(() => {
    if (!playing || points.length === 0) return undefined;
    const timer = setInterval(() => {
      setPlaybackIdx((prev) => {
        if (prev >= points.length - 1) {
          setPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 350);
    return () => clearInterval(timer);
  }, [playing, points.length]);

  const visiblePoints = useMemo(
    () => (points.length ? points.slice(0, playbackIdx + 1) : []),
    [points, playbackIdx]
  );

  const currentPlaybackPoint = points[playbackIdx] || null;

  const playbackBookers = useMemo(() => {
    if (!currentPlaybackPoint || !selectedSession) return [];
    return [{
      id: selectedSession.booker_user_id,
      name: selectedSession.booker_name,
      tracking_status: 'live',
      session: {
        latitude: currentPlaybackPoint.latitude,
        longitude: currentPlaybackPoint.longitude,
      },
    }];
  }, [currentPlaybackPoint, selectedSession]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <ClockIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
            Visit History & Route Playback
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Actual recorded GPS sessions, shop check-ins/check-outs, and route playback
          </p>
        </div>

        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTab('routes')}
            style={
              tab === 'routes'
                ? { backgroundColor: 'var(--color-brand-primary)' }
                : undefined
            }
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold ${
              tab === 'routes' ? 'text-white' : 'bg-slate-100 dark:bg-slate-800'
            }`}
          >
            Route Playback
          </button>
          <button
            type="button"
            onClick={() => setTab('visits')}
            style={
              tab === 'visits'
                ? { backgroundColor: 'var(--color-brand-primary)' }
                : undefined
            }
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold ${
              tab === 'visits' ? 'text-white' : 'bg-slate-100 dark:bg-slate-800'
            }`}
          >
            Shop Visits Log
          </button>
        </div>
      </div>

      {/* Filters */}
      <GlassCard className="p-3 flex flex-wrap gap-3 items-center">
        <div className="w-56">
          <FieldSelect
            value={bookerId}
            onChange={(val) => setBookerId(val || '')}
            options={[
              { value: '', label: 'All Bookers' },
              ...bookers.map((b) => ({ value: String(b.id), label: b.name })),
            ]}
            placeholder="All Bookers"
          />
        </div>
        <input
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
          className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs"
        />
        <GlassBtn onClick={tab === 'routes' ? loadSessions : loadVisits} className="text-xs">
          Filter
        </GlassBtn>
      </GlassCard>

      {tab === 'routes' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          <GlassCard className="lg:col-span-4 p-3 space-y-2 max-h-[640px] overflow-y-auto">
            <div className="text-xs font-semibold text-slate-500">Tracking Sessions ({sessions.length})</div>
            {loading ? (
              <div className="text-xs text-slate-500 py-6 text-center">Loading sessions...</div>
            ) : sessions.length === 0 ? (
              <div className="text-xs text-slate-500 py-6 text-center">No tracking sessions found for this date.</div>
            ) : (
              sessions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => loadSessionPoints(s)}
                  style={
                    selectedSession?.id === s.id
                      ? { borderColor: 'var(--color-border-selected)', backgroundColor: 'var(--color-brand-primary-soft)' }
                      : undefined
                  }
                  className={`w-full text-left p-2.5 rounded-xl border ${
                    selectedSession?.id === s.id
                      ? ''
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <div className="flex justify-between text-xs font-semibold">
                    <span>{s.booker_name}</span>
                    <span className="capitalize text-slate-500">{s.status}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {s.started_at} · {s.points_count} GPS pts
                  </div>
                </button>
              ))
            )}
          </GlassCard>

          <GlassCard className="lg:col-span-8 p-2 space-y-2">
            <FieldMap
              className="w-full h-[540px] rounded-xl overflow-hidden"
              settings={settings}
              routePoints={visiblePoints}
              bookers={playbackBookers}
              shops={sessionVisits.filter((v) => v.arrival_latitude && v.arrival_longitude).map((v) => ({
                id: v.customer_id,
                name: v.shop_name,
                latitude: Number(v.arrival_latitude),
                longitude: Number(v.arrival_longitude),
                location_verified: Boolean(v.geofence_matched),
              }))}
              showTerritories={false}
              showShops={true}
              showBookers={true}
              focusBounds={currentPlaybackPoint ? { lat: currentPlaybackPoint.latitude, lng: currentPlaybackPoint.longitude, zoom: 14 } : null}
            />

            {points.length > 0 && (
              <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 flex flex-wrap items-center gap-3 text-xs">
                <GlassBtn
                  type="button"
                  onClick={() => {
                    if (!playing && playbackIdx >= points.length - 1) setPlaybackIdx(0);
                    setPlaying((p) => !p);
                  }}
                  className="!py-1 !px-2.5 text-xs flex items-center gap-1"
                >
                  {playing ? <PauseIcon className="w-4 h-4" /> : <PlayIcon className="w-4 h-4" />}
                  {playing ? 'Pause' : 'Play Route'}
                </GlassBtn>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, points.length - 1)}
                  value={playbackIdx}
                  onChange={(e) => { setPlaying(false); setPlaybackIdx(Number(e.target.value)); }}
                  className="flex-1"
                />
                <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300">
                  Point {playbackIdx + 1}/{points.length} · {currentPlaybackPoint?.captured_at}
                  {currentPlaybackPoint?.accuracy != null ? ` (±${Math.round(currentPlaybackPoint.accuracy)}m)` : ''}
                </div>
              </div>
            )}
          </GlassCard>
        </div>
      ) : (
        <GlassCard className="p-4 overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500">
                <th className="py-2 pr-3">Booker</th>
                <th className="py-2 pr-3">Shop</th>
                <th className="py-2 pr-3">Area</th>
                <th className="py-2 pr-3">Arrived</th>
                <th className="py-2 pr-3">Departed</th>
                <th className="py-2 pr-3">Geofence</th>
                <th className="py-2 pr-3">Order</th>
                <th className="py-2">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {loading ? (
                <tr><td colSpan={8} className="py-6 text-center text-slate-500">Loading visits...</td></tr>
              ) : visits.length === 0 ? (
                <tr><td colSpan={8} className="py-6 text-center text-slate-500">No shop visits recorded.</td></tr>
              ) : (
                visits.map((v) => (
                  <tr key={v.id}>
                    <td className="py-2 pr-3 font-semibold">{v.booker_name}</td>
                    <td className="py-2 pr-3">{v.shop_name}</td>
                    <td className="py-2 pr-3">{v.area_name || '—'}</td>
                    <td className="py-2 pr-3">{v.arrived_at}</td>
                    <td className="py-2 pr-3">{v.departed_at || '—'}</td>
                    <td className="py-2 pr-3">
                      {v.distance_from_shop_m != null
                        ? `${Math.round(v.distance_from_shop_m)}m (${v.geofence_matched ? 'Matched' : 'Outside'})`
                        : '—'}
                    </td>
                    <td className="py-2 pr-3 font-mono">{v.order_reference || '—'}</td>
                    <td className="py-2 capitalize">{v.status}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </GlassCard>
      )}
    </div>
  );
}
