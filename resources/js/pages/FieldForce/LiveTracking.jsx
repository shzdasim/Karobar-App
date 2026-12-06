import React, { useMemo, useState } from 'react';
import {
  MapPinIcon,
  MagnifyingGlassIcon,
  SignalIcon,
  ArrowPathIcon,
  EyeIcon,
  XMarkIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  ShoppingBagIcon,
  BuildingStorefrontIcon,
  ComputerDesktopIcon,
} from '@heroicons/react/24/outline';
import { GlassCard, GlassBtn, GlassInput } from '@/components/Glass.jsx';
import FieldMap from '@/components/FieldForce/FieldMap.jsx';
import FieldSelect from '@/components/FieldForce/FieldSelect.jsx';
import { useFieldForceLive } from '@/hooks/useFieldForceLive.js';
import { useCurrency } from '@/context/CurrencyContext.jsx';

const STATUS_META = {
  live: { label: 'Live', badge: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30', dot: 'bg-emerald-500' },
  delayed: { label: 'Delayed', badge: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30', dot: 'bg-amber-500' },
  offline: { label: 'Offline', badge: 'bg-slate-500/15 text-slate-700 dark:text-slate-300 border-slate-500/30', dot: 'bg-slate-500' },
  unavailable: { label: 'Unavailable', badge: 'bg-gray-500/15 text-gray-600 dark:text-gray-400 border-gray-500/30', dot: 'bg-gray-400' },
};

function formatTimeAgo(ts) {
  if (!ts) return 'No location yet';
  const d = new Date(ts.includes('T') ? ts : ts.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return ts;
  const sec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return d.toLocaleDateString();
}

export default function LiveTracking() {
  const { data, loading, error, wsStatus, refresh } = useFieldForceLive(true);
  const { formatCurrency } = useCurrency();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [areaFilter, setAreaFilter] = useState('all');
  const [selectedBookerId, setSelectedBookerId] = useState(null);
  const [followBooker, setFollowBooker] = useState(false);
  const [selectedShop, setSelectedShop] = useState(null);
  const [showTerritories, setShowTerritories] = useState(true);
  const [showShops, setShowShops] = useState(true);
  const [showBookers, setShowBookers] = useState(true);
  const [showShopPc, setShowShopPc] = useState(true);
  const [focusBounds, setFocusBounds] = useState(null);

  const shopPcPin = useMemo(() => {
    const lat = data.shop_pc?.latitude ?? data.settings?.default_center_lat;
    const lng = data.shop_pc?.longitude ?? data.settings?.default_center_lng;
    if (lat == null || lng == null) return null;
    return {
      lat: Number(lat),
      lng: Number(lng),
      label: data.shop_pc?.name ? `Shop PC · ${data.shop_pc.name}` : 'Shop PC',
    };
  }, [data.shop_pc, data.settings]);

  const handleLocateShopPc = () => {
    if (!shopPcPin) return;
    setShowShopPc(true);
    setFocusBounds({ lat: shopPcPin.lat, lng: shopPcPin.lng, zoom: 15, _t: Date.now() });
  };

  const filteredBookers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data.bookers || []).filter((b) => {
      if (statusFilter !== 'all' && b.tracking_status !== statusFilter) return false;
      if (areaFilter !== 'all' && !(b.areas || []).some((a) => String(a.id) === String(areaFilter))) return false;
      if (q) {
        const areaNames = (b.areas || []).map((a) => a.name).join(' ').toLowerCase();
        if (!b.name.toLowerCase().includes(q) && !areaNames.includes(q)) return false;
      }
      return true;
    });
  }, [data.bookers, search, statusFilter, areaFilter]);

  const selectedBooker = useMemo(
    () => (data.bookers || []).find((b) => Number(b.id) === Number(selectedBookerId)) || null,
    [data.bookers, selectedBookerId]
  );

  const counts = useMemo(() => {
    const c = { live: 0, delayed: 0, offline: 0, unavailable: 0 };
    for (const b of data.bookers || []) c[b.tracking_status] = (c[b.tracking_status] || 0) + 1;
    return c;
  }, [data.bookers]);

  const handleSelectBooker = (id) => {
    setSelectedBookerId(id);
    setSelectedShop(null);
    const b = (data.bookers || []).find((x) => Number(x.id) === Number(id));
    if (b?.session?.latitude != null && b?.session?.longitude != null) {
      setFocusBounds({ lat: b.session.latitude, lng: b.session.longitude, zoom: 15 });
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <MapPinIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
            Live Field Force Tracking
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Real-time booker positions, territory boundaries, and geolocated shops
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${
              wsStatus === 'connected'
                ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30'
            }`}
          >
            <SignalIcon className="w-3.5 h-3.5" />
            {wsStatus === 'connected' ? 'WebSocket Live' : 'Polling Fallback'}
          </span>

          <label className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-white/70 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 cursor-pointer">
            <input type="checkbox" checked={showTerritories} onChange={(e) => setShowTerritories(e.target.checked)} className="rounded" />
            Territories ({data.territories?.length || 0})
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-white/70 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 cursor-pointer">
            <input type="checkbox" checked={showShops} onChange={(e) => setShowShops(e.target.checked)} className="rounded" />
            Shops ({data.shops?.length || 0})
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-white/70 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 cursor-pointer">
            <input type="checkbox" checked={showBookers} onChange={(e) => setShowBookers(e.target.checked)} className="rounded" />
            Bookers ({data.bookers?.length || 0})
          </label>
          <label className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1.5 rounded-lg bg-white/70 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 cursor-pointer">
            <input type="checkbox" checked={showShopPc} onChange={(e) => setShowShopPc(e.target.checked)} className="rounded" />
            Shop PC
          </label>

          {shopPcPin && (
            <GlassBtn onClick={handleLocateShopPc} className="!py-1.5 !px-3 text-xs flex items-center gap-1" style={{ color: 'var(--color-brand-primary)' }}>
              <ComputerDesktopIcon className="w-4 h-4" />
              Locate Shop PC
            </GlassBtn>
          )}

          <GlassBtn onClick={refresh} className="!py-1.5 !px-3 text-xs flex items-center gap-1">
            <ArrowPathIcon className="w-4 h-4" />
            Refresh
          </GlassBtn>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Booker Sidebar */}
        <GlassCard className="lg:col-span-4 xl:col-span-3 p-3 flex flex-col max-h-[680px]">
          <div className="grid grid-cols-4 gap-1.5 mb-3">
            {[
              { key: 'all', label: `All (${data.bookers?.length || 0})` },
              { key: 'live', label: `Live (${counts.live})` },
              { key: 'delayed', label: `Delay (${counts.delayed})` },
              { key: 'offline', label: `Off (${counts.offline + counts.unavailable})` },
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setStatusFilter(tab.key)}
                style={
                  statusFilter === tab.key
                    ? { backgroundColor: 'var(--color-brand-primary)' }
                    : undefined
                }
                className={`px-2 py-1 rounded-lg text-[11px] font-semibold transition ${
                  statusFilter === tab.key
                    ? 'text-white shadow-sm'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="space-y-2 mb-3">
            <div className="relative">
              <MagnifyingGlassIcon className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <GlassInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search booker or area..."
                className="!pl-9 !py-1.5 text-xs w-full"
              />
            </div>
            <FieldSelect
              value={areaFilter}
              onChange={(val) => setAreaFilter(val || 'all')}
              options={[
                { value: 'all', label: 'All Territories' },
                ...(data.territories || []).map((t) => ({ value: String(t.id), label: t.name })),
              ]}
              placeholder="All Territories"
            />
          </div>

          <div className="flex-1 overflow-y-auto space-y-2 pr-1">
            {loading ? (
              <div className="text-xs text-slate-500 py-8 text-center">Loading active field force...</div>
            ) : filteredBookers.length === 0 ? (
              <div className="text-xs text-slate-500 py-8 text-center">No bookers match the current filters.</div>
            ) : (
              filteredBookers.map((b) => {
                const meta = STATUS_META[b.tracking_status] || STATUS_META.unavailable;
                const isSel = Number(selectedBookerId) === Number(b.id);
                return (
                  <button
                    key={b.id}
                    type="button"
                    onClick={() => handleSelectBooker(b.id)}
                    style={
                      isSel
                        ? { borderColor: 'var(--color-border-selected)', backgroundColor: 'var(--color-brand-primary-soft)' }
                        : undefined
                    }
                    className={`w-full text-left p-2.5 rounded-xl border transition ${
                      isSel
                        ? ''
                        : 'border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{b.name}</span>
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold border ${meta.badge}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${meta.dot}`} />
                        {meta.label}
                      </span>
                    </div>

                    <div className="mt-1 flex flex-wrap gap-1">
                      {(b.areas || []).length > 0 ? (
                        b.areas.map((a) => (
                          <span
                            key={a.id}
                            className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                          >
                            {a.name}
                          </span>
                        ))
                      ) : (
                        <span className="text-[10px] text-slate-400">No territory assigned</span>
                      )}
                    </div>

                    <div className="mt-2 grid grid-cols-3 gap-1 text-[11px] text-slate-600 dark:text-slate-300">
                      <div className="flex items-center gap-1" title="Shops visited today">
                        <BuildingStorefrontIcon className="w-3.5 h-3.5 text-slate-400" />
                        <span>{b.today?.shops_visited || 0} visits</span>
                      </div>
                      <div className="flex items-center gap-1" title="Orders booked today">
                        <ShoppingBagIcon className="w-3.5 h-3.5 text-slate-400" />
                        <span>{b.today?.orders_count || 0} orders</span>
                      </div>
                      <div className="text-right text-slate-400 truncate">
                        {formatTimeAgo(b.session?.last_location_at)}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </GlassCard>

        {/* Main Map Workspace + Selected Detail Drawer */}
        <div className="lg:col-span-8 xl:col-span-9 relative">
          <GlassCard className="p-2 relative">
            <FieldMap
              className="w-full h-[640px] rounded-xl overflow-hidden"
              settings={data.settings}
              territories={data.territories || []}
              shops={data.shops || []}
              bookers={filteredBookers}
              selectedBookerId={selectedBookerId}
              followBooker={followBooker}
              selectedShopId={selectedShop?.id}
              showTerritories={showTerritories}
              showShops={showShops}
              showBookers={showBookers}
              shopPcPin={shopPcPin}
              showShopPc={showShopPc}
              onSelectShopPc={handleLocateShopPc}
              focusBounds={focusBounds}
              onSelectBooker={handleSelectBooker}
              onSelectShop={(s) => {
                setSelectedShop(s);
                setSelectedBookerId(null);
              }}
            />

            {/* Selected Booker Floating Panel */}
            {selectedBooker && (
              <div className="mt-3 lg:mt-0 lg:absolute lg:top-4 lg:left-4 lg:w-80 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md rounded-xl border border-slate-200 dark:border-slate-700 shadow-xl p-3.5 z-30">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-sm text-slate-900 dark:text-white">{selectedBooker.name}</h3>
                    <p className="text-[11px] text-slate-500">
                      Session started: {selectedBooker.session?.started_at || 'No active session'}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => { setSelectedBookerId(null); setFollowBooker(false); }}
                    className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <XMarkIcon className="w-4 h-4" />
                  </button>
                </div>

                <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80">
                    <div className="text-[10px] text-slate-500">Status</div>
                    <div className="font-semibold capitalize">{selectedBooker.tracking_status}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80">
                    <div className="text-[10px] text-slate-500">GPS Accuracy</div>
                    <div className="font-semibold">
                      {selectedBooker.session?.accuracy != null ? `${Math.round(selectedBooker.session.accuracy)} m` : '—'}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80">
                    <div className="text-[10px] text-slate-500">Last Update</div>
                    <div className="font-semibold">{formatTimeAgo(selectedBooker.session?.last_location_at)}</div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80">
                    <div className="text-[10px] text-slate-500">Orders Today</div>
                    <div className="font-semibold">
                      {selectedBooker.today?.orders_count || 0} ({formatCurrency(selectedBooker.today?.orders_total || 0)})
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <label className="inline-flex items-center gap-1.5 text-xs font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={followBooker}
                      onChange={(e) => setFollowBooker(e.target.checked)}
                      className="rounded"
                      style={{ accentColor: 'var(--color-brand-primary)' }}
                    />
                    <EyeIcon className="w-4 h-4" style={{ color: 'var(--color-brand-primary)' }} />
                    Follow Booker
                  </label>
                  <span className="text-[11px] text-slate-500">
                    {selectedBooker.today?.shops_visited || 0} shops visited
                  </span>
                </div>
              </div>
            )}

            {/* Selected Shop Floating Panel */}
            {selectedShop && (
              <div className="mt-3 lg:mt-0 lg:absolute lg:top-4 lg:left-4 lg:w-80 bg-white/95 dark:bg-slate-900/95 backdrop-blur-md rounded-xl border border-slate-200 dark:border-slate-700 shadow-xl p-3.5 z-30">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="font-bold text-sm text-slate-900 dark:text-white">{selectedShop.name}</h3>
                    <p className="text-[11px] text-slate-500">{selectedShop.address || 'No address'}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedShop(null)}
                    className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <XMarkIcon className="w-4 h-4" />
                  </button>
                </div>
                <div className="mt-2 space-y-1 text-xs">
                  <div>Area: <span className="font-semibold">{selectedShop.area_name || 'Unassigned'}</span></div>
                  <div>Coords: <span className="font-mono text-[11px]">{selectedShop.latitude}, {selectedShop.longitude}</span></div>
                  <div className="flex items-center gap-1">
                    {selectedShop.location_verified ? (
                      <span className="inline-flex items-center gap-1 text-emerald-600 font-semibold">
                        <CheckCircleIcon className="w-4 h-4" /> Verified Location
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-amber-600 font-semibold">
                        <ExclamationTriangleIcon className="w-4 h-4" /> Unverified Location
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}
          </GlassCard>
        </div>
      </div>
    </div>
  );
}
