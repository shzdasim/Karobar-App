import React, { useCallback, useEffect, useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { DeleteIcon } from "@/components/ActionIcons.jsx";
import { IconUsersGroup as UserGroupIcon, IconPlus as PlusIcon, IconAlertTriangle as ExclamationTriangleIcon, IconCircleCheck as CheckCircleIcon } from "@tabler/icons-react";
import { GlassCard, GlassBtn } from '@/components/Glass.jsx';
import FieldSelect from '@/components/FieldForce/FieldSelect.jsx';

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

export default function BookerAssignments() {
  const [data, setData] = useState({ bookers: [], territories: [], assignments: [], summary: {} });
  const [loading, setLoading] = useState(true);

  const [areaId, setAreaId] = useState('');
  const [bookerUserId, setBookerUserId] = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [bookingDays, setBookingDays] = useState(['mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await axios.get('/api/field-force/assignments');
      setData(res.data);
    } catch (e) {
      toast.error(e?.response?.data?.message || 'Failed to load assignments.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const toggleDay = (d) => {
    setBookingDays((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));
  };

  const handleAssign = async (e) => {
    e.preventDefault();
    if (!areaId || !bookerUserId) return toast.error('Select both territory and booker.');
    setSaving(true);
    try {
      await axios.post('/api/field-force/assignments', {
        area_id: Number(areaId),
        booker_user_id: Number(bookerUserId),
        effective_from: effectiveFrom || null,
        effective_to: effectiveTo || null,
        booking_days: bookingDays,
        is_active: true,
      });
      toast.success('Territory assigned to booker.');
      setAreaId('');
      setBookerUserId('');
      setEffectiveFrom('');
      setEffectiveTo('');
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to create assignment.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (a) => {
    try {
      await axios.put(`/api/field-force/assignments/${a.id}`, { is_active: !a.is_active });
      toast.success(a.is_active ? 'Assignment deactivated.' : 'Assignment activated.');
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to update assignment.');
    }
  };

  const handleRemove = async (a) => {
    if (!window.confirm(`Remove ${a.booker_name} from ${a.area_name}?`)) return;
    try {
      await axios.delete(`/api/field-force/assignments/${a.id}`);
      toast.success('Assignment removed.');
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to remove assignment.');
    }
  };

  const summary = data.summary || {};

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
          <UserGroupIcon className="w-6 h-6" style={{ color: 'var(--color-brand-primary)' }} />
          Booker Territory Assignments
        </h1>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Assign territories to order bookers with effective dates and active status
        </p>
      </div>

      {/* Summary Alerts */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <GlassCard className="p-3.5">
          <div className="text-xs font-semibold text-slate-500">Unassigned Territories</div>
          <div className="text-2xl font-bold mt-1 text-amber-600">{summary.unassigned_territories?.length || 0}</div>
          <div className="text-[11px] text-slate-500 truncate mt-1">
            {(summary.unassigned_territories || []).map((t) => t.name).join(', ') || 'All territories covered'}
          </div>
        </GlassCard>
        <GlassCard className="p-3.5">
          <div className="text-xs font-semibold text-slate-500">Unassigned Bookers</div>
          <div className="text-2xl font-bold mt-1 text-slate-800 dark:text-white">{summary.unassigned_bookers?.length || 0}</div>
          <div className="text-[11px] text-slate-500 truncate mt-1">
            {(summary.unassigned_bookers || []).map((b) => b.name).join(', ') || 'All bookers assigned'}
          </div>
        </GlassCard>
        <GlassCard className="p-3.5">
          <div className="text-xs font-semibold text-slate-500">Multi-Booker Territories</div>
          <div className="text-2xl font-bold mt-1" style={{ color: 'var(--color-brand-primary)' }}>{summary.multi_booker_territories?.length || 0}</div>
          <div className="text-[11px] text-slate-500 truncate mt-1">
            {(summary.multi_booker_territories || []).map((t) => t.name).join(', ') || 'None'}
          </div>
        </GlassCard>
      </div>

      {/* New Assignment Form */}
      <GlassCard className="p-4">
        <h2 className="text-sm font-bold mb-3">Assign Territory to Booker</h2>
        <form onSubmit={handleAssign} className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
          <div className="md:col-span-2">
            <label className="block text-xs font-semibold mb-1">Territory</label>
            <FieldSelect
              value={areaId}
              onChange={(val) => setAreaId(val || '')}
              options={(data.territories || []).map((t) => ({
                value: String(t.id),
                label: `${t.name} (${t.shop_count} shops)`,
              }))}
              placeholder="Select Territory..."
              isClearable
            />
          </div>
          <div className="md:col-span-2">
            <label className="block text-xs font-semibold mb-1">Order Booker</label>
            <FieldSelect
              value={bookerUserId}
              onChange={(val) => setBookerUserId(val || '')}
              options={(data.bookers || []).map((b) => ({
                value: String(b.id),
                label: b.name,
              }))}
              placeholder="Select Booker..."
              isClearable
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Effective From</label>
            <input
              type="date"
              value={effectiveFrom}
              onChange={(e) => setEffectiveFrom(e.target.value)}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1">Effective To</label>
            <input
              type="date"
              value={effectiveTo}
              onChange={(e) => setEffectiveTo(e.target.value)}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-2 text-xs"
            />
          </div>
          <div className="md:col-span-4 flex flex-wrap gap-1.5 items-center">
            <span className="text-xs font-semibold mr-1">Booking Days:</span>
            {WEEKDAYS.map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => toggleDay(d)}
                style={
                  bookingDays.includes(d)
                    ? { backgroundColor: 'var(--color-brand-primary)' }
                    : undefined
                }
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold uppercase ${
                  bookingDays.includes(d)
                    ? 'text-white'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                }`}
              >
                {d}
              </button>
            ))}
          </div>
          <div className="md:col-span-2 flex justify-end">
            <GlassBtn type="submit" variant="primary" disabled={saving} className="text-xs flex items-center gap-1">
              <PlusIcon className="w-4 h-4" />
              {saving ? 'Assigning...' : 'Assign Territory'}
            </GlassBtn>
          </div>
        </form>
      </GlassCard>

      {/* Assignments Table */}
      <GlassCard className="p-4 overflow-x-auto">
        <table className="index-table w-full text-xs text-left">
          <thead>
            <tr className="border-b border-slate-200 dark:border-slate-700 text-slate-500">
              <th className="py-2 pr-3">Territory</th>
              <th className="py-2 pr-3">Booker</th>
              <th className="py-2 pr-3">Booking Days</th>
              <th className="py-2 pr-3">Effective Dates</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
            {loading ? (
              <tr><td colSpan={6} className="py-6 text-center text-slate-500">Loading assignments...</td></tr>
            ) : (data.assignments || []).length === 0 ? (
              <tr><td colSpan={6} className="py-6 text-center text-slate-500">No territory assignments yet.</td></tr>
            ) : (
              data.assignments.map((a) => (
                <tr key={a.id}>
                  <td className="py-2.5 pr-3 font-semibold">
                    <span className="inline-block w-2.5 h-2.5 rounded-full mr-2" style={{ backgroundColor: a.area_color || '#0F766E' }} />
                    {a.area_name}
                  </td>
                  <td className="py-2.5 pr-3">{a.booker_name}</td>
                  <td className="py-2.5 pr-3 uppercase text-[11px] text-slate-500">
                    {(a.booking_days || []).join(', ') || 'All days'}
                  </td>
                  <td className="py-2.5 pr-3 text-slate-500">
                    {a.effective_from || '—'} → {a.effective_to || 'Ongoing'}
                  </td>
                  <td className="py-2.5 pr-3">
                    <button
                      type="button"
                      onClick={() => handleToggleActive(a)}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                        a.is_active
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-500/15 text-slate-500'
                      }`}
                    >
                      {a.is_active ? <CheckCircleIcon className="w-3.5 h-3.5" /> : <ExclamationTriangleIcon className="w-3.5 h-3.5" />}
                      {a.is_active ? 'Active' : 'Inactive'}
                    </button>
                  </td>
                  <td className="py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => handleRemove(a)}
                      className="p-1.5 rounded-lg hover:bg-red-500/10 text-red-600"
                      title="Remove assignment"
                    >
                      <DeleteIcon className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </GlassCard>
    </div>
  );
}
