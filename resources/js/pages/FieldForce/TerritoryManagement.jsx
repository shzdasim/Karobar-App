import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { IconMap as MapIcon, IconPlus as PlusIcon, IconPencil as PencilSquareIcon, IconTrash as TrashIcon, IconCheck as CheckIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import { GlassCard, GlassBtn, GlassInput } from '@/components/Glass.jsx';
import FieldMap from '@/components/FieldForce/FieldMap.jsx';
import { validatePolygonFeature } from '@/utils/geoValidation.js';

const PRESET_COLORS = ['#0F766E', '#2563EB', '#7C3AED', '#DB2777', '#D97706', '#16A34A', '#DC2626'];

export default function TerritoryManagement() {
  const [territories, setTerritories] = useState([]);
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);

  // Form / Draw state
  const [editingMode, setEditingMode] = useState(null); // null | 'create' | 'edit'
  const [drawMode, setDrawMode] = useState('polygon'); // 'polygon' | 'select'
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState('#0F766E');
  const [isActive, setIsActive] = useState(true);
  const [drawnFeature, setDrawnFeature] = useState(null);
  const [initialDrawGeoJson, setInitialDrawGeoJson] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [tRes, sRes] = await Promise.all([
        axios.get('/api/field-force/territories'),
        axios.get('/api/field-force/settings'),
      ]);
      setTerritories(tRes.data?.data || []);
      setSettings(sRes.data?.data || null);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load territories.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const startCreate = () => {
    setSelected(null);
    setEditingMode('create');
    setDrawMode('polygon');
    setName('');
    setCode('');
    setDescription('');
    setColor('#0F766E');
    setIsActive(true);
    setDrawnFeature(null);
    setInitialDrawGeoJson(null);
  };

  const startEdit = (t) => {
    setSelected(t);
    setEditingMode('edit');
    setDrawMode('select');
    setName(t.name || '');
    setCode(t.code || '');
    setDescription(t.description || '');
    setColor(t.color || '#0F766E');
    setIsActive(t.is_active !== false);
    setDrawnFeature(t.boundary_geojson || null);
    setInitialDrawGeoJson(t.boundary_geojson || null);
  };

  const cancelEdit = () => {
    setEditingMode(null);
    setDrawnFeature(null);
    setInitialDrawGeoJson(null);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (!name.trim()) return toast.error('Territory name is required.');
    if (drawnFeature) {
      const check = validatePolygonFeature(drawnFeature);
      if (!check.valid) return toast.error(check.error);
    }
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        code: code.trim() || null,
        description: description.trim() || null,
        color,
        is_active: isActive,
        boundary_geojson: drawnFeature || null,
      };
      if (editingMode === 'create') {
        await axios.post('/api/field-force/territories', payload);
        toast.success('Territory created.');
      } else if (editingMode === 'edit' && selected) {
        await axios.put(`/api/field-force/territories/${selected.id}`, payload);
        toast.success('Territory updated.');
      }
      cancelEdit();
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to save territory.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (t) => {
    if (!window.confirm(`Delete territory "${t.name}"? Assigned shops will be unassigned but never deleted.`)) return;
    try {
      await axios.delete(`/api/field-force/territories/${t.id}`);
      toast.success('Territory deleted.');
      if (selected?.id === t.id) cancelEdit();
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to delete territory.');
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <MapIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
            Territory Management
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Draw, edit, and manage WGS84 GeoJSON sales territories
          </p>
        </div>
        {!editingMode && (
          <GlassBtn variant="primary" onClick={startCreate} className="flex items-center gap-1.5 text-xs">
            <PlusIcon className="w-4 h-4" />
            New Territory
          </GlassBtn>
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left panel: list or editor */}
        <GlassCard className="lg:col-span-4 p-4 space-y-3 max-h-[680px] overflow-y-auto">
          {editingMode ? (
            <form onSubmit={handleSave} className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-bold text-sm text-slate-900 dark:text-white">
                  {editingMode === 'create' ? 'Create Territory' : `Edit: ${selected?.name}`}
                </h2>
                <button type="button" onClick={cancelEdit} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800">
                  <XMarkIcon className="w-4 h-4" />
                </button>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Territory Name *</label>
                <GlassInput value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Gulberg Zone A" className="w-full" />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Unique Code</label>
                <GlassInput value={code} onChange={(e) => setCode(e.target.value)} placeholder="e.g. GLB-A" className="w-full uppercase" />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Description</label>
                <textarea
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={2}
                  className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs"
                  placeholder="Optional boundary notes..."
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1">Map Color</label>
                <div className="flex items-center gap-2">
                  {PRESET_COLORS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColor(c)}
                      className={`w-6 h-6 rounded-full border-2 ${color === c ? 'border-slate-900 dark:border-white scale-110' : 'border-transparent'}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs font-semibold cursor-pointer">
                <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} className="rounded" />
                Active Territory
              </label>

              <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="text-xs font-semibold">Polygon Drawing Tools</div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setDrawMode('polygon')}
                    style={
                      drawMode === 'polygon'
                        ? { backgroundColor: 'var(--color-brand-primary)', borderColor: 'var(--color-brand-primary)' }
                        : undefined
                    }
                    className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold border ${
                      drawMode === 'polygon'
                        ? 'text-white'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    Draw Polygon
                  </button>
                  <button
                    type="button"
                    onClick={() => setDrawMode('select')}
                    style={
                      drawMode === 'select'
                        ? { backgroundColor: 'var(--color-brand-primary)', borderColor: 'var(--color-brand-primary)' }
                        : undefined
                    }
                    className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold border ${
                      drawMode === 'select'
                        ? 'text-white'
                        : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    Edit / Move Points
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  {drawMode === 'polygon'
                    ? 'Click on the map to add boundary points; click the first point or double-click to close.'
                    : 'Click a polygon to drag vertices, add midpoints, or delete points.'}
                </p>
                <div className="text-[11px] font-medium" style={{ color: 'var(--color-brand-primary)' }}>
                  {drawnFeature ? 'Polygon boundary captured (ready to save).' : 'No polygon drawn yet.'}
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <GlassBtn type="submit" variant="primary" disabled={saving} className="flex-1 flex items-center justify-center gap-1 text-xs">
                  <CheckIcon className="w-4 h-4" />
                  {saving ? 'Saving...' : 'Save Territory'}
                </GlassBtn>
                <GlassBtn type="button" onClick={cancelEdit} className="text-xs">
                  Cancel
                </GlassBtn>
              </div>
            </form>
          ) : (
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider">
                Saved Territories ({territories.length})
              </div>
              {loading ? (
                <div className="text-xs text-slate-500 py-6 text-center">Loading territories...</div>
              ) : territories.length === 0 ? (
                <div className="text-xs text-slate-500 py-6 text-center">No territories created yet.</div>
              ) : (
                territories.map((t) => (
                  <div
                    key={t.id}
                    style={
                      selected?.id === t.id
                        ? { borderColor: 'var(--color-border-selected)', backgroundColor: 'var(--color-brand-primary-soft)' }
                        : undefined
                    }
                    className={`p-3 rounded-xl border transition ${
                      selected?.id === t.id
                        ? ''
                        : 'border-slate-200 dark:border-slate-700'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="w-3 h-3 rounded-full shrink-0" style={{ backgroundColor: t.color || '#0F766E' }} />
                        <div className="min-w-0">
                          <div className="font-semibold text-sm text-slate-900 dark:text-white truncate">{t.name}</div>
                          <div className="text-[11px] text-slate-500">
                            {t.code || 'No code'} · {t.shop_count} shops · {t.assigned_bookers?.length || 0} bookers
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => startEdit(t)}
                          className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                          title="Edit territory"
                        >
                          <PencilSquareIcon className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(t)}
                          className="p-1.5 rounded-lg hover:bg-red-500/10 text-red-600"
                          title="Delete territory"
                        >
                          <TrashIcon className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between text-[10px] text-slate-400">
                      <span>{t.boundary_geojson ? 'GeoJSON boundary saved' : 'No boundary polygon'}</span>
                      <span>{t.is_active ? 'Active' : 'Inactive'}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </GlassCard>

        {/* Right panel: Map */}
        <GlassCard className="lg:col-span-8 p-2">
          <FieldMap
            className="w-full h-[640px] rounded-xl overflow-hidden"
            settings={settings}
            territories={editingMode === 'edit' ? territories.filter((t) => t.id !== selected?.id) : territories}
            showTerritories={true}
            showShops={false}
            showBookers={false}
            drawEnabled={Boolean(editingMode)}
            drawMode={drawMode}
            initialDrawGeoJson={initialDrawGeoJson}
            onDrawChange={setDrawnFeature}
          />
        </GlassCard>
      </div>
    </div>
  );
}
