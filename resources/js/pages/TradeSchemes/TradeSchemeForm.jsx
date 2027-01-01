import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
// resources/js/pages/TradeSchemes/TradeSchemeForm.jsx
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
// Shared create/edit form for trade schemes. Mirrors the .NET
// TradeSchemeForm.jsx: scheme definition + target scope, then a bonus-slab
// builder (ratio "buy X get Y free" or tiered quantity brackets), with a
// live calculation preview. Uses the dark Glass UI primitives.
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import Select from "react-select";
import AsyncSelect from "react-select/async";
import { IconArrowLeft as ArrowLeftIcon, IconCheck as CheckIcon, IconPlus as PlusIcon, IconTrash as TrashIcon, IconGift as GiftIcon, IconSparkles as SparklesIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import { useTheme } from "@/context/ThemeContext";
import { GlassCard, GlassInput, GlassBtn, GlassSectionHeader } from "@/components/Glass.jsx";
import ProductSearchInput from "@/components/ProductSearchInput.jsx";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";

const SCHEME_TYPE_OPTIONS = [
  { value: "ratio", label: "Every X Get Y (Ratio / Multiplier e.g. 10 + 1)" },
  { value: "slab", label: "Tiered Quantity Slabs (Brackets e.g. 10-24, 25-49)" },
];

const TARGET_TYPE_OPTIONS = [
  { value: "product", label: "Specific Product" },
  { value: "brand", label: "Brand / Manufacturer (All Products)" },
  { value: "category", label: "Category (All Products)" },
];

const BONUS_TYPE_OPTIONS = [
  { value: "pack", label: "Pack Quantity (Full Boxes/Cartons)" },
  { value: "unit", label: "Unit Quantity (Loose Pieces/Strips)" },
];

const SALE_TYPE_OPTIONS = [
  { value: "all", label: "All Sales (Wholesale & Retail)" },
  { value: "wholesale", label: "Wholesale Only (B2B)" },
  { value: "retail", label: "Retail Counter Only" },
];

const selectStyles = (isDark, primaryColor) => ({
  control: (base, state) => ({
    ...base,
    minHeight: "38px",
    borderRadius: "10px",
    backgroundColor: isDark ? "rgba(30, 41, 59, 0.85)" : "#ffffff",
    borderColor: state.isFocused
      ? primaryColor
      : isDark
        ? "rgba(71, 85, 105, 0.7)"
        : "rgba(209, 213, 219, 0.9)",
    boxShadow: state.isFocused ? `0 0 0 2px ${primaryColor}26` : "none",
    fontSize: "12.5px",
    color: isDark ? "#f8fafc" : "#0f172a",
    cursor: "pointer",
  }),
  menu: (base) => ({
    ...base,
    borderRadius: "10px",
    backgroundColor: isDark ? "#1e293b" : "#ffffff",
    border: isDark ? "1px solid rgba(71, 85, 105, 0.6)" : "1px solid rgba(226, 232, 240, 0.9)",
    zIndex: 60,
  }),
  option: (base, state) => ({
    ...base,
    fontSize: "12.5px",
    backgroundColor: state.isSelected
      ? "var(--btn-primary-bg)"
      : state.isFocused
        ? isDark
          ? "rgba(51, 65, 85, 0.8)"
          : "#eff6ff"
        : "transparent",
    color: state.isSelected ? "var(--btn-primary-ink)" : isDark ? "#f8fafc" : "#0f172a",
    cursor: "pointer",
  }),
  singleValue: (base) => ({
    ...base,
    color: isDark ? "#f8fafc" : "#0f172a",
    fontSize: "12.5px",
    fontWeight: "500",
  }),
  input: (base) => ({ ...base, color: isDark ? "#f8fafc" : "#0f172a", fontSize: "12.5px" }),
  placeholder: (base) => ({ ...base, color: isDark ? "#94a3b8" : "#9ca3af", fontSize: "12.5px" }),
});

export default function TradeSchemeForm({ initialData = null, onSubmit, saving = false, isEdit = false }) {
  const formArrowRef = useFormArrowNavigation();
  const navigate = useNavigate();
  const { isDark, theme } = useTheme();
  const primaryColor = theme?.primary_color || "#3b82f6";
  const styles = useMemo(() => selectStyles(isDark, primaryColor), [isDark, primaryColor]);

  const [name, setName] = useState(initialData?.name || "");
  const [schemeType, setSchemeType] = useState(initialData?.scheme_type || "ratio");
  const [targetType, setTargetType] = useState(initialData?.target_type || "product");
  const [targetProduct, setTargetProduct] = useState(
    initialData?.target_type === "product" && initialData?.product ? initialData.product : null
  );
  const [targetBrand, setTargetBrand] = useState(
    initialData?.target_type === "brand" && initialData?.brand
      ? { value: initialData.brand.id, label: initialData.brand.name }
      : null
  );
  const [targetCategory, setTargetCategory] = useState(
    initialData?.target_type === "category" && initialData?.category
      ? { value: initialData.category.id, label: initialData.category.name }
      : null
  );
  const [bonusType, setBonusType] = useState(initialData?.bonus_type || "pack");
  const [saleType, setSaleType] = useState(initialData?.sale_type || "all");
  const [customer, setCustomer] = useState(
    initialData?.customer
      ? {
          value: initialData.customer.id,
          label: `${initialData.customer.name}${initialData.customer.phone ? ` (${initialData.customer.phone})` : ""}`,
        }
      : null
  );
  const [startDate, setStartDate] = useState(
    initialData?.start_date ? String(initialData.start_date).slice(0, 10) : ""
  );
  const [endDate, setEndDate] = useState(
    initialData?.end_date ? String(initialData.end_date).slice(0, 10) : ""
  );
  const [isActive, setIsActive] = useState(
    initialData?.is_active !== undefined ? Boolean(initialData.is_active) : true
  );
  const [priority, setPriority] = useState(initialData?.priority ?? 0);
  const [notes, setNotes] = useState(initialData?.notes || "");
  const [slabs, setSlabs] = useState(() => {
    if (Array.isArray(initialData?.slabs) && initialData.slabs.length > 0) {
      return initialData.slabs.map((s) => ({
        min_qty: s.min_qty,
        max_qty: s.max_qty ?? "",
        bonus_qty: s.bonus_qty,
        bonus_product: s.bonus_product || null,
      }));
    }
    return [{ min_qty: 10, max_qty: "", bonus_qty: 1, bonus_product: null }];
  });
  const [testQty, setTestQty] = useState(25);

  // Keep the form in sync when Edit loads its data asynchronously.
  useEffect(() => {
    if (!initialData) return;
    setName(initialData.name || "");
    setSchemeType(initialData.scheme_type || "ratio");
    setTargetType(initialData.target_type || "product");
    if (initialData.target_type === "product" && initialData.product) setTargetProduct(initialData.product);
    if (initialData.target_type === "brand" && initialData.brand) {
      setTargetBrand({ value: initialData.brand.id, label: initialData.brand.name });
    }
    if (initialData.target_type === "category" && initialData.category) {
      setTargetCategory({ value: initialData.category.id, label: initialData.category.name });
    }
    setBonusType(initialData.bonus_type || "pack");
    setSaleType(initialData.sale_type || "all");
    if (initialData.customer) {
      setCustomer({
        value: initialData.customer.id,
        label: `${initialData.customer.name}${initialData.customer.phone ? ` (${initialData.customer.phone})` : ""}`,
      });
    }
    setStartDate(initialData.start_date ? String(initialData.start_date).slice(0, 10) : "");
    setEndDate(initialData.end_date ? String(initialData.end_date).slice(0, 10) : "");
    setIsActive(initialData.is_active !== undefined ? Boolean(initialData.is_active) : true);
    setPriority(initialData.priority ?? 0);
    setNotes(initialData.notes || "");
    if (Array.isArray(initialData.slabs) && initialData.slabs.length > 0) {
      setSlabs(
        initialData.slabs.map((s) => ({
          min_qty: s.min_qty,
          max_qty: s.max_qty ?? "",
          bonus_qty: s.bonus_qty,
          bonus_product: s.bonus_product || null,
        }))
      );
    }
  }, [initialData]);

  const loadBrands = async (inputValue) => {
    try {
      const { data } = await axios.get("/api/brands/search", { params: { q: inputValue || "" } });
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      return list.map((b) => ({ value: b.id, label: b.name }));
    } catch {
      return [];
    }
  };

  const loadCategories = async (inputValue) => {
    try {
      const { data } = await axios.get("/api/categories/search", { params: { q: inputValue || "" } });
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      return list.map((c) => ({ value: c.id, label: c.name }));
    } catch {
      return [];
    }
  };

  const loadCustomers = async (inputValue) => {
    try {
      const { data } = await axios.get("/api/customers", {
        params: { q: inputValue || "", per_page: 25 },
      });
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      return list.map((c) => ({
        value: c.id,
        label: `${c.name}${c.phone ? ` (${c.phone})` : ""}`,
      }));
    } catch {
      return [];
    }
  };

  const handleAddSlab = () => {
    setSlabs((prev) => {
      const last = prev[prev.length - 1];
      const nextMin = last ? Number(last.max_qty || last.min_qty || 0) + 1 : 10;
      return [...prev, { min_qty: nextMin, max_qty: "", bonus_qty: 1, bonus_product: null }];
    });
  };

  const handleRemoveSlab = (idx) => {
    if (slabs.length <= 1) {
      toast.error("At least one bonus slab tier is required.");
      return;
    }
    setSlabs((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSlabChange = (idx, field, val) => {
    setSlabs((prev) => {
      const copy = [...prev];
      copy[idx] = { ...copy[idx], [field]: val };
      return copy;
    });
  };

  // Live calculation preview (same maths as Formula/TradeScheme.js).
  const livePreview = useMemo(() => {
    const qty = Math.max(0, Number(testQty || 0));
    if (qty <= 0 || slabs.length === 0) return "Enter a test quantity to see live scheme bonus calculation.";
    if (schemeType === "ratio") {
      const s0 = slabs[0];
      const minQ = Number(s0?.min_qty || 0);
      const bQ = Number(s0?.bonus_qty || 0);
      if (minQ <= 0) return "Set a minimum quantity for the ratio.";
      const mult = Math.floor(qty / minQ);
      const awarded = mult * bQ;
      return awarded > 0
        ? `Customer buying ${qty} ${bonusType}s gets ${awarded} FREE ${bonusType}${awarded === 1 ? "" : "s"} (${mult} × ${bQ}).`
        : `Customer buying ${qty} ${bonusType}s gets 0 free. Minimum qualifying quantity is ${minQ} ${bonusType}s.`;
    }
    const sorted = [...slabs].sort((a, b) => Number(a.min_qty) - Number(b.min_qty));
    // Single open-ended slab = "10 + 1" repeats per multiple (qty 100
    // earns 10), same maths as Formula/TradeScheme.js + server.
    if (sorted.length === 1 && (sorted[0].max_qty === "" || sorted[0].max_qty === null)
      && Number(sorted[0].min_qty) > 0) {
      const minQ = Number(sorted[0].min_qty);
      const mult = Math.floor(qty / minQ);
      const awarded = mult * Number(sorted[0].bonus_qty || 0);
      return awarded > 0
        ? `Customer buying ${qty} ${bonusType}s gets ${awarded} FREE ${bonusType}${awarded === 1 ? "" : "s"} (${mult} × ${Number(sorted[0].bonus_qty || 0)}).`
        : `Customer buying ${qty} ${bonusType}s gets 0 free. Minimum qualifying quantity is ${minQ} ${bonusType}s.`;
    }
    for (const s of sorted) {
      const minQ = Number(s.min_qty || 0);
      const maxQ = s.max_qty !== "" && s.max_qty !== null ? Number(s.max_qty) : null;
      if (qty >= minQ && (maxQ === null || qty <= maxQ)) {
        const awarded = Number(s.bonus_qty || 0);
        return `Customer buying ${qty} ${bonusType}s falls into slab [${minQ} – ${maxQ ?? "∞"}] and gets ${awarded} FREE ${bonusType}${awarded === 1 ? "" : "s"}.`;
      }
    }
    return `Customer buying ${qty} ${bonusType}s does not qualify for any slab bracket.`;
  }, [testQty, schemeType, slabs, bonusType]);

  const handleSubmit = (e) => {
    if (e?.preventDefault) e.preventDefault();
    if (!name.trim()) {
      toast.error("Please enter a scheme name.");
      return;
    }
    let targetId = null;
    if (targetType === "product") {
      targetId = targetProduct?.id || targetProduct?.value;
      if (!targetId) {
        toast.error("Please select a target product for this scheme.");
        return;
      }
    } else if (targetType === "brand") {
      targetId = targetBrand?.value || targetBrand?.id;
      if (!targetId) {
        toast.error("Please select a target brand.");
        return;
      }
    } else if (targetType === "category") {
      targetId = targetCategory?.value || targetCategory?.id;
      if (!targetId) {
        toast.error("Please select a target category.");
        return;
      }
    }
    if (slabs.length === 0) {
      toast.error("At least one bonus slab must be defined.");
      return;
    }
    for (let i = 0; i < slabs.length; i++) {
      const s = slabs[i];
      if (s.min_qty === "" || Number(s.min_qty) <= 0) {
        toast.error(`Slab tier #${i + 1}: Min quantity must be greater than 0.`);
        return;
      }
      if (s.bonus_qty === "" || Number(s.bonus_qty) <= 0) {
        toast.error(`Slab tier #${i + 1}: Bonus quantity must be greater than 0.`);
        return;
      }
      if (schemeType === "slab" && s.max_qty !== "" && s.max_qty !== null && Number(s.max_qty) < Number(s.min_qty)) {
        toast.error(`Slab tier #${i + 1}: Max quantity cannot be less than Min quantity.`);
        return;
      }
    }
    if (typeof onSubmit === "function") {
      guard.allowLeave(); onSubmit({
        name: name.trim(),
        scheme_type: schemeType,
        target_type: targetType,
        target_id: Number(targetId),
        bonus_type: bonusType,
        sale_type: saleType,
        customer_id: customer?.value ? Number(customer.value) : null,
        start_date: startDate || null,
        end_date: endDate || null,
        is_active: Boolean(isActive),
        priority: Number(priority || 0),
        notes: notes.trim() || null,
        slabs: slabs.map((s) => ({
          min_qty: Number(s.min_qty),
          max_qty: s.max_qty !== "" && s.max_qty !== null ? Number(s.max_qty) : null,
          bonus_qty: Number(s.bonus_qty),
          bonus_product_id: s.bonus_product?.id || s.bonus_product?.value || null,
        })),
      });
    }
  };

  const guard = useDirtyFormGuard({
    id: initialData?.id ? `trade-scheme-edit-${initialData.id}` : "trade-scheme-create",
    label: isEdit ? "Edit Trade Scheme" : "New Trade Scheme",
    value: { name, schemeType, targetType, targetProduct, targetBrand, targetCategory, bonusType, saleType, customer, startDate, endDate, isActive, priority, notes, slabs },
    setValue: (snap) => {
      if (!snap) return;
      setName(snap.name || ""); setSchemeType(snap.schemeType || "ratio"); setTargetType(snap.targetType || "product");
      setTargetProduct(snap.targetProduct || null); setTargetBrand(snap.targetBrand || null); setTargetCategory(snap.targetCategory || null);
      setBonusType(snap.bonusType || "pack"); setSaleType(snap.saleType || "all"); setCustomer(snap.customer || null);
      setStartDate(snap.startDate || ""); setEndDate(snap.endDate || ""); setIsActive(snap.isActive !== false);
      setPriority(snap.priority ?? 0); setNotes(snap.notes || ""); if (Array.isArray(snap.slabs)) setSlabs(snap.slabs);
    },
    baselineKey: String(initialData?.id || "create"),
  });

  const labelCls = "block text-xs font-semibold text-gray-700 dark:text-slate-300 mb-1";
  const inputCls =
    "w-full h-9 px-3 rounded-xl border text-xs font-medium bg-white dark:bg-slate-700/80 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500";

  return (
    <div className="w-full pb-16 space-y-4">
      <GlassCard className="px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => navigate("/trade-schemes")}
              className="p-2 rounded-xl border transition-all bg-gray-100/80 border-gray-200 text-gray-700 hover:bg-gray-200 dark:bg-slate-700/60 dark:border-slate-600 dark:text-slate-300 dark:hover:bg-slate-700"
              title="Back to Schemes (Esc)"
            >
              <ArrowLeftIcon className="w-5 h-5" />
            </button>
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center shadow-inner"
              style={{ background: `linear-gradient(135deg, ${primaryColor} 0%, ${primaryColor} 100%)` }}
            >
              <GiftIcon className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-lg font-bold text-gray-900 dark:text-white">
                  {isEdit ? "Edit Trade Scheme" : "Create Trade Scheme & Bonus Slabs"}
                </h1>
                <span
                  className="px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider on-primary-fill"
                >
                  {schemeType === "ratio" ? "Ratio 10+1" : "Tiered Slabs"}
                </span>
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                Configure automated promotional trade offers, free bonus items, and tiered quantity slabs.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2.5">
            <GlassBtn onClick={() => navigate("/trade-schemes")} disabled={saving}>
              Cancel
            </GlassBtn>
            <GlassBtn variant="primary" onClick={handleSubmit} disabled={saving}>
              <CheckIcon className="w-4 h-4 inline mr-1" />
              {saving ? "Saving..." : isEdit ? "Update Scheme" : "Create Scheme"}
            </GlassBtn>
          </div>
        </div>
      </GlassCard>

      <form ref={formArrowRef} onSubmit={handleSubmit} className="space-y-4">
        <DraftRecoveryBanner guard={guard} />
        <GlassCard className="p-5">
          <GlassSectionHeader title="1. Scheme Definition & Target Scope" />
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 mt-3">
            <div className="md:col-span-2">
              <label className={labelCls}>
                Scheme Title / Name <span className="text-red-500">*</span>
              </label>
              <GlassInput
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Panadol Summer 10+1 Free, GSK Antibiotic Tier Scheme"
                autoFocus
              />
            </div>
            <div>
              <label className={labelCls}>Scheme Status</label>
              <button
                type="button"
                onClick={() => setIsActive(!isActive)}
                className={`h-9 px-3.5 rounded-xl border flex items-center justify-between w-full text-xs font-semibold transition-all ${
                  isActive
                    ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-400"
                    : "bg-gray-100 dark:bg-slate-700/60 border-gray-300 dark:border-slate-600 text-gray-500 dark:text-slate-400"
                }`}
              >
                <span className="flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full ${isActive ? "bg-emerald-500 animate-pulse" : "bg-gray-400"}`} />
                  <span>{isActive ? "Active (Currently Applying)" : "Inactive (Paused)"}</span>
                </span>
                <span className="text-[11px] underline opacity-80">Toggle</span>
              </button>
            </div>
            <div>
              <label className={labelCls}>
                Offer Logic / Formula <span className="text-red-500">*</span>
              </label>
              <Select
                value={SCHEME_TYPE_OPTIONS.find((o) => o.value === schemeType)}
                onChange={(opt) => {
                  setSchemeType(opt.value);
                  if (opt.value === "ratio" && slabs.length > 1) setSlabs([slabs[0]]);
                }}
                options={SCHEME_TYPE_OPTIONS}
                styles={styles}
                isSearchable={false}
              />
            </div>
            <div>
              <label className={labelCls}>
                Target Scope <span className="text-red-500">*</span>
              </label>
              <Select
                value={TARGET_TYPE_OPTIONS.find((o) => o.value === targetType)}
                onChange={(opt) => {
                  setTargetType(opt.value);
                  setTargetProduct(null);
                  setTargetBrand(null);
                  setTargetCategory(null);
                }}
                options={TARGET_TYPE_OPTIONS}
                styles={styles}
                isSearchable={false}
              />
            </div>
            <div>
              <label className={labelCls}>
                Bonus Counted In <span className="text-red-500">*</span>
              </label>
              <Select
                value={BONUS_TYPE_OPTIONS.find((o) => o.value === bonusType)}
                onChange={(opt) => setBonusType(opt.value)}
                options={BONUS_TYPE_OPTIONS}
                styles={styles}
                isSearchable={false}
              />
            </div>

            <div className="md:col-span-2 lg:col-span-3">
              {targetType === "product" && (
                <div className="space-y-1.5">
                  <label className={labelCls}>
                    Select Target Product <span className="text-red-500">*</span>
                  </label>
                  <div className="max-w-2xl">
                    <ProductSearchInput
                      value={targetProduct}
                      onChange={(prod) => {
                        setTargetProduct(prod);
                        if (!name && prod?.name) setName(`${prod.name} 10+1`);
                      }}
                    />
                  </div>
                  {targetProduct && (
                    <div className="mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-xs text-blue-800 dark:text-blue-300">
                      <span className="font-semibold">{targetProduct.name}</span>
                      {targetProduct.product_code && (
                        <span className="opacity-70 font-mono">({targetProduct.product_code})</span>
                      )}
                      {targetProduct.pack_size && (
                        <span className="px-1.5 py-0.5 rounded bg-blue-200/50 dark:bg-blue-900/60 font-mono text-[11px]">
                          Pack Size: {targetProduct.pack_size}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => setTargetProduct(null)}
                        className="ml-1 text-blue-400 hover:text-red-500"
                        title="Clear product"
                      >
                        <XMarkIcon className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              )}
              {targetType === "brand" && (
                <div className="max-w-xl">
                  <label className={labelCls}>
                    Select Brand / Manufacturer <span className="text-red-500">*</span>
                  </label>
                  <AsyncSelect
                    defaultOptions
                    loadOptions={loadBrands}
                    value={targetBrand}
                    onChange={(b) => setTargetBrand(b)}
                    placeholder="Search brand by name..."
                    styles={styles}
                    isClearable
                  />
                  <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-1">
                    This scheme will automatically apply to any sale of products belonging to this brand.
                  </p>
                </div>
              )}
              {targetType === "category" && (
                <div className="max-w-xl">
                  <label className={labelCls}>
                    Select Category <span className="text-red-500">*</span>
                  </label>
                  <AsyncSelect
                    defaultOptions
                    loadOptions={loadCategories}
                    value={targetCategory}
                    onChange={(c) => setTargetCategory(c)}
                    placeholder="Search category by name..."
                    styles={styles}
                    isClearable
                  />
                  <p className="text-[11px] text-gray-500 dark:text-slate-400 mt-1">
                    This scheme will automatically apply to any sale of products within this category.
                  </p>
                </div>
              )}
            </div>

            <div>
              <label className={labelCls}>Sale Channel Scope</label>
              <Select
                value={SALE_TYPE_OPTIONS.find((o) => o.value === saleType)}
                onChange={(opt) => setSaleType(opt.value)}
                options={SALE_TYPE_OPTIONS}
                styles={styles}
                isSearchable={false}
              />
            </div>
            <div>
              <label className={labelCls}>
                Target Customer <span className="text-gray-400 font-normal">(Optional)</span>
              </label>
              <AsyncSelect
                defaultOptions
                loadOptions={loadCustomers}
                value={customer}
                onChange={(c) => setCustomer(c)}
                placeholder="All Customers (or search specific)"
                styles={styles}
                isClearable
              />
            </div>
            <div>
              <label className={labelCls}>
                Evaluation Priority <span className="text-gray-400 font-normal">(Higher = first)</span>
              </label>
              <input
                type="number"
                value={priority}
                onChange={(e) => setPriority(parseInt(e.target.value, 10) || 0)}
                placeholder="0"
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls}>
                Valid From Date <span className="text-gray-400 font-normal">(Optional)</span>
              </label>
              <ModernDatePicker
                value={startDate}
                onChange={(val) => setStartDate(val)}
                placeholder="Valid from date"
              />
            </div>
            <div>
              <label className={labelCls}>
                Valid Until Date <span className="text-gray-400 font-normal">(Optional)</span>
              </label>
              <ModernDatePicker
                value={endDate}
                onChange={(val) => setEndDate(val)}
                placeholder="Valid until date"
              />
            </div>
            <div className="md:col-span-2 lg:col-span-3">
              <label className={labelCls}>Notes</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                placeholder="Internal notes about this scheme (optional)"
                className="w-full px-3 py-2 rounded-xl border text-xs bg-white dark:bg-slate-700/80 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
          </div>
        </GlassCard>

        <GlassCard className="p-5">
          <GlassSectionHeader
            title="2. Bonus Slabs & Quantity Brackets"
            right={
              schemeType === "slab" ? (
                <GlassBtn onClick={handleAddSlab} type="button">
                  <PlusIcon className="w-3.5 h-3.5 inline mr-1" />
                  Add Tier
                </GlassBtn>
              ) : null
            }
          />
          <div className="mt-3">
            {schemeType === "ratio" ? (
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-900/50 border border-gray-200 dark:border-slate-700">
                <div className="flex flex-wrap items-center gap-3 text-xs sm:text-sm font-semibold text-gray-800 dark:text-slate-200">
                  <span>For every</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={slabs[0]?.min_qty ?? 10}
                    onChange={(e) => handleSlabChange(0, "min_qty", e.target.value)}
                    className="w-20 h-9 px-2 text-center font-bold text-base rounded-lg border border-blue-400 dark:border-blue-500 bg-white dark:bg-slate-800 text-blue-600 dark:text-blue-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <span className="uppercase text-xs font-bold text-blue-600 dark:text-blue-400">{bonusType}s</span>
                  <span>purchased, give</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={slabs[0]?.bonus_qty ?? 1}
                    onChange={(e) => handleSlabChange(0, "bonus_qty", e.target.value)}
                    className="w-20 h-9 px-2 text-center font-bold text-base rounded-lg border border-emerald-400 dark:border-emerald-500 bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                  <span className="uppercase text-xs font-bold text-emerald-600 dark:text-emerald-400">
                    {bonusType}s FREE
                  </span>
                </div>
                <div className="mt-4 pt-3 border-t border-gray-200 dark:border-slate-800 max-w-xl">
                  <label className="block text-xs font-medium text-gray-600 dark:text-slate-400 mb-1">
                    Give a different product as free bonus?{" "}
                    <span className="font-normal">(Default is same product)</span>
                  </label>
                  <ProductSearchInput
                    value={slabs[0]?.bonus_product}
                    onChange={(prod) => handleSlabChange(0, "bonus_product", prod)}
                  />
                  {slabs[0]?.bonus_product && (
                    <div className="mt-1.5 inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-500/30 text-xs text-emerald-700 dark:text-emerald-300">
                      <span>
                        Free Item: <strong>{slabs[0].bonus_product.name}</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleSlabChange(0, "bonus_product", null)}
                        className="text-gray-400 hover:text-red-500"
                      >
                        <XMarkIcon className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-gray-200 dark:border-slate-700 bg-gray-50/80 dark:bg-slate-900/60 text-gray-500 dark:text-slate-400">
                      <th className="py-2.5 px-3 font-semibold w-12 text-center">Tier</th>
                      <th className="py-2.5 px-3 font-semibold min-w-[120px]">
                        Min Quantity ({bonusType}s) <span className="text-red-500">*</span>
                      </th>
                      <th className="py-2.5 px-3 font-semibold min-w-[120px]">
                        Max Quantity ({bonusType}s){" "}
                        <span className="text-gray-400 font-normal">(Empty = ∞)</span>
                      </th>
                      <th className="py-2.5 px-3 font-semibold min-w-[120px]">
                        Free Bonus ({bonusType}s) <span className="text-red-500">*</span>
                      </th>
                      <th className="py-2.5 px-3 font-semibold min-w-[200px]">
                        Free Bonus Product{" "}
                        <span className="text-gray-400 font-normal">(Default = Same)</span>
                      </th>
                      <th className="py-2.5 px-3 font-semibold w-14 text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-slate-700/60">
                    {slabs.map((slab, i) => (
                      <tr key={i} className="hover:bg-gray-50/60 dark:hover:bg-slate-700/30 transition-colors">
                        <td className="py-2.5 px-3 text-center font-bold text-gray-400 dark:text-slate-500">
                          #{i + 1}
                        </td>
                        <td className="py-2.5 px-3">
                          <input
                            type="number"
                            min="0.01"
                            step="any"
                            value={slab.min_qty}
                            onChange={(e) => handleSlabChange(i, "min_qty", e.target.value)}
                            placeholder="e.g. 10"
                            className="w-full h-8 px-2.5 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-900 dark:text-white font-mono text-xs focus:outline-none focus:ring-1 focus:ring-blue-500"
                          />
                        </td>
                        <td className="py-2.5 px-3">
                          <input
                            type="number"
                            min="0.01"
                            step="any"
                            value={slab.max_qty}
                            onChange={(e) => handleSlabChange(i, "max_qty", e.target.value)}
                            placeholder="Unlimited / ∞"
                            className="w-full h-8 px-2.5 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-900 dark:text-white font-mono text-xs focus:outline-none focus:ring-1 focus:ring-blue-500"
                          />
                        </td>
                        <td className="py-2.5 px-3">
                          <input
                            type="number"
                            min="0.01"
                            step="any"
                            value={slab.bonus_qty}
                            onChange={(e) => handleSlabChange(i, "bonus_qty", e.target.value)}
                            placeholder="e.g. 1"
                            className="w-full h-8 px-2.5 rounded-lg border border-emerald-400 dark:border-emerald-500/60 bg-emerald-50/50 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-400 font-mono font-bold text-xs focus:outline-none focus:ring-1 focus:ring-emerald-500"
                          />
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="min-w-[180px]">
                            <ProductSearchInput
                              value={slab.bonus_product}
                              onChange={(prod) => handleSlabChange(i, "bonus_product", prod)}
                            />
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-center">
                          <button
                            type="button"
                            onClick={() => handleRemoveSlab(i)}
                            disabled={slabs.length <= 1}
                            className="p-1 rounded-md text-red-500 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-30 disabled:pointer-events-none transition-colors"
                            title="Remove tier"
                          >
                            <TrashIcon className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="mt-4 p-3.5 rounded-xl bg-gradient-to-r from-blue-500/5 to-emerald-500/5 border border-blue-500/20 dark:border-blue-500/30">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-gray-700 dark:text-slate-300">
                    Live Calculation Simulator:
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-gray-500 dark:text-slate-400">If customer buys</span>
                    <input
                      type="number"
                      min="1"
                      value={testQty}
                      onChange={(e) => setTestQty(e.target.value)}
                      className="w-16 h-7 text-center rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-xs font-bold"
                    />
                    <span className="text-xs text-gray-500 dark:text-slate-400">{bonusType}s</span>
                  </div>
                </div>
                <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-400">{livePreview}</div>
              </div>
            </div>
          </div>
        </GlassCard>
      </form>
    </div>
  );
}
