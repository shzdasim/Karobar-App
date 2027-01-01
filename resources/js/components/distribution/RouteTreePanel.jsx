import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconPlus as PlusIcon, IconPencil as PencilIcon, IconTrash as TrashIcon,
} from "@tabler/icons-react";
import { parsePd2010Paste } from "@/utils/distributionRoutes.js";
import { SUPPLY_DAYS } from "@/utils/distribution.js";

// Towns, Blocks & Zones tree (proposal Module 2): Zone > Block >
// Town > Area, with Unassigned buckets always visible. Zone/block
// add-edit-delete lives here; towns keep their own list below.
// PD2010 AREA>TOWN>BLOCK preview/apply at the bottom: preview writes
// nothing, apply needs the confirm tick and posts no money.
const asList = (d) => (Array.isArray(d) ? d : Array.isArray(d?.data) ? d.data : []);
const errMsg = (err, fb) => {
  const errors = err?.response?.data?.errors;
  if (errors) {
    const first = Object.values(errors).flat().find(Boolean);
    if (first) return String(first);
  }
  return err?.response?.data?.message || fb;
};
const btn = "products-action theme-btn-secondary";
const btnPrimary = "products-action products-action-primary theme-btn-primary";
const inputCls = "g-input w-full py-2 text-sm";

