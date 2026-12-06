import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import {
  BuildingStorefrontIcon,
  PlusIcon,
  MagnifyingGlassIcon,
  CheckCircleIcon,
  ExclamationTriangleIcon,
  SparklesIcon,
} from '@heroicons/react/24/outline';
import { GlassCard, GlassBtn, GlassInput } from '@/components/Glass.jsx';
import FieldMap from '@/components/FieldForce/FieldMap.jsx';
import FieldSelect from '@/components/FieldForce/FieldSelect.jsx';

export default function ShopLocations() {
  const [shops, setShops] = useState([]);
  const [counts, setCounts] = useState({});
  const [territories, setTerritories] = useState([]);
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [includeCustomers, setIncludeCustomers] = useState(false);
  const [selectedShop, setSelectedShop] = useState(null);
  const [addingNew, setAddingNew] = useState(false);

  // Pin / form state
  const [pin, setPin] = useState(null); // { lat, lng }
  const [formName, setFormName] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formAddress, setFormAddress] = useState('');
  const [formAreaId, setFormAreaId] = useState('');
  const [formVerified, setFormVerified] = useState(true);
  const [saving, setSaving] = useState(false);
  const [focusBounds, setFocusBounds] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [sRes, tRes, cfgRes] = await Promise.all([
        axios.get('/api/field-force/shops', {
          params: { search, filter, include_customers: includeCustomers ? '1' : '0' },
        }),
        axios.get('/api/field-force/territories'),
        axios.get('/api/field-force/settings'),
      ]);
      setShops(sRes.data?.data || []);
      setCounts(sRes.data?.counts || {});
      setTerritories(tRes.data?.data || []);
      setSettings(cfgRes.data?.data || null);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load shop locations.');
    } finally {
      setLoading(false);
    }
  }, [search, filter, includeCustomers]);

  useEffect(() => { load(); }, [load]);

  const handleSelectShop = (s) => {
    setAddingNew(false);
    setSelectedShop(s);
    setFormName(s.name || '');
    setFormPhone(s.phone || '');
    setFormAddress(s.address || '');
    setFormAreaId(s.area_id ? String(s.area_id) : (s.suggested_area ? String(s.suggested_area.id) : ''));
    setFormVerified(s.location_verified);
    if (s.latitude != null && s.longitude != null) {
      setPin({ lat: s.latitude, lng: s.longitude });
      setFocusBounds({ lat: s.latitude, lng: s.longitude, zoom: 16 });
    } else {
      setPin(null);
    }
  };

  const startAddNew = () => {
    setSelectedShop(null);
    setAddingNew(true);
    setFormName('');
    setFormPhone('');
    setFormAddress('');
    setFormAreaId('');
    setFormVerified(true);
    setPin(null);
    toast('Click anywhere on the map to place the new shop marker.', { icon: '📍' });
  };

  const handleMapClick = ({ lat, lng }) => {
    if (addingNew || selectedShop) {
      setPin({ lat, lng });
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!pin) return toast.error('Click on the map to set the shop location.');
    setSaving(true);
    try {
      if (addingNew) {
        if (!formName.trim()) {
          setSaving(false);
          return toast.error('Shop name is required.');
        }
        const res = await axios.post('/api/field-force/shops', {
          name: formName.trim(),
          phone: formPhone.trim() || null,
          address: formAddress.trim() || null,
          latitude: pin.lat,
          longitude: pin.lng,
          area_id: formAreaId ? Number(formAreaId) : null,
          location_verified: formVerified,
          location_source: 'manual_map',
        });
        if (res.data?.data?.conflict_areas?.length > 1) {
          toast('Shop saved, but coordinates fall inside multiple overlapping territories. Please assign one manually.', { icon: '⚠️' });
        } else {
          toast.success('New shop saved to customers.');
        }
        setAddingNew(false);
      } else if (selectedShop) {
        const res = await axios.put(`/api/field-force/shops/${selectedShop.id}/location`, {
          latitude: pin.lat,
          longitude: pin.lng,
          address: formAddress.trim() || null,
          area_id: formAreaId ? Number(formAreaId) : null,
          location_verified: formVerified,
          location_source: 'manual_map',
        });
        if (res.data?.data?.has_overlap_conflict) {
          toast('Location saved. Note: coordinates overlap multiple territories.', { icon: '⚠️' });
        } else {
          toast.success('Shop location updated.');
        }
        setSelectedShop(null);
      }
      setPin(null);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to save shop location.');
    } finally {
      setSaving(false);
    }
  };

  const handleAutoMatch = async () => {
    try {
      const res = await axios.post('/api/field-force/shops/auto-match', { apply: true });
      toast.success(`Auto-matched ${res.data.applied_count} unassigned shops (${res.data.conflict_count} conflicts flagged).`);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Auto-match failed.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <BuildingStorefrontIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
            Shop Locations
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Geolocate existing customers/shops, verify coordinates, and detect territory overlaps
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <GlassBtn onClick={handleAutoMatch} className="text-xs flex items-center gap-1.5">
            <SparklesIcon className="w-4 h-4" style={{ color: 'var(--color-brand-primary)' }} />
            Auto-Match Areas
          </GlassBtn>
          <GlassBtn variant="primary" onClick={startAddNew} className="text-xs flex items-center gap-1.5">
            <PlusIcon className="w-4 h-4" />
            Add Shop on Map
          </GlassBtn>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left List / Editor */}
        <GlassCard className="lg:col-span-4 p-3 flex flex-col max-h-[680px]">
          <div className="grid grid-cols-3 gap-1.5 mb-2.5">
            {[
              { key: 'all', label: `All (${counts.total || 0})` },
              { key: 'missing_coords', label: `No GPS (${counts.missing_coords || 0})` },
              { key: 'unverified', label: `Unverified (${counts.unverified || 0})` },
              { key: 'unassigned', label: `No Area (${counts.unassigned || 0})` },
              { key: 'conflict', label: 'Conflicts' },
            ].map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setFilter(f.key)}
                style={
                  filter === f.key
                    ? { backgroundColor: 'var(--color-brand-primary)' }
                    : undefined
                }
                className={`px-2 py-1 rounded-lg text-[11px] font-semibold ${
                  filter === f.key
                    ? 'text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="relative mb-2">
            <MagnifyingGlassIcon className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
            <GlassInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search approved shop..."
              className="!pl-9 !py-1.5 text-xs w-full"
            />
          </div>

          <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300 mb-3 cursor-pointer">
            <input
              type="checkbox"
              checked={includeCustomers}
              onChange={(e) => setIncludeCustomers(e.target.checked)}
              className="rounded"
            />
            Include unapproved / regular customers
          </label>

          {(addingNew || selectedShop) && (
            <form
              onSubmit={handleSave}
              style={{ borderColor: 'var(--color-border-selected)', backgroundColor: 'var(--color-brand-primary-soft)' }}
              className="mb-3 p-3 rounded-xl border space-y-2.5"
            >
              <div className="font-bold text-xs" style={{ color: 'var(--color-brand-primary)' }}>
                {addingNew ? 'New Shop on Map' : `Edit Location: ${selectedShop.name}`}
              </div>
              {addingNew && (
                <>
                  <GlassInput value={formName} onChange={(e) => setFormName(e.target.value)} placeholder="Shop Name *" className="w-full !py-1.5 text-xs" />
                  <GlassInput value={formPhone} onChange={(e) => setFormPhone(e.target.value)} placeholder="Phone" className="w-full !py-1.5 text-xs" />
                </>
              )}
              <GlassInput value={formAddress} onChange={(e) => setFormAddress(e.target.value)} placeholder="Address" className="w-full !py-1.5 text-xs" />

              <FieldSelect
                value={formAreaId}
                onChange={(val) => setFormAreaId(val || '')}
                options={[
                  { value: '', label: '-- Unassigned Territory --' },
                  ...territories.map((t) => ({ value: String(t.id), label: t.name })),
                ]}
                placeholder="Select Territory..."
              />

              {selectedShop?.has_overlap_conflict && (
                <div className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-500/10 p-2 rounded-lg">
                  Overlaps: {selectedShop.matched_areas.map((m) => m.name).join(', ')}
                </div>
              )}

              <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300">
                {pin ? `Lat: ${pin.lat}, Lng: ${pin.lng} (drag red pin to adjust)` : 'Click map to place pin'}
              </div>

              <label className="inline-flex items-center gap-2 text-xs">
                <input type="checkbox" checked={formVerified} onChange={(e) => setFormVerified(e.target.checked)} className="rounded" />
                Mark location as verified
              </label>

              <div className="flex gap-2">
                <GlassBtn type="submit" variant="primary" disabled={saving} className="flex-1 text-xs">
                  {saving ? 'Saving...' : 'Save'}
                </GlassBtn>
                <GlassBtn type="button" onClick={() => { setAddingNew(false); setSelectedShop(null); setPin(null); }} className="text-xs">
                  Cancel
                </GlassBtn>
              </div>
            </form>
          )}

          <div className="flex-1 overflow-y-auto space-y-1.5 pr-1">
            {loading ? (
              <div className="text-xs text-slate-500 py-8 text-center">Loading shops...</div>
            ) : shops.length === 0 ? (
              <div className="text-xs text-slate-500 py-8 text-center">No shops found.</div>
            ) : (
              shops.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => handleSelectShop(s)}
                  style={
                    selectedShop?.id === s.id
                      ? { borderColor: 'var(--color-border-selected)', backgroundColor: 'var(--color-brand-primary-soft)' }
                      : undefined
                  }
                  className={`w-full text-left p-2.5 rounded-xl border transition ${
                    selectedShop?.id === s.id
                      ? ''
                      : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-xs text-slate-900 dark:text-white truncate">{s.name}</span>
                    {s.latitude == null ? (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-600">No GPS</span>
                    ) : s.location_verified ? (
                      <CheckCircleIcon className="w-4 h-4 text-emerald-600 shrink-0" />
                    ) : (
                      <ExclamationTriangleIcon className="w-4 h-4 text-amber-500 shrink-0" />
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate mt-0.5">
                    {s.area_name || 'Unassigned'}
                    {s.assigned_booker_name ? ` · ${s.assigned_booker_name}` : ''}
                    {s.has_overlap_conflict ? ' · Overlap Conflict' : ''}
                  </div>
                </button>
              ))
            )}
          </div>
        </GlassCard>

        {/* Map */}
        <GlassCard className="lg:col-span-8 p-2">
          <FieldMap
            className="w-full h-[640px] rounded-xl overflow-hidden"
            settings={settings}
            territories={territories}
            shops={shops.filter((s) => s.latitude != null && s.longitude != null)}
            selectedShopId={selectedShop?.id}
            showTerritories={true}
            showShops={true}
            showBookers={false}
            shopPcPin={settings ? { lat: settings.default_center_lat, lng: settings.default_center_lng, label: 'Shop PC' } : null}
            showShopPc={true}
            draggablePin={pin}
            onDraggablePinChange={setPin}
            onMapClick={handleMapClick}
            onSelectShop={handleSelectShop}
            focusBounds={focusBounds}
          />
        </GlassCard>
      </div>
    </div>
  );
}
