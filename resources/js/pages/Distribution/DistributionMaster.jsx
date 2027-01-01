// Distribution Module 1 masters: Towns & Areas, Salesmen & Routes,
// Companies (Principals) — design shots 06-11. One config-driven
// screen so all three behave the same: dark-header plain-row list,
// search, View / Edit / More actions, add/edit form with keyboard
// (Ctrl+Alt+N new, Ctrl+Alt+S save, Up/Down + Enter field to field,
// Esc back), delete confirmation, layman validation.
//
// API (backend): CRUD /api/distribution/towns|salesmen|companies.
// Towns: name, code, supply_days, default_salesman_id, areas[].
// Salesmen: name, mobile, role, commission_percent, user_id,
// is_active, town_ids[]. Companies: name, code, default_supplier_id,
// claim_contact, expiry_claim_policy, notes, brand_ids[].
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconMapPin as MapPinIcon,
  IconRoute as RouteIcon,
  IconBuilding as BuildingIcon,
  IconSearch as SearchIcon,
  IconPlus as PlusIcon,
  IconEye as EyeIcon,
  IconPencil as PencilIcon,
  IconDotsVertical as DotsIcon,
  IconTrash as TrashIcon,
} from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import RouteTreePanel from "@/components/distribution/RouteTreePanel.jsx";
import {
  SUPPLY_DAYS, SALESMAN_ROLES, salesmanRoleLabel,
  areasToText, parseAreasText, parseSupplyDays, idList,
} from "@/utils/distribution.js";

const asList = (data) =>
  Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [];

const nameOf = (list, id) =>
  list.find((x) => String(x.id) === String(id))?.name || null;

const namesOf = (list, ids) =>
  idList(ids).map((id) => nameOf(list, id)).filter(Boolean);

const EXPIRY_POLICIES = [
  "",
  "Accepts 1 month before expiry",
  "Accepts 2 months before expiry",
  "Accepts 3 months before expiry",
  "Accepts 6 months before expiry",
  "No expiry claim",
];