export default function RouteTreePanel({ canManage, onChanged }) {
  const [tree, setTree] = useState(null);
  const [zones, setZones] = useState([]);
  const [editing, setEditing] = useState(null); // {kind,id,form}
  const [paste, setPaste] = useState("");
  const [preview, setPreview] = useState(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [{ data: t }, { data: z }] = await Promise.all([
        axios.get("/api/distribution/routes/tree"),
        axios.get("/api/distribution/zones"),
      ]);
      setTree(t?.data || t);
      setZones(asList(z));
    } catch {
      setTree(null);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const openForm = (kind, row = null) => setEditing({
    kind,
    id: row?.id || null,
    form: {
      name: row?.name || "", code: row?.code || "",
      zone_id: row?.zone_id ?? "", route_days: row?.route_days || "",
      route_sequence: row?.route_sequence ?? "",
      is_active: row ? Number(row.is_active ?? 1) === 1 : true,
    },
  });
  const save = async () => {
    if (!editing || busy) return;
    const { kind, id, form } = editing;
    if (!form.name.trim()) { toast.error(`Write the ${kind} name first.`); return; }
    setBusy(true);
    try {
      const payload = {
        name: form.name.trim(), code: form.code.trim() || null,
        route_days: form.route_days || null,
        route_sequence: form.route_sequence === "" ? null : Number(form.route_sequence),
        is_active: form.is_active,
        ...(kind === "block"
          ? { zone_id: form.zone_id === "" ? null : Number(form.zone_id) } : {}),
      };
      const url = `/api/distribution/${kind === "zone" ? "zones" : "blocks"}`;
      if (id) await axios.put(`${url}/${id}`, payload);
      else await axios.post(url, payload);
      toast.success(`${kind === "zone" ? "Zone" : "Block"} saved`);
      setEditing(null);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(errMsg(err, `Could not save this ${kind}.`));
    } finally { setBusy(false); }
  };
  const remove = async (kind, row) => {
    try {
      await axios.delete(`/api/distribution/${kind === "zone" ? "zones" : "blocks"}/${row.id}`);
      toast.success(`${row.name} deleted`);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(errMsg(err, `Could not delete ${row.name}. Mark inactive instead.`));
    }
  };
  const runPreview = async () => {
    setBusy(true);
    try {
      const rows = parsePd2010Paste(paste);
      const { data } = await axios.post("/api/distribution/routes/pd2010-preview",
        rows.length ? { rows } : {});
      setPreview(data?.data || data);
      setConfirm(false);
    } catch (err) {
      toast.error(errMsg(err, "Could not preview the PD2010 mapping."));
    } finally { setBusy(false); }
  };
  const runApply = async () => {
    if (!confirm) { toast.error("Tick the confirm box after checking the preview."); return; }
    setBusy(true);
    try {
      const rows = parsePd2010Paste(paste);
      const { data } = await axios.post("/api/distribution/routes/pd2010-apply",
        { ...(rows.length ? { rows } : {}), confirm: true });
      const r = data?.data || data;
      toast.success(`Applied: ${r.towns_assigned || 0} town(s), ${r.customers_assigned || 0} customer(s). No money posted.`);
      setPreview(null); setConfirm(false);
      await load();
      onChanged?.();
    } catch (err) {
      toast.error(errMsg(err, "Could not apply the PD2010 mapping."));
    } finally { setBusy(false); }
  };

  const townLine = (t) => (
    <li key={t.id} className="py-0.5">
      <span className="font-medium">{t.name}</span>
      <span className="text-gray-500 dark:text-slate-400">
        {" "}· {t.customers_count} customer(s)
        {t.areas?.length ? ` · areas: ${t.areas.map((a) => a.name).join(", ")}` : ""}
      </span>
    </li>
  );
  const masterButtons = (kind, row) => canManage && (
    <span className="inline-flex gap-1 ml-2 align-middle">
      <button type="button" className="rounded border border-gray-300 dark:border-slate-600 p-1 cursor-pointer"
        title={`Edit ${row.name}`} aria-label={`Edit ${row.name}`}
        onClick={() => openForm(kind, row)}><PencilIcon className="w-3.5 h-3.5" /></button>
      <button type="button" className="rounded border border-gray-300 dark:border-slate-600 p-1 text-red-600 cursor-pointer"
        title={`Delete ${row.name}`} aria-label={`Delete ${row.name}`}
        onClick={() => remove(kind, row)}><TrashIcon className="w-3.5 h-3.5" /></button>
    </span>
  );
  const blockNode = (b) => (
    <li key={b.id} className="py-1">
      <span className="font-semibold">Block: {b.name}</span>
      {b.route_days && <span className="text-gray-500 dark:text-slate-400"> · {b.route_days}</span>}
      {Number(b.is_active ?? 1) === 0 && <span className="text-red-600"> · inactive</span>}
      {masterButtons("block", b)}
      {b.towns?.length
        ? <ul className="ml-5 list-disc">{b.towns.map(townLine)}</ul>
        : <span className="text-gray-500 dark:text-slate-400"> · no towns yet</span>}
    </li>
  );

  return (
    <section data-route-tree className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">Zone › Block › Town › Area</h2>
          <p className="text-sm text-gray-600 dark:text-slate-300">
            Every level is optional. Unassigned towns/customers stay visible and are never dropped from totals.
          </p>
        </div>
        {canManage && (
          <div className="flex gap-2">
            <button type="button" className={btn} onClick={() => openForm("zone")}>
              <PlusIcon className="w-4 h-4" /> Add Zone
            </button>
            <button type="button" className={btn} onClick={() => openForm("block")}>
              <PlusIcon className="w-4 h-4" /> Add Block
            </button>
          </div>
        )}
      </div>

      {editing && (
        <div className="rounded-[5px] border-2 border-[#0e7490] p-3 space-y-3"
          onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}>
          <h3 className="text-sm font-bold">
            {editing.id ? "Edit" : "Add"} {editing.kind === "zone" ? "Zone" : "Block"}
          </h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <label className="block space-y-1 text-sm font-semibold">
              {editing.kind === "zone" ? "Zone" : "Block"} Name *
              <input autoFocus className={inputCls} value={editing.form.name}
                onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, name: e.target.value } }))}
                placeholder={editing.kind === "zone" ? "e.g. North Zone" : "e.g. Block A"} />
            </label>
            <label className="block space-y-1 text-sm font-semibold">
              Short Code (optional)
              <input className={inputCls} value={editing.form.code}
                onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, code: e.target.value } }))} />
            </label>
            {editing.kind === "block" && (
              <label className="block space-y-1 text-sm font-semibold">
                Zone (optional)
                <select className={inputCls} value={editing.form.zone_id}
                  onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, zone_id: e.target.value } }))}>
                  <option value="">No zone (unassigned)</option>
                  {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                </select>
              </label>
            )}
            <label className="block space-y-1 text-sm font-semibold">
              Route Days (optional)
              <select className={inputCls} value={editing.form.route_days}
                onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, route_days: e.target.value } }))}>
                <option value="">Not set</option>
                {SUPPLY_DAYS.map((d) => <option key={d} value={d}>{d}</option>)}
                {editing.form.route_days && !SUPPLY_DAYS.includes(editing.form.route_days) && (
                  <option value={editing.form.route_days}>{editing.form.route_days}</option>
                )}
              </select>
            </label>
            <label className="block space-y-1 text-sm font-semibold">
              Route Sequence (optional)
              <input type="number" min="0" className={inputCls} value={editing.form.route_sequence}
                onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, route_sequence: e.target.value } }))}
                placeholder="1, 2, 3…" />
            </label>
            <label className="flex items-center gap-2 text-sm font-semibold pt-6">
              <input type="checkbox" className="h-5 w-5 accent-[#0e7490]"
                checked={editing.form.is_active}
                onChange={(e) => setEditing((p) => ({ ...p, form: { ...p.form, is_active: e.target.checked } }))} />
              Active
            </label>
          </div>
          <div className="flex gap-2">
            <button type="button" className={btnPrimary} disabled={busy} onClick={save}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className={btn} onClick={() => setEditing(null)}>Cancel (Esc)</button>
          </div>
        </div>
      )}

      {!tree && <p className="text-sm text-gray-500 dark:text-slate-400">Loading route tree…</p>}
      {tree && (
        <div className="text-sm text-gray-800 dark:text-slate-100 space-y-2">
          {(tree.zones || []).map((z) => (
            <div key={z.id}>
              <p>
                <span className="font-bold">Zone: {z.name}</span>
                {z.route_days && <span className="text-gray-500 dark:text-slate-400"> · {z.route_days}</span>}
                {Number(z.is_active ?? 1) === 0 && <span className="text-red-600"> · inactive</span>}
                {masterButtons("zone", z)}
              </p>
              <ul className="ml-5">
                {(z.blocks || []).map(blockNode)}
                {(z.towns_without_block || []).map(townLine)}
                {!(z.blocks || []).length && !(z.towns_without_block || []).length && (
                  <li className="text-gray-500 dark:text-slate-400">No blocks or towns yet.</li>
                )}
              </ul>
            </div>
          ))}
          {(tree.blocks_without_zone || []).length > 0 && (
            <div>
              <p className="font-bold">Blocks without a zone</p>
              <ul className="ml-5">{tree.blocks_without_zone.map(blockNode)}</ul>
            </div>
          )}
          <div>
            <p className="font-bold">Unassigned towns</p>
            {(tree.towns_unassigned || []).length
              ? <ul className="ml-5 list-disc">{tree.towns_unassigned.map(townLine)}</ul>
              : <p className="ml-5 text-gray-500 dark:text-slate-400">None — every town has a block or zone.</p>}
            <p className="text-gray-500 dark:text-slate-400">
              Customers without a town: {tree.customers_without_town} of {tree.customers_total}
            </p>
          </div>
        </div>
      )}

      <details className="rounded-[5px] border border-gray-200 dark:border-slate-700 p-3">
        <summary className="cursor-pointer text-sm font-bold">
          PD2010 AREA › TOWN › BLOCK mapping (preview first)
        </summary>
        <div className="mt-3 space-y-3">
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Paste one row per line: <code>area,town,block,zone,customer_id</code> (customer_id optional),
            or leave empty to read a PD2010 audit table if one is present.
            Preview writes nothing. Apply creates missing masters and assigns towns/customers — no money posts,
            and applying again changes nothing.
          </p>
          <textarea className={inputCls} rows={4} value={paste}
            onChange={(e) => setPaste(e.target.value)}
            aria-label="PD2010 rows: area,town,block,zone,customer_id"
            placeholder={"Main Bazaar,Sillanwali,Block A,North Zone\nStation Road,Sargodha,Block B,North Zone"} />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={btn} disabled={busy} onClick={runPreview}>
              Preview mapping
            </button>
            {preview?.available && canManage && (
              <>
                <label className="flex items-center gap-2 text-sm font-semibold">
                  <input type="checkbox" className="h-5 w-5 accent-[#0e7490]"
                    checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
                  I checked the preview — apply it
                </label>
                <button type="button" className={btnPrimary} disabled={busy || !confirm} onClick={runApply}>
                  Apply mapping
                </button>
              </>
            )}
          </div>
          {preview && (
            <div className="text-sm space-y-2">
              <p>{preview.note}</p>
              {preview.counts && (
                <p className="font-semibold">
                  Rows {preview.counts.rows} · valid {preview.counts.valid} · errors {preview.counts.errors}
                  {" "}· unmatched {preview.counts.unmatched} · unassigned {preview.counts.unassigned}
                  {" "}· to create: {preview.counts.zones_to_create} zone(s), {preview.counts.blocks_to_create} block(s),
                  {" "}{preview.counts.towns_to_create} town(s) · customers to assign {preview.counts.customers_to_assign}
                </p>
              )}
              {(preview.rows || []).length > 0 && (
                <div className="overflow-x-auto">
                  <table className="index-table w-full text-sm">
                    <thead><tr><th>Area</th><th>Town</th><th>Block</th><th>Zone</th><th>Will create</th><th>Notes</th></tr></thead>
                    <tbody>
                      {preview.rows.slice(0, 100).map((r) => (
                        <tr key={r.index}>
                          <td>{r.area || "—"}</td><td>{r.town || "—"}</td>
                          <td>{r.block || "Unassigned"}</td><td>{r.zone || "Unassigned"}</td>
                          <td>{(r.will_create || []).join(", ") || "—"}</td>
                          <td>{(r.errors || []).join(" ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
