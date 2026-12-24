import React, { useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { IconSettings as Cog6ToothIcon, IconCheck as CheckIcon, IconMapPin as MapPinIcon } from "@tabler/icons-react";
import { GlassCard, GlassBtn, GlassInput } from '@/components/Glass.jsx';
import { MAP_STYLES } from '@/config/mapConfig.js';
import FieldSelect from '@/components/FieldForce/FieldSelect.jsx';

export default function TrackingSettings() {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    axios.get('/api/field-force/settings')
      .then((res) => setForm(res.data?.data))
      .catch(() => toast.error('Failed to load tracking settings.'));
  }, []);

  const handleStyleSelect = (key) => {
    const preset = MAP_STYLES[key];
    if (!preset) return;
    setForm((prev) => ({
      ...prev,
      map_style_key: preset.key,
      map_style_url: preset.url,
    }));
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await axios.put('/api/field-force/settings', form);
      setForm(res.data?.data);
      toast.success('Tracking & map settings saved.');
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handleUseBrowserLocation = () => {
    if (!navigator.geolocation) {
      toast.error('Browser geolocation is not supported on this device.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setForm((prev) => ({
          ...prev,
          default_center_lat: Number(pos.coords.latitude.toFixed(7)),
          default_center_lng: Number(pos.coords.longitude.toFixed(7)),
        }));
        toast.success('Shop PC coordinates captured from this browser. Click Save Settings to apply.');
      },
      (err) => {
        toast.error(err?.message || 'Could not read current browser location.');
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  };

  if (!form) {
    return <div className="p-6 text-sm text-slate-500">Loading tracking settings...</div>;
  }

  return (
    <div className="space-y-4 max-w-4xl">
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
          <Cog6ToothIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
          Field Force & Map Settings
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Configure tracking thresholds, geofencing, data retention, and OpenFreeMap style defaults
        </p>
      </div>

      <form onSubmit={handleSave} className="space-y-4">
        <GlassCard className="p-4 space-y-4">
          <h2 className="text-sm font-bold">GPS & Session Thresholds</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Live Threshold (seconds)</label>
              <GlassInput
                type="number"
                value={form.live_threshold_sec}
                onChange={(e) => setForm({ ...form, live_threshold_sec: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Delayed Threshold (seconds)</label>
              <GlassInput
                type="number"
                value={form.delayed_threshold_sec}
                onChange={(e) => setForm({ ...form, delayed_threshold_sec: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Offline Threshold (seconds)</label>
              <GlassInput
                type="number"
                value={form.offline_threshold_sec}
                onChange={(e) => setForm({ ...form, offline_threshold_sec: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">GPS Accuracy Warning (meters)</label>
              <GlassInput
                type="number"
                value={form.accuracy_warning_m}
                onChange={(e) => setForm({ ...form, accuracy_warning_m: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Geofence Distance (meters)</label>
              <GlassInput
                type="number"
                value={form.geofence_distance_m}
                onChange={(e) => setForm({ ...form, geofence_distance_m: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Mobile Update Frequency (sec)</label>
              <GlassInput
                type="number"
                value={form.update_frequency_sec}
                onChange={(e) => setForm({ ...form, update_frequency_sec: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Location Retention (days)</label>
              <GlassInput
                type="number"
                value={form.retention_days}
                onChange={(e) => setForm({ ...form, retention_days: Number(e.target.value) })}
                className="w-full"
              />
            </div>
          </div>
        </GlassCard>

        <GlassCard className="p-4 space-y-4">
          <h2 className="text-sm font-bold">MapLibre & OpenFreeMap Configuration</h2>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold mb-1">Map Provider</label>
              <GlassInput
                value={form.map_provider}
                onChange={(e) => setForm({ ...form, map_provider: e.target.value })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Style Preset</label>
              <FieldSelect
                value={form.map_style_key}
                onChange={(val) => handleStyleSelect(val)}
                options={Object.values(MAP_STYLES).map((s) => ({
                  value: s.key,
                  label: s.label,
                }))}
                placeholder="Select Style..."
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Default Zoom</label>
              <GlassInput
                type="number"
                min={1}
                max={20}
                value={form.default_zoom}
                onChange={(e) => setForm({ ...form, default_zoom: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div className="md:col-span-3">
              <label className="block text-xs font-semibold mb-1">Style URL</label>
              <GlassInput
                value={form.map_style_url}
                onChange={(e) => setForm({ ...form, map_style_url: e.target.value })}
                className="w-full font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Shop PC / Default Center Latitude</label>
              <GlassInput
                type="number"
                step="0.000001"
                value={form.default_center_lat}
                onChange={(e) => setForm({ ...form, default_center_lat: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1">Shop PC / Default Center Longitude</label>
              <GlassInput
                type="number"
                step="0.000001"
                value={form.default_center_lng}
                onChange={(e) => setForm({ ...form, default_center_lng: Number(e.target.value) })}
                className="w-full"
              />
            </div>
            <div className="flex items-end">
              <GlassBtn type="button" onClick={handleUseBrowserLocation} className="w-full flex items-center justify-center gap-1.5 text-xs">
                <MapPinIcon className="w-4 h-4" style={{ color: 'var(--color-brand-primary)' }} />
                Use This Shop PC Location
              </GlassBtn>
            </div>
          </div>

          <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 text-xs text-slate-600 dark:text-slate-300">
            Privacy & Session Policy: Tracking is strictly tied to active work sessions started on the mobile device. Off-duty tracking is never enabled.
          </div>

          <div className="flex justify-end">
            <GlassBtn type="submit" variant="primary" disabled={saving} className="flex items-center gap-1.5 text-xs">
              <CheckIcon className="w-4 h-4" />
              {saving ? 'Saving...' : 'Save Settings'}
            </GlassBtn>
          </div>
        </GlassCard>
      </form>
    </div>
  );
}