const CONFIGS = {
  towns: {
    endpoint: "/api/distribution/towns",
    title: "Towns, Blocks & Zones",
    subtitle: "Zone › Block › Town › Area — every level optional. Used on customers, invoices, recovery and gatepass.",
    icon: MapPinIcon,
    addLabel: "Add Town",
    singular: "town",
    searchPlaceholder: "Search town, block, zone or area…",
    emptyText: "No towns yet. Press Ctrl+Alt+N or Add Town to add your first town.",
    lookups: { salesmen: "/api/distribution/salesmen", zones: "/api/distribution/zones", blocks: "/api/distribution/blocks" },
    columns: (row, lookups, fmt) => [
      { label: "Town", value: row.code ? `${row.name} (${row.code})` : row.name, strong: true },
      {
        label: "Areas",
        value: parseAreasText(areasToText(row.areas)).length
          ? `${parseAreasText(areasToText(row.areas)).length} areas — ${areasToText(row.areas)}`
          : "—",
      },
      { label: "Block", value: row.block_name || nameOf(lookups.blocks || [], row.block_id) || "Unassigned" },
      { label: "Zone", value: row.zone_name || nameOf(lookups.zones || [], row.zone_id) || "Unassigned" },
      { label: "Customers", value: row.customers_count ?? row.customer_count ?? "—" },
      {
        label: "Salesman",
        value: row.default_salesman_name
          || nameOf(lookups.salesmen || [], row.default_salesman_id) || "—",
      },
      { label: "Supply Days", value: parseSupplyDays(row.supply_days).join(", ") || "—" },
      {
        label: "Udhar",
        value: row.udhar ?? row.outstanding ?? row.balance
          ? fmt(row.udhar ?? row.outstanding ?? row.balance)
          : "—",
      },
    ],
    blank: () => ({
      name: "", code: "", areasText: "", default_salesman_id: "", supply_days: [],
      zone_id: "", block_id: "", route_sequence: "",
    }),
    toForm: (row) => ({
      name: row.name || "",
      code: row.code || "",
      areasText: areasToText(row.areas),
      default_salesman_id: row.default_salesman_id ?? "",
      supply_days: parseSupplyDays(row.supply_days),
      zone_id: row.zone_id ?? "", block_id: row.block_id ?? "",
      route_sequence: row.route_sequence ?? "",
    }),
    toPayload: (form) => ({
      name: form.name.trim(),
      code: form.code.trim() || null,
      areas: parseAreasText(form.areasText),
      default_salesman_id: form.default_salesman_id === ""
        ? null : Number(form.default_salesman_id),
      supply_days: form.supply_days,
      zone_id: form.zone_id === "" ? null : Number(form.zone_id),
      block_id: form.block_id === "" ? null : Number(form.block_id),
      route_sequence: form.route_sequence === "" ? null : Number(form.route_sequence),
    }),
    fields: (lookups) => [
      { key: "name", label: "Town Name", required: true, placeholder: "e.g. Sillanwali" },
      { key: "code", label: "Short Code (optional)", placeholder: "e.g. SLW", hint: "Printed on recovery sheet & gatepass." },
      {
        key: "areasText", label: "Areas in this town (optional)", wide: true,
        placeholder: "Main Bazaar, Station Road, Canal Side",
        hint: "Type area names separated by commas, or leave empty. You can add areas later.",
      },
      {
        key: "default_salesman_id", label: "Default Salesman", type: "select",
        options: [
          { value: "", label: "No default salesman" },
          ...(lookups.salesmen || []).map((s) => ({ value: s.id, label: s.name })),
        ],
        hint: "New customers in this town get this salesman automatically.",
      },
      {
        key: "block_id", label: "Block (optional)", type: "select",
        options: [
          { value: "", label: "No block (unassigned)" },
          ...(lookups.blocks || []).map((b) => ({
            value: b.id, label: b.zone_name ? `${b.name} (${b.zone_name})` : b.name,
          })),
        ],
        hint: "Picking a block also sets its zone. Add blocks in the tree above.",
      },
      {
        key: "zone_id", label: "Zone (optional)", type: "select",
        options: [
          { value: "", label: "No zone (unassigned)" },
          ...(lookups.zones || []).map((z) => ({ value: z.id, label: z.name })),
        ],
        hint: "Must match the block's zone when both are picked.",
      },
      { key: "route_sequence", label: "Route Sequence (optional)", type: "number", placeholder: "1, 2, 3…" },
      { key: "supply_days", label: "Supply Days", type: "days" },
    ],
  },
  salesmen: {
    endpoint: "/api/distribution/salesmen",
    title: "Salesmen & Routes",
    subtitle: "Order bookers, salesmen and supply men — who covers which town.",
    icon: RouteIcon,
    addLabel: "Add Salesman",
    singular: "salesman",
    searchPlaceholder: "Search salesman, mobile or town…",
    emptyText: "No salesmen yet. Press Ctrl+Alt+N or Add Salesman to add your first salesman.",
    lookups: { towns: "/api/distribution/towns", zones: "/api/distribution/zones", blocks: "/api/distribution/blocks", users: "/api/users?per_page=200" },
    statusFilter: true,
    columns: (row, lookups) => [
      {
        label: "Salesman",
        value: row.mobile ? `${row.name} · ${row.mobile}` : row.name,
        strong: true,
      },
      { label: "Role", value: salesmanRoleLabel(row.role) },
      {
        label: "Route Towns",
        value: (row.town_names?.length
          ? row.town_names
          : Array.isArray(row.towns) && row.towns[0]?.name
            ? row.towns.map((t) => t.name)
            : namesOf(lookups.towns || [], row.town_ids ?? row.towns)
        ).join(", ") || "—",
      },
      {
        label: "Route Blocks / Zones",
        value: [
          ...(row.blocks?.map((b) => b.name) || namesOf(lookups.blocks || [], row.block_ids)),
          ...(row.zones?.map((z) => z.name) || namesOf(lookups.zones || [], row.zone_ids)),
        ].join(", ") || "—",
      },
      { label: "Customers", value: row.customers_count ?? row.customer_count ?? "—" },
      {
        label: "Commission",
        value: row.commission_percent ? `${row.commission_percent}%` : "—",
      },
      {
        label: "Status",
        value: row.is_active === false || row.is_active === 0 ? "Inactive" : "Active",
      },
    ],
    blank: () => ({
      name: "", mobile: "", role: "salesman", commission_percent: "",
      user_id: "", is_active: true, town_ids: [], zone_ids: [], block_ids: [],
    }),
    toForm: (row) => ({
      name: row.name || "",
      mobile: row.mobile || "",
      role: row.role || "salesman",
      commission_percent: row.commission_percent ?? "",
      user_id: row.user_id ?? "",
      is_active: !(row.is_active === false || row.is_active === 0),
      town_ids: idList(row.town_ids ?? row.towns),
      zone_ids: idList(row.zone_ids ?? row.zones),
      block_ids: idList(row.block_ids ?? row.blocks),
    }),
    toPayload: (form) => ({
      name: form.name.trim(),
      mobile: form.mobile.trim() || null,
      role: form.role,
      commission_percent: form.commission_percent === ""
        ? 0 : Number(form.commission_percent),
      user_id: form.user_id === "" ? null : Number(form.user_id),
      is_active: Boolean(form.is_active),
      town_ids: idList(form.town_ids),
      zone_ids: idList(form.zone_ids),
      block_ids: idList(form.block_ids),
    }),
    validate: (form) => {
      const commission = Number(form.commission_percent);
      if (form.commission_percent !== ""
        && (!Number.isFinite(commission) || commission < 0 || commission > 100)) {
        return "Commission must be between 0 and 100 percent.";
      }
      if (form.mobile.trim() && !/^[0-9+\-\s]{7,20}$/.test(form.mobile.trim())) {
        return "Mobile number looks wrong — check it and try again.";
      }
      return null;
    },
    fields: (lookups) => [
      { key: "name", label: "Salesman Name", required: true, placeholder: "Full name" },
      { key: "mobile", label: "Mobile Number (optional)", placeholder: "03xx-xxxxxxx" },
      {
        key: "town_ids", label: "Route / Towns Covered", type: "multicheck",
        options: (lookups.towns || []).map((t) => ({ value: t.id, label: t.name })),
        hint: "Pick one or more towns. Add towns first under Towns, Blocks & Zones if this list is empty.",
      },
      {
        key: "block_ids", label: "Route / Blocks Covered", type: "multicheck",
        options: (lookups.blocks || []).map((b) => ({ value: b.id, label: b.name })),
        hint: "Optional — whole blocks this salesman covers.",
      },
      {
        key: "zone_ids", label: "Route / Zones Covered", type: "multicheck",
        options: (lookups.zones || []).map((z) => ({ value: z.id, label: z.name })),
        hint: "Optional — whole zones this salesman covers.",
      },
      {
        key: "role", label: "Role", type: "select",
        options: SALESMAN_ROLES,
        hint: "Supply Man = delivery + collection only.",
      },
      { key: "commission_percent", label: "Commission % (optional)", type: "number", placeholder: "0" },
      {
        key: "user_id", label: "Link Booker App / Employee", type: "select",
        options: [
          { value: "", label: "Not linked" },
          ...(lookups.users || []).map((u) => ({ value: u.id, label: u.name || u.email })),
        ],
        hint: "Optional — link a login later if he uses the booker app.",
      },
      { key: "is_active", label: "Active", type: "toggle", hint: "Inactive salesmen are hidden from pickers; old invoices keep their history." },
    ],
  },
  companies: {
    endpoint: "/api/distribution/companies",
    title: "Companies (Principals)",
    subtitle: "The companies that make the products. Different from supplier — supplier is who you buy from.",
    icon: BuildingIcon,
    addLabel: "Add Company",
    singular: "company",
    searchPlaceholder: "Search company, brand or supplier…",
    emptyText: "No companies yet. Press Ctrl+Alt+N or Add Company to add your first company.",
    lookups: {
      brands: "/api/brands/search?limit=250",
      suppliers: "/api/suppliers/search?limit=250",
    },
    columns: (row, lookups, fmt) => [
      { label: "Company", value: row.code ? `${row.name} (${row.code})` : row.name, strong: true },
      {
        label: "Brands",
        value: (row.brand_names?.length
          ? row.brand_names
          : Array.isArray(row.brands) && row.brands[0]?.name
            ? row.brands.map((b) => b.name)
            : namesOf(lookups.brands || [], row.brand_ids ?? row.brands)
        ).join(", ") || "—",
      },
      { label: "Products", value: row.products_count ?? row.product_count ?? "—" },
      {
        label: "Default Supplier",
        value: row.default_supplier_name
          || nameOf(lookups.suppliers || [], row.default_supplier_id) || "—",
      },
      { label: "Claim Contact", value: row.claim_contact || "—" },
      {
        label: "Claim Balance",
        value: row.claim_balance ? fmt(row.claim_balance) : "—",
      },
    ],
    blank: () => ({
      name: "", code: "", brand_ids: [], default_supplier_id: "",
      claim_contact: "", expiry_claim_policy: "", notes: "",
    }),
    toForm: (row) => ({
      name: row.name || "",
      code: row.code || "",
      brand_ids: idList(row.brand_ids ?? row.brands),
      default_supplier_id: row.default_supplier_id ?? "",
      claim_contact: row.claim_contact || "",
      expiry_claim_policy: row.expiry_claim_policy || "",
      notes: row.notes || "",
    }),
    toPayload: (form) => ({
      name: form.name.trim(),
      code: form.code.trim() || null,
      brand_ids: idList(form.brand_ids),
      default_supplier_id: form.default_supplier_id === ""
        ? null : Number(form.default_supplier_id),
      claim_contact: form.claim_contact.trim() || null,
      expiry_claim_policy: form.expiry_claim_policy || null,
      notes: form.notes.trim() || null,
    }),
    fields: (lookups) => [
      { key: "name", label: "Company Name", required: true, placeholder: "Company that makes the products" },
      { key: "code", label: "Short Code (optional)", placeholder: "e.g. ALPHA" },
      {
        key: "brand_ids", label: "Brands of this company", type: "multicheck",
        options: (lookups.brands || []).map((b) => ({ value: b.id, label: b.name })),
        hint: "Link existing brands, or leave and link from Products later.",
      },
      {
        key: "default_supplier_id", label: "Default Supplier", type: "select",
        options: [
          { value: "", label: "No default supplier" },
          ...(lookups.suppliers || []).map((s) => ({ value: s.id, label: s.name })),
        ],
        hint: "Who you normally buy this company's stock from. Company makes it; supplier sells it to you.",
      },
      { key: "claim_contact", label: "Claim Contact (optional)", placeholder: "Name / email for claim letters" },
      {
        key: "expiry_claim_policy", label: "Expiry Claim Policy", type: "select",
        options: EXPIRY_POLICIES.map((p) => ({
          value: p, label: p || "Not set yet",
        })),
      },
      { key: "notes", label: "Notes (optional)", type: "textarea", wide: true, placeholder: "Anything to remember about this company" },
    ],
  },
};

