import React, { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconMap as MapIcon, IconTruck as TruckIcon, IconPlus as PlusIcon, IconTrash as TrashIcon, IconSearch as MagnifyingGlassIcon, IconCheck as CheckIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";

// Routes & Areas — logical areas group shops; one area has one booker in v1
// (booking days live on the area+booker assignment); delivery days + delivery
// assignee live on the area itself. A booker's route = directly assigned shops
// OR shops in areas assigned to them. Deleting an area unassigns its shops
// (never deletes shops); removing an area's booker drops those shops from
// that booker's route unless they are directly assigned to them.
const WEEKDAYS = [
  { id: "mon", label: "Mon" },
  { id: "tue", label: "Tue" },
  { id: "wed", label: "Wed" },
  { id: "thu", label: "Thu" },
  { id: "fri", label: "Fri" },
  { id: "sat", label: "Sat" },
  { id: "sun", label: "Sun" },
];

function DayPicker({ value, onChange, disabled }) {
  const days = value || [];
  const toggle = (id) => {
    if (disabled) return;
    onChange(days.includes(id) ? days.filter((d) => d !== id) : [...days, id]);
  };
  return (
    <div className="flex flex-wrap gap-1.5">
      {WEEKDAYS.map((d) => (
        <button
          key={d.id}
          type="button"
          disabled={disabled}
          onClick={() => toggle(d.id)}
          className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition ${
            days.includes(d.id)
              ? "bg-blue-500/15 text-blue-700 dark:text-blue-300 border-blue-500/30"
              : "text-gray-500 dark:text-slate-400 border-transparent hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          {d.label}
        </button>
      ))}
    </div>
  );
}

export default function BookerRoutes() {
  const { loading: permsLoading, has } = usePermissions();
  const canManage = !permsLoading && (has("booker.routes.manage") || has("booker.manage"));
  const canView = !permsLoading && (has("booker.routes.view") || has("booker.routes.manage") || has("booker.manage"));

  const [areas, setAreas] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [bookers, setBookers] = useState([]);

  // create area
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [creating, setCreating] = useState(false);

  // edit area
  const [editName, setEditName] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  // shops
  const [shopSearch, setShopSearch] = useState("");
  const [shopResults, setShopResults] = useState([]);
  const [shopSearching, setShopSearching] = useState(false);
  const [checkedShopIds, setCheckedShopIds] = useState([]);
  const [shopConflicts, setShopConflicts] = useState([]);

  // booker + days
  const [bookerId, setBookerId] = useState("");
  const [bookingDays, setBookingDays] = useState([]);
  const [deliveryDays, setDeliveryDays] = useState([]);
  const [deliveryUserId, setDeliveryUserId] = useState("");

  const refreshAreas = useCallback(async () => {
    const res = await axios.get("/api/booker/desk/routes/areas");
    setAreas(res.data?.data || []);
  }, []);

  const loadDetail = useCallback(async (id) => {
    setDetailLoading(true);
    try {
      const res = await axios.get(`/api/booker/desk/routes/areas/${id}`);
      const d = res.data;
      setDetail(d);
      setEditName(d.name || "");
      setEditDesc(d.description || "");
      setCheckedShopIds((d.shops || []).map((s) => Number(s.id)));
      setShopResults((d.shops || []).map((s) => ({ ...s, area_id: d.id, area_name: d.name })));
      setBookerId(d.booker ? String(d.booker.id) : "");
      setBookingDays(d.booking_days || []);
      setDeliveryDays(d.delivery_days || []);
      setDeliveryUserId(d.delivery_user ? String(d.delivery_user.id) : "");
      setShopConflicts([]);
      setConfirmDelete(false);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!canView) { setLoading(false); return; }
    (async () => {
      setLoading(true);
      try {
        const [areasRes, bookersRes] = await Promise.all([
          axios.get("/api/booker/desk/routes/areas"),
          axios.get("/api/booker/bookers", { params: { per_page: 100 } }),
        ]);
        setAreas(areasRes.data?.data || []);
        setBookers(bookersRes.data?.data || []);
      } catch (e) {
        toast.error(e?.response?.data?.message || "Could not load routes.");
      } finally {
        setLoading(false);
      }
    })();
  }, [canView]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  const searchShops = useCallback(async (q) => {
    setShopSearching(true);
    try {
      const res = await axios.get("/api/booker/desk/routes/shops", { params: { search: q, per_page: 25 } });
      setShopResults(res.data?.data || []);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Shop search failed.");
    } finally {
      setShopSearching(false);
    }
  }, []);

  // Debounced shop search; also run once when the detail opens.
  useEffect(() => {
    if (!detail) return;
    const t = setTimeout(() => searchShops(shopSearch), 300);
    return () => clearTimeout(t);
  }, [shopSearch, detail, searchShops]);

  const createArea = async () => {
    if (!newName.trim()) { toast.error("Area name is required."); return; }
    setCreating(true);
    try {
      const res = await axios.post("/api/booker/desk/routes/areas", { name: newName.trim(), description: newDesc.trim() || null });
      toast.success(`Area "${res.data?.name}" created.`);
      setNewName("");
      setNewDesc("");
      await refreshAreas();
      setSelectedId(res.data?.id || null);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not create area.");
    } finally {
      setCreating(false);
    }
  };

  const saveArea = async () => {
    if (!detail || !editName.trim()) { toast.error("Area name is required."); return; }
    try {
      await axios.put(`/api/booker/desk/routes/areas/${detail.id}`, { name: editName.trim(), description: editDesc.trim() || null });
      toast.success("Area saved.");
      await refreshAreas();
      await loadDetail(detail.id);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not save area.");
    }
  };

  const deleteArea = async () => {
    if (!detail) return;
    if (!confirmDelete) { setConfirmDelete(true); return; }
    try {
      const res = await axios.delete(`/api/booker/desk/routes/areas/${detail.id}`);
      toast.success(`Area deleted — ${res.data?.unassigned_shops || 0} shop(s) unassigned.`);
      setSelectedId(null);
      await refreshAreas();
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not delete area.");
    }
  };

  const saveShops = async () => {
    if (!detail) return;
    try {
      const res = await axios.put(`/api/booker/desk/routes/areas/${detail.id}/shops`, { customer_ids: checkedShopIds });
      setShopConflicts(res.data?.conflicts || []);
      if ((res.data?.conflicts || []).length) {
        toast.error(`${res.data.conflicts.length} shop(s) could not be added — see below.`);
      } else {
        toast.success("Shops saved.");
      }
      await refreshAreas();
      await loadDetail(detail.id);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not save shops.");
    }
  };

  const saveBooker = async () => {
    if (!detail) return;
    if (!bookerId) { toast.error("Pick a booker first."); return; }
    try {
      await axios.put(`/api/booker/desk/routes/areas/${detail.id}/booker`, {
        booker_user_id: Number(bookerId),
        booking_days: bookingDays,
      });
      toast.success("Booker and booking days saved.");
      await refreshAreas();
      await loadDetail(detail.id);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not save booker.");
    }
  };

  const removeBooker = async () => {
    if (!detail) return;
    try {
      await axios.delete(`/api/booker/desk/routes/areas/${detail.id}/booker`);
      toast.success("Booker removed from this area.");
      await refreshAreas();
      await loadDetail(detail.id);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not remove booker.");
    }
  };

  const saveDelivery = async () => {
    if (!detail) return;
    try {
      await axios.put(`/api/booker/desk/routes/areas/${detail.id}/delivery`, {
        delivery_days: deliveryDays,
        delivery_user_id: deliveryUserId === "" ? null : Number(deliveryUserId),
      });
      toast.success("Delivery days saved.");
      await refreshAreas();
      await loadDetail(detail.id);
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not save delivery.");
    }
  };

  const toggleShop = (id) => {
    setCheckedShopIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const selected = useMemo(() => areas.find((a) => a.id === selectedId) || null, [areas, selectedId]);

  if (!canView) {
    return <div className="p-6 text-sm text-gray-700">You don&apos;t have permission to view routes.</div>;
  }

  return (
    <div className="w-full max-w-none space-y-5">
      {/* Header */}
      <GlassCard className="p-4 sm:p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-blue-500/15 text-blue-600 dark:text-blue-400">
              <MapIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">
                Routes &amp; Areas
              </h1>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
                Group shops into areas, give each area to one booker with booking days, and set delivery days per area.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <GlassBtn onClick={refreshAreas} disabled={loading}>
              Refresh
            </GlassBtn>
          </div>
        </div>
      </GlassCard>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        {/* Areas list */}
        <GlassCard className="p-4 sm:p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-gray-900 dark:text-white">Areas</h2>
            <span className="text-xs text-gray-500 dark:text-slate-400">{areas.length} total</span>
          </div>

          {canManage && (
            <div className="space-y-2">
              <GlassInput
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="New area name — e.g. Sillanwali"
                className="w-full text-sm"
              />
              <GlassInput
                value={newDesc}
                onChange={(e) => setNewDesc(e.target.value)}
                placeholder="Description (optional)"
                className="w-full text-sm"
              />
              <GlassBtn variant="primary" onClick={createArea} disabled={creating || !newName.trim()} className="w-full justify-center">
                <PlusIcon className="w-4 h-4" /> Create area
              </GlassBtn>
            </div>
          )}

          {loading ? (
            <div className="text-sm text-gray-500 dark:text-slate-400">Loading…</div>
          ) : areas.length === 0 ? (
            <div className="text-sm text-gray-500 dark:text-slate-400">
              No areas yet. Create one, then add shops and a booker to it.
            </div>
          ) : (
            <div className="space-y-2">
              {areas.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  onClick={() => setSelectedId(a.id)}
                  className={`w-full text-left rounded-xl border p-3 transition ${
                    selectedId === a.id
                      ? "border-blue-500/50 bg-blue-500/10"
                      : "border-gray-200 dark:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-gray-900 dark:text-white truncate">{a.name}</span>
                    <span className="text-xs text-gray-500 dark:text-slate-400 shrink-0">
                      {a.shop_count} shop{a.shop_count === 1 ? "" : "s"}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                    {a.booker ? `Booker: ${a.booker.name}` : "No booker yet"}
                    {(a.booking_days || []).length > 0 && ` · ${a.booking_days.join(", ")}`}
                  </div>
                  {(a.delivery_days || []).length > 0 && (
                    <div className="mt-0.5 text-xs text-gray-500 dark:text-slate-400 flex items-center gap-1">
                      <TruckIcon className="w-3.5 h-3.5" />
                      Delivery: {a.delivery_days.join(", ")}
                    </div>
                  )}
                </button>
              ))}
            </div>
          )}
          <p className="text-[11px] text-gray-500 dark:text-slate-400">
            One area has one booker. A shop belongs to at most one area. Deleting an area unassigns its shops — shops are never deleted.
          </p>
        </GlassCard>

        {/* Detail */}
        <div className="lg:col-span-2 space-y-4">
          {!detail ? (
            <GlassCard className="p-8 text-center">
              <MapIcon className="w-8 h-8 mx-auto text-gray-400" />
              <div className="mt-2 text-sm font-semibold text-gray-900 dark:text-white">Pick an area</div>
              <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                Select an area on the left to assign shops, a booker with booking days, and delivery days.
              </p>
            </GlassCard>
          ) : detailLoading ? (
            <GlassCard className="p-8 text-center text-sm text-gray-500 dark:text-slate-400">Loading…</GlassCard>
          ) : (
            <>
              {/* Area name / delete */}
              <GlassCard className="p-4 sm:p-5 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 space-y-2 min-w-0">
                    <GlassInput value={editName} onChange={(e) => setEditName(e.target.value)} disabled={!canManage} className="w-full font-bold text-sm" />
                    <GlassInput value={editDesc} onChange={(e) => setEditDesc(e.target.value)} disabled={!canManage} placeholder="Description (optional)" className="w-full text-sm" />
                  </div>
                  {canManage && (
                    <GlassBtn
                      onClick={deleteArea}
                      className={confirmDelete ? "bg-red-500/15 text-red-700 dark:text-red-300 border border-red-500/30 shrink-0" : "shrink-0"}
                    >
                      <TrashIcon className="w-4 h-4" />
                      {confirmDelete ? "Confirm delete?" : "Delete"}
                    </GlassBtn>
                  )}
                </div>
                {confirmDelete && (
                  <p className="text-xs text-red-600 dark:text-red-400">
                    Deleting unassigns {detail.shop_count} shop(s) from this area and removes its booker. The shops themselves stay.
                  </p>
                )}
                {canManage && (
                  <div>
                    <GlassBtn variant="primary" onClick={saveArea} disabled={!editName.trim()}>
                      <CheckIcon className="w-4 h-4" /> Save area
                    </GlassBtn>
                  </div>
                )}
                {selected && (
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    {selected.shop_count} shop(s) · {selected.booker ? `Booker: ${selected.booker.name}` : "No booker yet"}
                  </p>
                )}
              </GlassCard>

              {/* Shops */}
              <GlassCard className="p-4 sm:p-5 space-y-3">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">Shops in this area</h3>
                <div className="relative max-w-md">
                  <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <GlassInput
                    value={shopSearch}
                    onChange={(e) => setShopSearch(e.target.value)}
                    placeholder="Search shops by name or phone…"
                    className="w-full pl-9 text-sm"
                  />
                </div>
                {shopSearching && <div className="text-xs text-gray-500 dark:text-slate-400">Searching…</div>}
                <div className="max-h-64 overflow-y-auto space-y-1 pr-1">
                  {shopResults.length === 0 && (
                    <div className="text-xs text-gray-500 dark:text-slate-400">
                      No shops found. Shops already in another area show their area below.
                    </div>
                  )}
                  {shopResults.map((s) => {
                    const checked = checkedShopIds.includes(Number(s.id));
                    const inOtherArea = s.area_id && Number(s.area_id) !== Number(detail.id);
                    return (
                      <label
                        key={s.id}
                        className={`flex items-center gap-2.5 rounded-lg border px-3 py-2 cursor-pointer text-sm ${
                          checked ? "border-blue-500/40 bg-blue-500/5" : "border-gray-200 dark:border-slate-700"
                        } ${!canManage ? "opacity-70" : ""}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!canManage}
                          onChange={() => toggleShop(Number(s.id))}
                          className="w-4 h-4 accent-blue-500"
                        />
                        <span className="flex-1 min-w-0">
                          <span className="block font-semibold text-gray-900 dark:text-white truncate">{s.name}</span>
                          <span className="block text-xs text-gray-500 dark:text-slate-400 truncate">
                            {s.phone || "No phone"}{s.address ? ` · ${s.address}` : ""}
                          </span>
                        </span>
                        {inOtherArea && (
                          <span className="text-[11px] text-amber-700 dark:text-amber-300 shrink-0">in {s.area_name}</span>
                        )}
                        {s.route_booker_name && (
                          <span className="text-[11px] text-gray-500 dark:text-slate-400 shrink-0">{s.route_booker_name}</span>
                        )}
                      </label>
                    );
                  })}
                </div>
                {shopConflicts.length > 0 && (
                  <div className="rounded-lg bg-amber-500/10 border border-amber-500/25 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1">
                    <div className="font-bold">Could not add:</div>
                    {shopConflicts.map((c) => (
                      <div key={c.customer_id}>{c.name || `#${c.customer_id}`} — {c.reason}</div>
                    ))}
                  </div>
                )}
                {canManage && (
                  <GlassBtn variant="primary" onClick={saveShops}>
                    <CheckIcon className="w-4 h-4" /> Save shops ({checkedShopIds.length})
                  </GlassBtn>
                )}
              </GlassCard>

              {/* Booker + booking days */}
              <GlassCard className="p-4 sm:p-5 space-y-3">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white">Booker &amp; booking days</h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  The booker visits this area&apos;s shops on these days. The phone shows the route grouped by area.
                </p>
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={bookerId}
                    onChange={(e) => setBookerId(e.target.value)}
                    disabled={!canManage}
                    className="flex-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-gray-900 dark:text-white"
                  >
                    <option value="">— Pick a booker —</option>
                    {bookers.map((b) => (
                      <option key={b.id} value={String(b.id)}>{b.name} ({b.email})</option>
                    ))}
                  </select>
                  {canManage && detail.booker && (
                    <GlassBtn onClick={removeBooker}>Remove booker</GlassBtn>
                  )}
                </div>
                <DayPicker value={bookingDays} onChange={setBookingDays} disabled={!canManage} />
                {canManage && (
                  <GlassBtn variant="primary" onClick={saveBooker} disabled={!bookerId}>
                    <CheckIcon className="w-4 h-4" /> Save booker &amp; days
                  </GlassBtn>
                )}
              </GlassCard>

              {/* Delivery */}
              <GlassCard className="p-4 sm:p-5 space-y-3">
                <h3 className="text-sm font-bold text-gray-900 dark:text-white flex items-center gap-2">
                  <TruckIcon className="w-4 h-4" /> Delivery
                </h3>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Which days deliveries go out to this area, and who delivers them. There is no separate delivery role yet — the assignee can be any user for now.
                </p>
                <DayPicker value={deliveryDays} onChange={setDeliveryDays} disabled={!canManage} />
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={deliveryUserId}
                    onChange={(e) => setDeliveryUserId(e.target.value)}
                    disabled={!canManage}
                    className="flex-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 py-2 text-sm text-gray-900 dark:text-white"
                  >
                    <option value="">— No delivery assignee —</option>
                    {bookers.map((b) => (
                      <option key={b.id} value={String(b.id)}>{b.name} ({b.email})</option>
                    ))}
                  </select>
                  {canManage && (
                    <GlassBtn variant="primary" onClick={saveDelivery}>
                      <CheckIcon className="w-4 h-4" /> Save delivery
                    </GlassBtn>
                  )}
                </div>
              </GlassCard>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
