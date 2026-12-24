import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
import { invoiceFormDirty } from "@/utils/dirtyFormGuardCore.js";
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import { Link, useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { IconHandStop as HandRaisedIcon, IconPlus as PlusIcon, IconTrash as TrashIcon, IconUser as UserIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import ProductSearchInput from "@/components/ProductSearchInput.jsx";
import CustomerSearch from "@/components/CustomerSearch.jsx";
import { isAltOrCtrlKey } from "@/utils/shortcutRegistry.js";

const entryFields = ["requested_quantity", "notes"];
const newItem = () => ({
  product_id: "",
  product: null,
  requested_name: "",
  custom_brand: "",
  requested_quantity: 1,
  notes: "",
});

export default function CreateUserDemand() {
  const navigate = useNavigate();
  const { loading: permissionsLoading, has } = usePermissions();
  const canCreate = has("user-demands.create");

  const [items, setItems] = useState(() => [newItem()]);
  const [products, setProducts] = useState([]);
  const [customer, setCustomer] = useState(null);
  const [customerSearchOpen, setCustomerSearchOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pendingFocus, setPendingFocus] = useState(null);

  const guard = useDirtyFormGuard({
    id: "user-demand-create",
    label: "New User Demand",
    dirty: items.some((it) => it?.product_id || String(it?.requested_name || "").trim()),
    getSnapshot: () => ({ items, customer }),
    restore: (snap) => { if (!snap) return; if (Array.isArray(snap.items)) setItems(snap.items); setCustomer(snap.customer || null); },
  });
  const inFlight = useRef(false);
  const focusedOnce = useRef(false);
  const processedPrefillIds = useRef(new Set());
  const productRefs = useRef({});
  const fieldRefs = useRef({});
  const itemRowRefs = useRef({});
  const itemsContainerRef = useRef(null);

  const scrollToItem = (index) => {
    const row = itemRowRefs.current[index];
    const container = itemsContainerRef.current;
    if (!row || !container) return;
    if (container.scrollHeight <= container.clientHeight) {
      row.scrollIntoView({ block: "nearest", inline: "nearest" });
      return;
    }
    const bounds = container.getBoundingClientRect();
    const rowBounds = row.getBoundingClientRect();
    const headerHeight = container.querySelector("thead")?.getBoundingClientRect().height || 0;
    const top = bounds.top + headerHeight + 4;
    const bottom = bounds.bottom - 4;
    if (rowBounds.top < top) container.scrollTop += rowBounds.top - top;
    else if (rowBounds.bottom > bottom) container.scrollTop += rowBounds.bottom - bottom;
  };

  const refreshProducts = useCallback(async (q = "") => {
    try {
      const { data } = await axios.get("/api/products/search", { params: { q, limit: 30 } });
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      setProducts((prev) => [...new Map([...prev, ...list].map((p) => [p.id, p])).values()]);
    } catch {
      /* ignore background search error */
    }
  }, []);

  // Load initial products and automatically open first row's ProductSearchInput like SaleInvoiceRetailForm
  // Consume prefill demand from Formulation Finder (both on mount and when already on this page)
  useEffect(() => {
    const applyPrefill = (raw) => {
      if (!raw) return;
      let payload = raw;
      if (typeof raw === "string") {
        try { payload = JSON.parse(raw); } catch { return; }
      }
      if (!payload || (!payload.product_id && !payload.requested_name)) return;
      if (payload.prefillId && processedPrefillIds.current.has(payload.prefillId)) return;
      if (payload.prefillId) processedPrefillIds.current.add(payload.prefillId);
      try { sessionStorage.removeItem("karobar_prefill_demand"); } catch { /* ignore */ }

      const nextRow = {
        _prefillId: payload.prefillId || null,
        product_id: payload.product_id || "",
        product: payload.product || null,
        requested_name: payload.requested_name || "",
        custom_brand: payload.brand_name || "",
        requested_quantity: Number(payload.requested_quantity) || 1,
        notes: payload.notes || "",
      };

      setItems((prev) => {
        if (nextRow._prefillId && prev.some((r) => r._prefillId === nextRow._prefillId)) {
          return prev;
        }
        const isFirstBlank =
          prev.length === 1 &&
          !prev[0].product_id &&
          !(prev[0].requested_name && prev[0].requested_name.trim()) &&
          !(prev[0].notes && prev[0].notes.trim());
        const targetIdx = isFirstBlank ? 0 : prev.length;
        setPendingFocus({ index: targetIdx, field: "requested_quantity" });
        return isFirstBlank ? [nextRow] : [...prev, nextRow];
      });
    };

    try {
      const stored = sessionStorage.getItem("karobar_prefill_demand");
      if (stored) applyPrefill(stored);
    } catch { /* ignore */ }

    const onPrefillEvent = (e) => applyPrefill(e?.detail);
    window.addEventListener("karobar-prefill-demand", onPrefillEvent);
    return () => window.removeEventListener("karobar-prefill-demand", onPrefillEvent);
  }, []);

  useEffect(() => {
    if (permissionsLoading || !canCreate) return;
    let alive = true;
    (async () => {
      await refreshProducts("");
      if (!alive || focusedOnce.current) return;
      setTimeout(() => {
        if (alive && !focusedOnce.current && productRefs.current[0]) {
          productRefs.current[0].focus();
          focusedOnce.current = true;
        }
      }, 60);
    })();
    return () => {
      alive = false;
    };
  }, [permissionsLoading, canCreate, refreshProducts]);

  // Consume prefill demand from Formulation Finder (both on mount and when already on this page)
  useEffect(() => {
    const applyPrefill = (raw) => {
      if (!raw) return;
      let payload = raw;
      if (typeof raw === "string") {
        try { payload = JSON.parse(raw); } catch { return; }
      }
      if (!payload || (!payload.product_id && !payload.requested_name)) return;
      if (payload.prefillId && processedPrefillIds.current.has(payload.prefillId)) return;
      if (payload.prefillId) processedPrefillIds.current.add(payload.prefillId);
      try { sessionStorage.removeItem("karobar_prefill_demand"); } catch { /* ignore */ }

      const nextRow = {
        _prefillId: payload.prefillId || null,
        product_id: payload.product_id || "",
        product: payload.product || null,
        requested_name: payload.requested_name || "",
        custom_brand: payload.brand_name || "",
        requested_quantity: Number(payload.requested_quantity) || 1,
        notes: payload.notes || "",
      };

      setItems((prev) => {
        if (nextRow._prefillId && prev.some((r) => r._prefillId === nextRow._prefillId)) {
          return prev;
        }
        const isFirstBlank =
          prev.length === 1 &&
          !prev[0].product_id &&
          !(prev[0].requested_name && prev[0].requested_name.trim()) &&
          !(prev[0].notes && prev[0].notes.trim());
        const targetIdx = isFirstBlank ? 0 : prev.length;
        setPendingFocus({ index: targetIdx, field: "requested_quantity" });
        return isFirstBlank ? [nextRow] : [...prev, nextRow];
      });
    };

    try {
      const stored = sessionStorage.getItem("karobar_prefill_demand");
      if (stored) applyPrefill(stored);
    } catch { /* ignore */ }

    const onPrefillEvent = (e) => applyPrefill(e?.detail);
    window.addEventListener("karobar-prefill-demand", onPrefillEvent);
    return () => window.removeEventListener("karobar-prefill-demand", onPrefillEvent);
  }, []);

  useEffect(() => {
    if (!pendingFocus || permissionsLoading || !canCreate) return;
    const { index, field } = pendingFocus;
    const timer = setTimeout(() => {
      if (field === "product") {
        productRefs.current[index]?.focus();
      } else {
        const input = fieldRefs.current[`${index}:${field}`];
        input?.focus({ preventScroll: true });
        input?.select?.();
      }
      scrollToItem(index);
      setPendingFocus(null);
    }, 30);
    return () => clearTimeout(timer);
  }, [pendingFocus, items.length, permissionsLoading, canCreate]);

  const addItem = useCallback(() => {
    if (inFlight.current) return;
    setItems((prev) => {
      setPendingFocus({ index: prev.length, field: "product" });
      return [...prev, newItem()];
    });
  }, []);

  const removeItem = (index) => {
    setItems((prev) => (prev.length <= 1 ? [newItem()] : prev.filter((_, i) => i !== index)));
  };

  const changeItem = (index, field, value) => {
    setItems((prev) =>
      prev.map((row, i) => (i === index ? { ...row, [field]: value } : row))
    );
  };

  const navigateItem = (event, index, field) => {
    if (!["Enter", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    if (event.repeat) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    if (event.key === "Enter") {
      const nextField =
        field === "product"
          ? entryFields[0]
          : entryFields[entryFields.indexOf(field) + 1];
      if (nextField) {
        setPendingFocus({ index, field: nextField });
      } else if (index < items.length - 1) {
        setPendingFocus({ index: index + 1, field: "product" });
      } else {
        addItem();
      }
    } else if (event.key === "ArrowUp" && index > 0) {
      setPendingFocus({ index: index - 1, field });
    } else if (event.key === "ArrowDown") {
      if (index < items.length - 1) {
        setPendingFocus({ index: index + 1, field });
      } else {
        addItem();
      }
    }
  };

  const save = useCallback(async () => {
    if (inFlight.current || saving) return;

    const filledRows = items.filter(
      (r) => r.product_id || (r.requested_name && r.requested_name.trim()) || (r.notes && r.notes.trim())
    );
    if (filledRows.length === 0) {
      toast.error("Please select at least one product.");
      setPendingFocus({ index: 0, field: "product" });
      return;
    }

    for (let i = 0; i < items.length; i++) {
      const row = items[i];
      const hasProductOrName = Boolean(row.product_id || (row.requested_name && row.requested_name.trim()));
      const isBlankRow = !hasProductOrName && !(row.notes && row.notes.trim());
      if (isBlankRow && filledRows.length > 0) continue;

      if (!hasProductOrName) {
        toast.error(`Row ${i + 1}: Please select a product or enter a product name.`);
        setPendingFocus({ index: i, field: "product" });
        return;
      }
      const qty = Number(row.requested_quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        toast.error(`Row ${i + 1}: Enter a whole requested quantity of at least 1.`);
        setPendingFocus({ index: i, field: "requested_quantity" });
        return;
      }
    }

    const validRows = items.filter((r) => r.product_id || (r.requested_name && r.requested_name.trim()));
    inFlight.current = true;
    setSaving(true);
    try {
      const payloadItems = validRows.map((row) => ({
        product_id: row.product_id || null,
        ...(row.requested_name?.trim() ? { requested_name: row.requested_name.trim() } : {}),
        requested_quantity: Number(row.requested_quantity) || 1,
        notes: row.notes?.trim() || null,
        ...(customer?.id ? { customer_id: customer.id } : {}),
      }));

      await axios.post("/api/user-demands", {
        customer_id: customer?.id || null,
        items: payloadItems,
      });

      toast.success(
        payloadItems.length === 1
          ? "User demand created!"
          : `${payloadItems.length} user demands created!`
      );
      window.dispatchEvent(new CustomEvent("notifications-changed"));
      guard.allowLeave(); navigate("/user-demands");
    } catch (err) {
      const d = err?.response?.data;
      const msg =
        d?.message ||
        (d?.errors ? Object.values(d.errors).flat().join(" ") : "Unable to save user demands.");
      toast.error(msg);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }, [items, customer, saving, navigate]);

  // Consume prefill demand from Formulation Finder (both on mount and when already on this page)
  useEffect(() => {
    const applyPrefill = (raw) => {
      if (!raw) return;
      let payload = raw;
      if (typeof raw === "string") {
        try { payload = JSON.parse(raw); } catch { return; }
      }
      if (!payload || (!payload.product_id && !payload.requested_name)) return;
      if (payload.prefillId && processedPrefillIds.current.has(payload.prefillId)) return;
      if (payload.prefillId) processedPrefillIds.current.add(payload.prefillId);
      try { sessionStorage.removeItem("karobar_prefill_demand"); } catch { /* ignore */ }

      const nextRow = {
        _prefillId: payload.prefillId || null,
        product_id: payload.product_id || "",
        product: payload.product || null,
        requested_name: payload.requested_name || "",
        custom_brand: payload.brand_name || "",
        requested_quantity: Number(payload.requested_quantity) || 1,
        notes: payload.notes || "",
      };

      setItems((prev) => {
        if (nextRow._prefillId && prev.some((r) => r._prefillId === nextRow._prefillId)) {
          return prev;
        }
        const isFirstBlank =
          prev.length === 1 &&
          !prev[0].product_id &&
          !(prev[0].requested_name && prev[0].requested_name.trim()) &&
          !(prev[0].notes && prev[0].notes.trim());
        const targetIdx = isFirstBlank ? 0 : prev.length;
        setPendingFocus({ index: targetIdx, field: "requested_quantity" });
        return isFirstBlank ? [nextRow] : [...prev, nextRow];
      });
    };

    try {
      const stored = sessionStorage.getItem("karobar_prefill_demand");
      if (stored) applyPrefill(stored);
    } catch { /* ignore */ }

    const onPrefillEvent = (e) => applyPrefill(e?.detail);
    window.addEventListener("karobar-prefill-demand", onPrefillEvent);
    return () => window.removeEventListener("karobar-prefill-demand", onPrefillEvent);
  }, []);

  useEffect(() => {
    if (!canCreate) return;
    const onShortcut = (event) => {
      if (isAltOrCtrlKey(event, "s")) {
        event.preventDefault();
        if (!customerSearchOpen && !inFlight.current) save();
      } else if (isAltOrCtrlKey(event, "c", { notTyping: true })) {
        event.preventDefault();
        navigate("/user-demands");
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, [canCreate, customerSearchOpen, save, navigate]);

  if (permissionsLoading) {
    return <div className="p-6">Loading permissions…</div>;
  }
  if (!canCreate) {
    return <div className="p-6 text-sm text-gray-700">You don't have permission to create user demands.</div>;
  }

  const selectedCount = items.filter((r) => r.product_id || (r.requested_name && r.requested_name.trim())).length;
  const totalUnits = items.reduce(
    (sum, r) => sum + (r.product_id || (r.requested_name && r.requested_name.trim()) ? Number(r.requested_quantity || 0) : 0),
    0
  );

  return (
    <div className="purchase-entry-page space-y-4 purchase-order-documents">
      <DraftRecoveryBanner guard={guard} />
      <div className="purchase-entry g-card overflow-hidden space-y-4 purchase-order-entry">
        {/* Header */}
        <div className="purchase-entry-header purchase-entry-banner flex flex-wrap justify-between gap-3 items-center px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="purchase-entry-icon p-2.5 rounded-xl">
              <HandRaisedIcon className="h-6 w-6" />
            </div>
            <h1 className="purchase-entry-title text-xl font-semibold">Request Products</h1>
          </div>
          <div className="flex flex-wrap gap-2 print:hidden">
            <Link
              to="/user-demands"
              title="Back to User Demands (Alt+C)"
              className="g-btn-ghost theme-btn-tertiary inline-flex items-center justify-center gap-2"
            >
              All Demands
            </Link>
          </div>
        </div>

        {/* Top Details Bar */}
        <div className="purchase-entry-details grid grid-cols-1 sm:grid-cols-3 gap-3 px-3 py-2.5 items-end">
          <label className="sm:col-span-1">
            Customer (optional)
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5">
              <button
                type="button"
                disabled={saving}
                onClick={() => setCustomerSearchOpen(true)}
                aria-label={customer ? `Customer: ${customer.name}` : "Select customer"}
                className="w-full h-8 border rounded-md px-2 text-xs text-left flex items-center gap-2 disabled:opacity-70"
              >
                <UserIcon aria-hidden="true" className="w-4 h-4 shrink-0" />
                <span className="truncate">{customer?.name || "Click to search customer…"}</span>
              </button>
              {customer && (
                <button
                  type="button"
                  onClick={() => setCustomer(null)}
                  className="h-8 px-2 text-xs font-semibold text-red-500 hover:underline shrink-0"
                >
                  Clear
                </button>
              )}
            </div>
          </label>
          <div className="sm:col-span-2 flex items-center">
            <p className="text-xs text-[var(--workspace-muted)]">
              Enter: next field / new row · ↑↓: move between rows (↓ on last row adds a new row) · Alt+S: save.
            </p>
          </div>
        </div>

        {/* Single-line sleek items table */}
        <div
          ref={itemsContainerRef}
          className="purchase-entry-items purchase-order-form-items px-1 py-2 overflow-x-auto"
        >
          <table className="purchase-order-form-table w-full border-collapse text-[11px]">
            <colgroup>
              {[4, 4, 28, 14, 14, 7, 7, 8, 10, 4].map((width, index) => (
                <col key={index} style={{ width: `${width}%` }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th aria-label="Remove item" />
                <th>#</th>
                <th className="text-left">Product</th>
                <th className="text-left">Brand</th>
                <th className="text-left">Supplier</th>
                <th>Pack Size</th>
                <th>Stock Qty</th>
                <th>Demand Qty *</th>
                <th className="text-left">Notes</th>
                <th className="text-center">+</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row, i) => (
                <tr
                  key={i}
                  ref={(ref) => {
                    itemRowRefs.current[i] = ref;
                  }}
                  onFocusCapture={(event) => {
                    if (event.currentTarget.contains(event.target)) scrollToItem(i);
                  }}
                >
                  <td data-label="Remove" className="text-center">
                    <button
                      type="button"
                      className="products-row-action products-row-delete"
                      title="Remove row"
                      aria-label={`Remove row ${i + 1}`}
                      onClick={() => removeItem(i)}
                    >
                      <TrashIcon className="h-4 w-4 text-red-500" />
                    </button>
                  </td>
                  <td data-label="#" className="text-center tabular-nums opacity-70">
                    {i + 1}
                  </td>
                  <td
                    data-label="Product"
                    className="text-left min-w-0"
                    onKeyDownCapture={(event) => {
                      if (
                        event.target.matches(".product-search-trigger input") &&
                        (event.key === "ArrowUp" ||
                          event.key === "ArrowDown" ||
                          (event.key === "Enter" && row.product_id))
                      ) {
                        navigateItem(event, i, "product");
                      }
                    }}
                  >
                    {!row.product_id && row.requested_name ? (
                      <div className="flex items-center gap-1.5">
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-blue-500/15 text-blue-700 dark:text-blue-300 shrink-0">
                          Online
                        </span>
                        <input
                          type="text"
                          value={row.requested_name}
                          onChange={(e) => changeItem(i, "requested_name", e.target.value)}
                          className="w-full min-w-0 px-2 py-1 text-[11px] rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          title="Switch to catalog product search"
                          onClick={() => {
                            changeItem(i, "requested_name", "");
                            changeItem(i, "custom_brand", "");
                            setPendingFocus({ index: i, field: "product" });
                          }}
                          className="text-[11px] px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-slate-600 dark:text-slate-300 shrink-0"
                        >
                          ×
                        </button>
                      </div>
                    ) : (
                      <ProductSearchInput
                        ref={(ref) => {
                          productRefs.current[i] = ref;
                        }}
                        value={row.product || row.product_id}
                        products={products}
                        onRefreshProducts={refreshProducts}
                        onChange={(product) => {
                          setItems((prev) =>
                            prev.map((r, idx) =>
                              idx === i
                                ? {
                                    ...r,
                                    product_id: product.id,
                                    product,
                                    requested_name: "",
                                  }
                                : r
                            )
                          );
                          setPendingFocus({ index: i, field: "requested_quantity" });
                        }}
                      />
                    )}
                  </td>
                  <td data-label="Brand" className="text-left break-words">
                    {row.product?.brand?.name || row.product?.brand_name || row.custom_brand || "—"}
                  </td>
                  <td data-label="Supplier" className="text-left break-words">
                    {row.product?.supplier?.name || row.product?.supplier_name || "—"}
                  </td>
                  <td data-label="Pack Size" className="text-right tabular-nums">
                    {row.product?.pack_size ?? "—"}
                  </td>
                  <td data-label="Stock Qty" className="text-right tabular-nums">
                    {row.product?.quantity ?? "—"}
                  </td>
                  <td data-label="Demand Qty">
                    <input
                      ref={(ref) => {
                        fieldRefs.current[`${i}:requested_quantity`] = ref;
                      }}
                      aria-label={`Requested quantity row ${i + 1}`}
                      type="number"
                      min={1}
                      step={1}
                      value={row.requested_quantity}
                      onChange={(e) => changeItem(i, "requested_quantity", e.target.value)}
                      onKeyDown={(event) => navigateItem(event, i, "requested_quantity")}
                      className="w-full min-w-0 h-7 rounded-md border px-1 text-right text-xs tabular-nums"
                    />
                  </td>
                  <td data-label="Notes">
                    <input
                      ref={(ref) => {
                        fieldRefs.current[`${i}:notes`] = ref;
                      }}
                      aria-label={`Notes row ${i + 1}`}
                      type="text"
                      placeholder="Optional note…"
                      value={row.notes}
                      onChange={(e) => changeItem(i, "notes", e.target.value)}
                      onKeyDown={(event) => navigateItem(event, i, "notes")}
                      className="w-full min-w-0 h-7 rounded-md border px-1.5 text-left text-xs"
                    />
                  </td>
                  <td data-label="Add item" className="text-center">
                    <button
                      type="button"
                      onClick={addItem}
                      className="products-row-action stock-adjustment-add"
                      aria-label={`Add item after row ${i + 1}`}
                      title="Add row"
                    >
                      <PlusIcon className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Footer */}
        <div className="purchase-entry-footer flex flex-wrap items-center justify-between gap-3 px-5 py-4">
          <div className="text-xs">
            <p className="font-semibold text-sm">
              {selectedCount} products · {totalUnits} total units
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={save}
            className="g-btn-primary theme-btn-primary inline-flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {saving ? "Saving Demands…" : "Save User Demands (Alt+S)"}
          </button>
        </div>

        <CustomerSearch
          isOpen={customerSearchOpen}
          onClose={() => setCustomerSearchOpen(false)}
          onSelect={(cust) => {
            setCustomer(cust || null);
            setCustomerSearchOpen(false);
          }}
          onCreate={(cust) => {
            setCustomer(cust || null);
            setCustomerSearchOpen(false);
          }}
        />
      </div>
    </div>
  );
}