function apiErrorMessage(err, fallback) {
  const errors = err?.response?.data?.errors;
  if (errors && typeof errors === "object") {
    const first = Object.values(errors).flat().find(Boolean);
    if (first) return String(first);
  }
  return err?.response?.data?.message || err?.response?.data?.error || fallback;
}

export default function DistributionMaster({ kind }) {
  const config = CONFIGS[kind];
  const Icon = config.icon;
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, canFor, has } = usePermissions();
  const rawCan = canFor("distribution");
  // Backend write permission is distribution.manage; create/update/
  // delete are accepted too so either seeding works.
  const canManage = has("distribution.manage");
  const can = {
    view: rawCan.view || canManage,
    create: rawCan.create || canManage,
    update: rawCan.update || canManage,
    delete: rawCan.delete || canManage,
  };
  const { formatCurrency } = useCurrency();
  const formArrowRef = useFormArrowNavigation();

  const [rows, setRows] = useState([]);
  const [lookups, setLookups] = useState({});
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState(0);
  const [view, setView] = useState(null); // row being viewed
  const [editing, setEditing] = useState(null); // { id|null, form }
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [moreId, setMoreId] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const searchRef = useRef(null);
  const firstFieldRef = useRef(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get(config.endpoint);
      setRows(asList(data));
    } catch (err) {
      toast.error(apiErrorMessage(err, `Could not load ${config.title.toLowerCase()}.`));
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [config.endpoint, config.title]);

  useEffect(() => {
    load();
    // Lookup lists (salesmen/towns/users/brands/suppliers) — a failed
    // lookup only empties that picker, never blocks the screen.
    Object.entries(config.lookups).forEach(([key, url]) => {
      axios.get(url)
        .then(({ data }) => setLookups((prev) => ({ ...prev, [key]: asList(data) })))
        .catch(() => setLookups((prev) => ({ ...prev, [key]: [] })));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const openNew = useCallback(() => {
    if (!can.create) {
      toast.error(`You do not have permission to add a ${config.singular}.`);
      return;
    }
    setView(null);
    setFormError("");
    setEditing({ id: null, form: config.blank() });
  }, [can.create, config]);

  // Sidebar quick-create (?new=1) opens the add form straight away.
  useEffect(() => {
    if (searchParams.get("new") === "1" && !permsLoading) {
      openNew();
      setSearchParams({}, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading]);

  useEffect(() => {
    if (editing) firstFieldRef.current?.focus();
  }, [editing?.id, Boolean(editing)]);

  const openEdit = async (row) => {
    if (!can.update) {
      toast.error(`You do not have permission to edit this ${config.singular}.`);
      return;
    }
    setMoreId(null);
    setView(null);
    setFormError("");
    let full = row;
    try {
      const { data } = await axios.get(`${config.endpoint}/${row.id}`);
      full = data?.data || data || row;
    } catch {
      /* list row is enough to edit from */
    }
    setEditing({ id: row.id, form: config.toForm(full) });
  };

  const save = useCallback(async () => {
    if (!editing || saving) return;
    const { form } = editing;
    if (!form.name.trim()) {
      setFormError(`Please write the ${config.singular} name first.`);
      firstFieldRef.current?.focus();
      return;
    }
    const problem = config.validate?.(form);
    if (problem) {
      setFormError(problem);
      return;
    }
    setSaving(true);
    setFormError("");
    try {
      const payload = config.toPayload(form);
      if (editing.id) await axios.put(`${config.endpoint}/${editing.id}`, payload);
      else await axios.post(config.endpoint, payload);
      toast.success(editing.id
        ? `${config.singular[0].toUpperCase()}${config.singular.slice(1)} saved`
        : `${config.singular[0].toUpperCase()}${config.singular.slice(1)} added`);
      setEditing(null);
      await load();
    } catch (err) {
      setFormError(apiErrorMessage(err, `Could not save this ${config.singular}. Check the details and try again.`));
    } finally {
      setSaving(false);
    }
  }, [editing, saving, config, load]);

  const saveRef = useRef(save);
  saveRef.current = save;

  const confirmDelete = async () => {
    if (!deleting) return;
    try {
      await axios.delete(`${config.endpoint}/${deleting.id}`);
      toast.success(`${deleting.name} deleted`);
      setDeleting(null);
      setView(null);
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(
        err,
        `Could not delete ${deleting.name}. It may already be used on customers or invoices.`
      ));
      setDeleting(null);
    }
  };

  const toggleActive = async (row) => {
    setMoreId(null);
    const form = config.toForm(row);
    form.is_active = !form.is_active;
    try {
      await axios.put(`${config.endpoint}/${row.id}`, config.toPayload(form));
      toast.success(form.is_active ? `${row.name} is active again` : `${row.name} made inactive`);
      await load();
    } catch (err) {
      toast.error(apiErrorMessage(err, "Could not change status."));
    }
  };

  // Keyboard: Ctrl+Alt+N new, Ctrl+Alt+S save, Esc back/close.
  useEffect(() => {
    const onKey = (e) => {
      const key = e.key?.toLowerCase();
      if (e.ctrlKey && e.altKey && key === "n" && !editing) {
        e.preventDefault();
        openNew();
      } else if (e.ctrlKey && e.altKey && key === "s" && editing) {
        e.preventDefault();
        saveRef.current();
      } else if (key === "escape") {
        if (deleting) setDeleting(null);
        else if (moreId !== null) setMoreId(null);
        else if (editing) setEditing(null);
        else if (view) setView(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, view, deleting, moreId, openNew]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (config.statusFilter && status !== "all") {
        const active = !(row.is_active === false || row.is_active === 0);
        if ((status === "active") !== active) return false;
      }
      if (!q) return true;
      const text = config.columns(row, lookups, formatCurrency)
        .map((c) => c.value).join(" ").toLowerCase();
      return q.split(/\s+/).every((word) => text.includes(word));
    });
  }, [rows, query, status, config, lookups, formatCurrency]);

  useEffect(() => { setSelected(0); }, [query, status, kind]);

  const onListKeyDown = (e) => {
    if (editing || view) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelected((s) => Math.min(s + 1, filtered.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelected((s) => Math.max(s - 1, 0));
    } else if (e.key === "Enter" && filtered[selected]
      && e.target === searchRef.current) {
      e.preventDefault();
      setView(filtered[selected]);
    }
  };

  // Enter moves to the next field; Enter on the last field saves.
  const onFormKeyDown = (e) => {
    if (e.key !== "Enter") return;
    const tag = e.target?.tagName;
    if (tag === "TEXTAREA" || tag === "BUTTON") return;
    e.preventDefault();
    const fields = [...e.currentTarget.querySelectorAll(
      "input:not([type=hidden]):not([type=checkbox]), select, textarea"
    )].filter((el) => !el.disabled && el.offsetParent !== null);
    const at = fields.indexOf(e.target);
    if (at >= 0 && at < fields.length - 1) fields[at + 1].focus();
    else saveRef.current();
  };

  const setField = (key, value) =>
    setEditing((prev) => ({ ...prev, form: { ...prev.form, [key]: value } }));

  const toggleInList = (key, value) => {
    const list = editing.form[key] || [];
    const has = list.some((v) => String(v) === String(value));
    setField(key, has
      ? list.filter((v) => String(v) !== String(value))
      : [...list, value]);
  };

  const renderField = (field, index) => {
    const value = editing.form[field.key];
    const inputCls = "g-input w-full";
    let control;
    if (field.type === "select") {
      control = (
        <select
          ref={index === 0 ? firstFieldRef : undefined}
          name={field.key}
          value={value ?? ""}
          onChange={(e) => setField(field.key, e.target.value)}
          className={inputCls}
        >
          {field.options.map((o) => (
            <option key={String(o.value)} value={o.value}>{o.label}</option>
          ))}
        </select>
      );
    } else if (field.type === "multicheck") {
      control = (
        <div className="flex flex-wrap gap-2 rounded-xl border border-gray-200 dark:border-slate-700 p-2.5 max-h-40 overflow-y-auto">
          {field.options.length === 0 && (
            <span className="text-sm text-gray-500 dark:text-slate-400">Nothing to pick yet.</span>
          )}
          {field.options.map((o) => {
            const checked = (value || []).some((v) => String(v) === String(o.value));
            return (
              <label
                key={String(o.value)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-sm ${
                  checked
                    ? "border-[#0e7490] bg-cyan-50 dark:bg-cyan-950/40 text-gray-900 dark:text-slate-100"
                    : "border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200"
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleInList(field.key, o.value)}
                  className="h-4 w-4 accent-[#0e7490]"
                />
                {o.label}
              </label>
            );
          })}
        </div>
      );
    } else if (field.type === "days") {
      control = (
        <div className="flex flex-wrap gap-2">
          {SUPPLY_DAYS.map((day) => {
            const checked = (value || []).includes(day);
            return (
              <label
                key={day}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-sm ${
                  checked
                    ? "border-[#0e7490] bg-cyan-50 dark:bg-cyan-950/40 text-gray-900 dark:text-slate-100"
                    : "border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200"
                }`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => toggleInList(field.key, day)}
                  className="h-4 w-4 accent-[#0e7490]"
                />
                {day.slice(0, 3)}
              </label>
            );
          })}
        </div>
      );
    } else if (field.type === "toggle") {
      control = (
        <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-gray-800 dark:text-slate-100">
          <input
            type="checkbox"
            name={field.key}
            checked={Boolean(value)}
            onChange={(e) => setField(field.key, e.target.checked)}
            className="h-5 w-5 accent-[#0e7490]"
          />
          {value ? "Active — shown in pickers" : "Inactive — hidden from pickers"}
        </label>
      );
    } else if (field.type === "textarea") {
      control = (
        <textarea
          name={field.key}
          value={value ?? ""}
          onChange={(e) => setField(field.key, e.target.value)}
          placeholder={field.placeholder}
          rows={3}
          className={inputCls}
        />
      );
    } else {
      control = (
        <input
          ref={index === 0 ? firstFieldRef : undefined}
          type={field.type === "number" ? "number" : "text"}
          name={field.key}
          value={value ?? ""}
          min={field.type === "number" ? "0" : undefined}
          max={field.type === "number" ? "100" : undefined}
          onChange={(e) => setField(field.key, e.target.value)}
          placeholder={field.placeholder}
          className={inputCls}
        />
      );
    }
    return (
      <label
        key={field.key}
        className={`block space-y-1.5 ${field.wide ? "md:col-span-2" : ""}`}
      >
        <span className="text-sm font-semibold text-gray-800 dark:text-slate-100">
          {field.label}
          {field.required && <span className="text-red-600"> *</span>}
        </span>
        {control}
        {field.hint && (
          <span className="block text-xs text-gray-500 dark:text-slate-400">{field.hint}</span>
        )}
      </label>
    );
  };

  const header = (
    <div className="products-panel directory-overview">
      <div className="products-heading">
        <div className="flex items-center gap-4">
          <div className="products-identity-icon"><Icon className="w-6 h-6" /></div>
          <div>
            <h1 className="products-title">{config.title}</h1>
            <p className="products-subtitle">
              <Icon className="w-3.5 h-3.5" />
              <span>{config.subtitle}</span>
            </p>
          </div>
        </div>
        {!editing && can.create && (
          <button
            type="button"
            onClick={openNew}
            title={`${config.addLabel} (Ctrl+Alt+N)`}
            className="products-action products-action-primary theme-btn-primary"
          >
            <PlusIcon className="w-4 h-4" />
            <span>{config.addLabel}</span>
          </button>
        )}
      </div>
    </div>
  );

  if (editing) {
    const fields = config.fields(lookups);
    return (
      <div className="directory-page space-y-4" data-distribution-master={kind}>
        {header}
        <div
          ref={formArrowRef}
          onKeyDown={onFormKeyDown}
          className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-4"
        >
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">
              {editing.id ? `Edit ${config.title.replace(/s$/, "")}` : config.addLabel}
              {kind === "companies" && !editing.id ? " (Principal)" : ""}
            </h2>
            <p className="text-sm text-gray-600 dark:text-slate-300">{config.subtitle}</p>
          </div>
          {formError && (
            <p role="alert" className="rounded-xl border border-red-300 bg-red-50 dark:bg-red-950/30 px-4 py-2.5 text-sm font-semibold text-red-700 dark:text-red-300">
              {formError}
            </p>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {fields.map(renderField)}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-gray-500 dark:text-slate-400">
              <span className="people-shortcut">↑</span>{" "}
              <span className="people-shortcut">↓</span>{" "}
              <span className="people-shortcut">Enter</span> next field ·{" "}
              <span className="people-shortcut">Ctrl+Alt+S</span> save ·{" "}
              <span className="people-shortcut">Esc</span> back
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="products-action theme-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={save}
                disabled={saving}
                className="products-action products-action-primary theme-btn-primary"
              >
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const columns = rows[0]
    ? config.columns(rows[0], lookups, formatCurrency).map((c) => c.label)
    : config.columns({}, lookups, formatCurrency).map((c) => c.label);

  return (
    <div className="directory-page space-y-4" data-distribution-master={kind}>
      {header}

      {kind === "towns" && (
        <RouteTreePanel canManage={can.create || can.update} onChanged={load} />
      )}

      {view && (
        <div className="rounded-2xl border-2 border-[#0e7490] bg-white dark:bg-slate-900 p-4 sm:p-5 space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">{view.name}</h2>
            <div className="flex gap-2">
              {can.update && (
                <button
                  type="button"
                  onClick={() => openEdit(view)}
                  className="products-action products-action-primary theme-btn-primary"
                >
                  <PencilIcon className="w-4 h-4" /> Edit
                </button>
              )}
              <button
                type="button"
                onClick={() => setView(null)}
                className="products-action theme-btn-secondary"
              >
                Close (Esc)
              </button>
            </div>
          </div>
          <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {config.columns(view, lookups, formatCurrency).map((c) => (
              <div key={c.label}>
                <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">{c.label}</dt>
                <dd className="text-sm text-gray-900 dark:text-slate-100">{c.value}</dd>
              </div>
            ))}
            {kind === "companies" && view.notes && (
              <div className="sm:col-span-2 lg:col-span-3">
                <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">Notes</dt>
                <dd className="text-sm text-gray-900 dark:text-slate-100">{view.notes}</dd>
              </div>
            )}
            {kind === "companies" && view.expiry_claim_policy && (
              <div>
                <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">Expiry Claim Policy</dt>
                <dd className="text-sm text-gray-900 dark:text-slate-100">{view.expiry_claim_policy}</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      <div className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="relative block w-full max-w-md">
            <SearchIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onListKeyDown}
              placeholder={config.searchPlaceholder}
              aria-label={config.searchPlaceholder}
              className="g-input w-full py-2 text-sm"
              style={{ paddingLeft: 36 }}
            />
          </label>
          {config.statusFilter && (
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              aria-label="Status filter"
              className="g-input w-auto py-2 text-sm"
            >
              <option value="all">Status: All</option>
              <option value="active">Status: Active</option>
              <option value="inactive">Status: Inactive</option>
            </select>
          )}
          <p className="ml-auto text-xs text-gray-500 dark:text-slate-400">
            {filtered.length} shown · <span className="people-shortcut">Ctrl+Alt+N</span> new ·{" "}
            <span className="people-shortcut">↑</span>
            <span className="people-shortcut">↓</span> move ·{" "}
            <span className="people-shortcut">Enter</span> open
          </p>
        </div>

        <div className="overflow-x-auto">
          <table className="index-table w-full text-sm">
            <thead>
              <tr>
                {columns.map((label) => <th key={label}>{label}</th>)}
                <th className="text-center w-36">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr><td colSpan={columns.length + 1} className="px-3 py-10 text-center text-gray-500 dark:text-slate-400">Loading…</td></tr>
              )}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={columns.length + 1} className="px-3 py-10 text-center text-gray-500 dark:text-slate-400">
                    {query ? `Nothing matches "${query}".` : config.emptyText}
                  </td>
                </tr>
              )}
              {!loading && filtered.map((row, i) => (
                <tr
                  key={row.id}
                  aria-selected={i === selected}
                  className={i === selected ? "is-selected" : ""}
                  onClick={() => setSelected(i)}
                  onDoubleClick={() => setView(row)}
                >
                  {config.columns(row, lookups, formatCurrency).map((c) => (
                    <td key={c.label} className={c.strong ? "font-semibold" : ""}>{c.value}</td>
                  ))}
                  <td>
                    <div className="relative flex items-center justify-center gap-1.5">
                      <button
                        type="button"
                        title={`View ${row.name}`}
                        aria-label={`View ${row.name}`}
                        onClick={() => setView(row)}
                        className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 text-gray-700 dark:text-slate-200 hover:border-[#0e7490] cursor-pointer"
                      >
                        <EyeIcon className="w-4 h-4" />
                      </button>
                      {can.update && (
                        <button
                          type="button"
                          title={`Edit ${row.name}`}
                          aria-label={`Edit ${row.name}`}
                          onClick={() => openEdit(row)}
                          className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 text-gray-700 dark:text-slate-200 hover:border-[#0e7490] cursor-pointer"
                        >
                          <PencilIcon className="w-4 h-4" />
                        </button>
                      )}
                      {(can.delete || (kind === "salesmen" && can.update)) && (
                        <button
                          type="button"
                          title="More actions"
                          aria-label={`More actions for ${row.name}`}
                          aria-expanded={moreId === row.id}
                          onClick={() => setMoreId(moreId === row.id ? null : row.id)}
                          className="rounded-lg border border-gray-300 dark:border-slate-600 p-1.5 text-gray-700 dark:text-slate-200 hover:border-[#0e7490] cursor-pointer"
                        >
                          <DotsIcon className="w-4 h-4" />
                        </button>
                      )}
                      {moreId === row.id && (
                        <div className="absolute right-0 top-full z-30 mt-1 w-48 overflow-hidden rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 shadow-lg">
                          {kind === "salesmen" && can.update && (
                            <button
                              type="button"
                              onClick={() => toggleActive(row)}
                              className="block w-full px-3 py-2 text-left text-sm text-gray-800 dark:text-slate-100 hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer"
                            >
                              {row.is_active === false || row.is_active === 0
                                ? "Make active" : "Make inactive"}
                            </button>
                          )}
                          {can.delete && (
                            <button
                              type="button"
                              onClick={() => { setMoreId(null); setDeleting(row); }}
                              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-semibold text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                            >
                              <TrashIcon className="w-4 h-4" /> Delete
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="text-xs text-gray-500 dark:text-slate-400">
          Deleting is never forced — inactive towns, salesmen and companies are
          hidden from pickers, and old invoices keep their history.
        </p>
      </div>

      {deleting && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="alertdialog" aria-label={`Delete ${deleting.name}`}>
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-5 space-y-4 shadow-xl">
            <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">
              Delete {deleting.name}?
            </h2>
            <p className="text-sm text-gray-600 dark:text-slate-300">
              This {config.singular} will be removed. If customers or invoices
              already use it, the software will refuse and tell you — nothing
              breaks silently.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleting(null)}
                className="products-action theme-btn-secondary"
                autoFocus
              >
                Cancel (Esc)
              </button>
              <button
                type="button"
                onClick={confirmDelete}
                className="products-action bg-red-600 text-white hover:bg-red-700"
              >
                <TrashIcon className="w-4 h-4" /> Delete
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
