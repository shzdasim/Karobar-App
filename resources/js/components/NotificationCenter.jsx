import { useCallback, useEffect, useState, useRef } from "react";
import axios from "axios";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { IconBell as BellIcon, IconX as XMarkIcon, IconAlertTriangle as ExclamationTriangleIcon, IconCircleCheck as CheckCircleIcon, IconRefresh as ArrowPathIcon, IconArrowRight as ArrowRightIcon, IconBellOff as BellSlashIcon, IconHandStop as HandRaisedIcon, IconCirclePlus as PlusCircleIcon, IconClock as ClockIcon } from "@tabler/icons-react";

const fmtNumber = (v) =>
  Number(v || 0).toLocaleString(undefined, { maximumFractionDigits: 0 });

export default function NotificationCenter({ open, onClose, initialTab = null }) {
  const navigate = useNavigate();
  const panelRef = useRef(null);
  const [stockError, setStockError] = useState("");
  const [demandError, setDemandError] = useState("");
  const [actionError, setActionError] = useState("");
  const [dismissBusy, setDismissBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement;
    panelRef.current?.focus();
    const trapFocus = (event) => {
      if (event.key !== "Tab") return;
      const items = [...panelRef.current.querySelectorAll('button:not(:disabled), [tabindex="0"]')];
      const first = items[0], last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panelRef.current)) {
        event.preventDefault(); first?.focus();
      }
    };
    const panel = panelRef.current;
    panel?.addEventListener("keydown", trapFocus);
    return () => { panel?.removeEventListener("keydown", trapFocus); previousFocus?.focus(); };
  }, [open]);

  const [rows, setRows] = useState([]);
  const [count, setCount] = useState(0);
  const [loading, setLoading] = useState(false);

  // User demand tab state
  const [tab, setTab] = useState("low-stock");

  useEffect(() => {
    if (open && initialTab && ["low-stock", "demands", "expiry"].includes(initialTab)) {
      setTab(initialTab);
    }
  }, [open, initialTab]);
  const [demands, setDemands] = useState([]);
  const [demandCount, setDemandCount] = useState(0);
  const [demandsLoading, setDemandsLoading] = useState(false);

  // Expiry alerts tab state
  const [expiryBatches, setExpiryBatches] = useState([]);
  const [expiryCount, setExpiryCount] = useState(0);
  const [expiryLoading, setExpiryLoading] = useState(false);
  const [expiryError, setExpiryError] = useState("");

  const fetchLowStock = useCallback(async () => {
    setLoading(true);
    setStockError("");
    try {
      const { data } = await axios.get("/api/notifications/low-stock", {
        params: { limit: 200 },
      });
      setRows(Array.isArray(data?.rows) ? data.rows : []);
      setCount(Number(data?.count || 0));
    } catch (err) {
      console.error("Failed to fetch low stock notifications:", err);
      setStockError("Stock alerts could not be loaded. Please try again.");
      setRows([]);
      setCount(0);
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchDemands = useCallback(async () => {
    setDemandsLoading(true);
    setDemandError("");
    try {
      const { data } = await axios.get("/api/user-demands", {
        params: { status: "pending", limit: 100 },
      });
      setDemands(Array.isArray(data?.rows) ? data.rows : []);
      setDemandCount(Number(data?.pending_count || 0));
    } catch (err) {
      console.error("Failed to fetch user demands:", err);
      setDemandError("Product demands could not be loaded. Please try again.");
      setDemands([]);
      setDemandCount(0);
    } finally {
      setDemandsLoading(false);
    }
  }, []);

  const fetchExpiryAlerts = useCallback(async () => {
    setExpiryLoading(true);
    setExpiryError("");
    try {
      const { data } = await axios.get("/api/notifications/expiry-alerts", {
        params: { limit: 50 },
      });
      setExpiryBatches(Array.isArray(data?.rows) ? data.rows : []);
      setExpiryCount(Number(data?.count || 0));
    } catch (err) {
      console.error("Failed to fetch expiry alerts:", err);
      setExpiryError("Expiry alerts could not be loaded. Please try again.");
      setExpiryBatches([]);
      setExpiryCount(0);
    } finally {
      setExpiryLoading(false);
    }
  }, []);

  // Fetch when opened
  useEffect(() => {
    if (open) {
      fetchLowStock();
      fetchDemands();
      fetchExpiryAlerts();
    }
  }, [open, fetchLowStock, fetchDemands, fetchExpiryAlerts]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const onEsc = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onEsc);
    return () => window.removeEventListener("keydown", onEsc);
  }, [open, onClose]);

  // Lock body scroll when open
  useEffect(() => {
    if (open) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => {
      document.body.style.overflow = "";
    };
  }, [open]);

  const goToProducts = () => {
    onClose();
    navigate("/products");
  };

  const goToDemands = () => {
    onClose();
    navigate("/user-demands");
  };

  const goToExpiry = () => {
    onClose();
    navigate("/batch-expiry");
  };

  // Notify Toolbar/topbar listeners that the notification count changed
  const notifyCountChanged = useCallback(() => {
    window.dispatchEvent(new CustomEvent("notifications-changed"));
  }, []);

  const dismissOne = async (productId) => {
    setDismissBusy(true);
    setActionError("");
    try {
      await axios.post("/api/notifications/dismiss", { product_id: productId });
      setRows((prev) => prev.filter((r) => Number(r.product_id) !== Number(productId)));
      setCount((prev) => Math.max(0, prev - 1));
      notifyCountChanged();
    } catch (err) {
      console.error("Failed to dismiss notification:", err);
      setActionError("This alert could not be dismissed. Please try again.");
    } finally {
      setDismissBusy(false);
    }
  };

  const dismissAll = async () => {
    if (!rows.length) return;
    setDismissBusy(true);
    setActionError("");
    try {
      await axios.post("/api/notifications/dismiss-all");
      setRows([]);
      setCount(0);
      notifyCountChanged();
    } catch (err) {
      console.error("Failed to dismiss all notifications:", err);
      setActionError("Alerts could not be dismissed. Please try again.");
    } finally {
      setDismissBusy(false);
    }
  };

  const activeLoading = tab === "demands" ? demandsLoading : tab === "expiry" ? expiryLoading : loading;
  const activeError = tab === "demands" ? demandError : tab === "expiry" ? expiryError : stockError;
  const refresh = tab === "demands" ? fetchDemands : tab === "expiry" ? fetchExpiryAlerts : fetchLowStock;
  const activeCount = tab === "demands" ? demandCount : tab === "expiry" ? expiryCount : count;

  return createPortal(
    <div className="activity-center-layer" hidden={!open}>
      <div className="activity-center-scrim" onClick={onClose} aria-hidden="true" />
      <aside ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true"
        aria-label="Notification Center" aria-describedby="activity-center-description"
        className="activity-center">
        <header className="activity-center-header">
          <div className="activity-center-heading-row">
            <span className="activity-center-mark" aria-hidden="true"><BellIcon className="h-6 w-6" /></span>
            <div className="activity-center-header-actions">
              <button type="button" onClick={refresh} disabled={activeLoading} className="activity-icon-button"
                aria-label={tab === "demands" ? "Refresh demands" : tab === "expiry" ? "Refresh expiry alerts" : "Refresh stock alerts"} title="Refresh">
                <ArrowPathIcon className={`h-5 w-5 ${activeLoading ? "motion-safe:animate-spin" : ""}`} aria-hidden="true" />
              </button>
              <button type="button" onClick={onClose} className="activity-icon-button" aria-label="Close notification center" title="Close (Esc)">
                <XMarkIcon className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>
          </div>
          <p className="activity-eyebrow">Your workspace inbox</p>
          <h2>Notification center</h2>
          <p id="activity-center-description" className="activity-muted">Stock alerts, product requests, and expiry warnings.</p>
        </header>

        <div className="activity-tabs" role="tablist" aria-label="Notification category">
          {[
            { id: "low-stock", label: "Low stock", icon: ExclamationTriangleIcon, total: count },
            { id: "demands", label: "Demands", icon: HandRaisedIcon, total: demandCount },
            { id: "expiry", label: "Expiry", icon: ClockIcon, total: expiryCount },
          ].map(({ id, label, icon: Icon, total }) => (
            <button key={id} id={`activity-tab-${id}`} type="button" role="tab"
              aria-selected={tab === id} aria-controls="activity-tab-panel" tabIndex={tab === id ? 0 : -1}
              onClick={() => setTab(id)} className={`karobar-tab karobar-tab-surface activity-tab ${tab === id ? "activity-tab-active is-active" : ""}`}
              onKeyDown={(event) => {
                if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                  event.preventDefault();
                  const tabs = ["low-stock", "demands", "expiry"];
                  const curIdx = tabs.indexOf(tab);
                  const nextIdx = event.key === "Home" ? 0 : event.key === "End" ? 2 : event.key === "ArrowRight" ? (curIdx + 1) % 3 : (curIdx - 1 + 3) % 3;
                  const next = tabs[nextIdx];
                  setTab(next); document.getElementById(`activity-tab-${next}`)?.focus();
                }
              }}>
              <Icon className="h-4 w-4" aria-hidden="true" />
              {label}<span className="activity-count">{total > 99 ? "99+" : total}</span>
            </button>
          ))}
        </div>

        <div className="activity-list-heading">
          <span>{tab === "demands" ? "Awaiting attention" : "Inventory watch"}</span>
          <span className="activity-muted" aria-live="polite">{activeLoading ? "Updating…" : `${activeCount} ${tab === "demands" ? "pending" : "alerts"}`}</span>
        </div>
        {actionError && <p role="alert" className="activity-error">{actionError}</p>}
        <div id="activity-tab-panel" role="tabpanel" aria-labelledby={`activity-tab-${tab}`}
          tabIndex={0} aria-busy={activeLoading} className="activity-center-body">
          {activeError ? (
            <div className="activity-empty" role="alert">
              <ExclamationTriangleIcon className="h-10 w-10 activity-danger" aria-hidden="true" />
              <h3>Unable to load updates</h3><p className="activity-muted">{activeError}</p>
              <button type="button" onClick={refresh} className="activity-secondary-button">Try again</button>
            </div>
          ) : activeLoading && (tab === "demands" ? demands.length : rows.length) === 0 ? (
            <div className="activity-empty" role="status">
              <ArrowPathIcon className="h-8 w-8 motion-safe:animate-spin" aria-hidden="true" />
              <p>{tab === "demands" ? "Loading product demands…" : "Checking stock levels…"}</p>
            </div>
          ) : tab === "demands" ? (
            demands.length === 0 ? (
              <div className="activity-empty">
                <span className="activity-empty-mark"><HandRaisedIcon className="h-8 w-8" aria-hidden="true" /></span>
                <h3>No pending demands</h3>
                <p className="activity-muted">New product requests will appear here. You can also create a request for a customer.</p>
                <button type="button" onClick={() => { onClose(); navigate("/user-demands/create"); }} className="activity-secondary-button">
                  <PlusCircleIcon className="h-5 w-5" aria-hidden="true" /><span>Request product</span>
                </button>
              </div>
            ) : (
              <ul className="activity-list">
                {demands.map((d) => (
                  <li key={d.id} className="activity-card activity-demand-card">
                    <button type="button" onClick={goToDemands} className="text-left w-full">
                      <span className="activity-card-topline"><span className="activity-status"><HandRaisedIcon className="h-4 w-4" aria-hidden="true" />Product request</span><ArrowRightIcon className="h-4 w-4 activity-muted" aria-hidden="true" /></span>
                      <h3>{d.requested_name || d.product?.name || "Product demand"}</h3>
                      <p className="activity-muted">{d.customer?.name || d.customer_name || "Walk-in customer"}</p>
                      {d.notes && (
                        <p className="text-xs text-slate-600 dark:text-slate-300 mt-1 line-clamp-2">{d.notes}</p>
                      )}
                      <div className="activity-card-meta"><span>{d.requested_quantity || d.quantity_requested || 0} unit(s) requested</span><span className="activity-muted">{d.created_at ? new Date(d.created_at).toLocaleDateString() : ""}</span></div>
                    </button>
                    <div className="flex items-center gap-2 mt-2 pt-2 border-t border-slate-200/60 dark:border-slate-700/60">
                      <button
                        type="button"
                        disabled={dismissBusy}
                        onClick={async () => {
                          try {
                            setDismissBusy(true);
                            await axios.put(`/api/user-demands/${d.id}`, { status: "ordered" });
                            setDemands((prev) => prev.filter((item) => item.id !== d.id));
                            setDemandCount((prev) => Math.max(0, prev - 1));
                            notifyCountChanged();
                          } catch {
                            setActionError("Could not update demand status.");
                          } finally {
                            setDismissBusy(false);
                          }
                        }}
                        className="text-xs font-semibold text-blue-600 hover:text-blue-700 dark:text-blue-400 cursor-pointer"
                      >
                        Mark Ordered
                      </button>
                      <span className="text-slate-300 dark:text-slate-600">·</span>
                      <button
                        type="button"
                        disabled={dismissBusy}
                        onClick={async () => {
                          try {
                            setDismissBusy(true);
                            await axios.put(`/api/user-demands/${d.id}`, { status: "fulfilled" });
                            setDemands((prev) => prev.filter((item) => item.id !== d.id));
                            setDemandCount((prev) => Math.max(0, prev - 1));
                            notifyCountChanged();
                          } catch {
                            setActionError("Could not update demand status.");
                          } finally {
                            setDismissBusy(false);
                          }
                        }}
                        className="text-xs font-semibold text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 cursor-pointer"
                      >
                        Mark Fulfilled
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )
          ) : tab === "expiry" ? (
            expiryBatches.length === 0 ? (
              <div className="activity-empty">
                <span className="activity-empty-mark"><CheckCircleIcon className="h-8 w-8" aria-hidden="true" /></span>
                <h3>No expiry alerts</h3>
                <p className="activity-muted">All active batches are within safe shelf-life windows. Expiry warnings will appear here.</p>
                <button type="button" onClick={goToExpiry} className="activity-secondary-button">
                  <ClockIcon className="h-5 w-5" aria-hidden="true" /><span>Open batch tracking</span>
                </button>
              </div>
            ) : (
              <ul className="activity-list">
                {expiryBatches.map((b) => {
                  const isExp = b.days_remaining < 0;
                  const isCrit = !isExp && b.days_remaining <= 30;
                  return (
                    <li key={b.batch_id} className="activity-card">
                      <div className="activity-card-topline">
                        <span className={`activity-status ${isExp ? "activity-danger" : isCrit ? "text-orange-600 bg-orange-50 dark:bg-orange-950/40" : "text-amber-600 bg-amber-50 dark:bg-amber-950/40"}`}>
                          <ClockIcon className="h-4 w-4" aria-hidden="true" />
                          {isExp ? `Expired ${Math.abs(b.days_remaining)}d ago` : `${b.days_remaining} days left`}
                        </span>
                        <span className="text-[11px] font-mono text-slate-500">Batch: {b.batch_number}</span>
                      </div>
                      <button type="button" onClick={goToExpiry} className="activity-product-link text-left w-full">
                        <h3>{b.product_name}</h3>
                        <p className="activity-muted">{b.product_code} · {b.supplier_name || "No supplier"}</p>
                      </button>
                      <div className="activity-stock-values">
                        <span>Quantity <strong>{fmtNumber(b.quantity)}</strong> units</span>
                        <span>Exp <strong>{b.expiry_date}</strong></span>
                      </div>
                      <p className="activity-stock-caption">
                        <span className={isExp ? "activity-danger" : "text-amber-600"}>
                          {isExp ? "Immediate return required" : `Warning window: ${b.effective_warning_days}d`}
                        </span>
                        <button type="button" onClick={goToExpiry}>
                          View batch <ArrowRightIcon className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </p>
                    </li>
                  );
                })}
              </ul>
            )
          ) : rows.length === 0 ? (
            <div className="activity-empty">
              <span className="activity-empty-mark"><CheckCircleIcon className="h-8 w-8" aria-hidden="true" /></span>
              <h3>All caught up</h3><p className="activity-muted">No running products have dropped below their pack size. New stock alerts will appear here.</p>
            </div>
          ) : (
            <ul className="activity-list">
              {rows.map((r) => {
                const short = Number(r.units_below_pack || 0);
                const soldPct = Math.min(100, Math.round((short / Math.max(Number(r.pack_size) || 1, 1)) * 100));
                return (
                  <li key={r.product_id} className="activity-card">
                    <div className="activity-card-topline">
                      <span className="activity-status activity-danger"><ExclamationTriangleIcon className="h-4 w-4" aria-hidden="true" />Low stock</span>
                      <button type="button" disabled={dismissBusy} onClick={() => dismissOne(r.product_id)} className="activity-icon-button"
                        aria-label={`Dismiss notification for ${r.product_name}`} title="Dismiss alert"><XMarkIcon className="h-4 w-4" aria-hidden="true" /></button>
                    </div>
                    <button type="button" onClick={goToProducts} className="activity-product-link">
                      <h3>{r.product_name}</h3><p className="activity-muted">{r.product_code} · {r.brand_name || "No brand"}</p>
                    </button>
                    <div className="activity-stock-values"><span>In stock <strong>{fmtNumber(r.quantity)}</strong></span><span>Pack size <strong>{fmtNumber(r.pack_size)}</strong></span></div>
                    <div className="activity-stock-track" aria-hidden="true"><div style={{ width: `${Math.max(0, 100 - soldPct)}%` }} /></div>
                    <p className="activity-stock-caption"><span className="activity-danger">{fmtNumber(short)} below pack</span><button type="button" onClick={goToProducts}>View products <ArrowRightIcon className="h-4 w-4" aria-hidden="true" /></button></p>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <footer className="activity-center-footer">
          {tab === "low-stock" && rows.length > 0 && !activeError && (
            <button type="button" onClick={dismissAll} disabled={dismissBusy} className="activity-dismiss-all theme-btn-tertiary"><BellSlashIcon className="h-4 w-4" aria-hidden="true" /><span>{dismissBusy ? "Dismissing…" : "Dismiss all alerts"}</span></button>
          )}
          <button type="button" onClick={tab === "demands" ? goToDemands : tab === "expiry" ? goToExpiry : goToProducts} className="activity-primary-button">
            <span>{tab === "demands" ? "View all demands" : tab === "expiry" ? "View expiry tracking" : "View all products"}</span><ArrowRightIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        </footer>
      </aside>
    </div>, document.body
  );
}
