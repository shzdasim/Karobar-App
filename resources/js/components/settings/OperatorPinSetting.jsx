// Operator PIN settings — mirrors the .NET Windows app's
// resources/js/components/settings/OperatorPinSetting.jsx.
//
// 4-digit staff PINs gate sensitive actions (discounts, credit, void, cash
// drawer, invoice saves) so every transaction is tracked to the exact
// employee on a shared counter, without logging out.
//
// Backend: /api/operator-pins/* (server/src/routes/operatorPins.js).
// PINs are stored only as bcrypt hashes; the settings page never sees a
// stored PIN, only whether one is set and for which modules.
//
// Props mirror the other Node settings sections:
//   form / setForm — the Setting.jsx form state. Enforcement fields:
//     require_operator_pin (bool), operator_pin_auto_submit (bool),
//     operator_pin_modules (array of module keys). These need the matching
//     columns on `settings` + the POST allow-list (see migration notes).
//   disableInputs — read-only mode.
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { useTheme } from "@/context/ThemeContext";
import { GlassBtn } from "@/components/Glass.jsx";
import { IconKey as KeyIcon, IconShieldCheck as ShieldCheckIcon, IconUsersGroup as UserGroupIcon, IconSparkles as SparklesIcon, IconEye as EyeIcon, IconEyeOff as EyeSlashIcon, IconAlertTriangle as ExclamationTriangleIcon, IconCircleCheck as CheckCircleIcon } from "@tabler/icons-react";

const MODULE_OPTIONS = [
  {
    key: "sale_invoice",
    label: "Sale Invoices & Barcode POS",
    description: "Retail, Wholesale, and Barcode POS checkout saves & updates.",
  },
  {
    key: "purchase_invoice",
    label: "Purchase Invoices",
    description: "Supplier purchase invoice entries and edits.",
  },
  {
    key: "sale_return",
    label: "Sale Returns",
    description: "Customer sale return & refund transactions.",
  },
  {
    key: "purchase_return",
    label: "Purchase Returns",
    description: "Supplier stock return transactions.",
  },
  {
    key: "discount",
    label: "Discount Override",
    description: "Applying a discount above the allowed limit on a sale.",
  },
  {
    key: "credit",
    label: "Credit Sale Override",
    description: "Selling on credit beyond the customer credit limit.",
  },
  {
    key: "void",
    label: "Void / Cancel Invoice",
    description: "Voiding or cancelling a posted invoice.",
  },
  {
    key: "drawer",
    label: "Cash Drawer",
    description: "Opening the cash drawer outside a sale.",
  },
];

// A PIN assigned with module "all" is valid for every module above.
const ASSIGN_MODULE_OPTIONS = [
  { key: "all", label: "All modules" },
  ...MODULE_OPTIONS.map((m) => ({ key: m.key, label: m.label })),
];

const normalizePinDigits = (value) =>
  String(value ?? "").replace(/\D/g, "").slice(0, 4);

const isValidFourDigitPin = (value) => /^\d{4}$/.test(String(value ?? ""));

const extractApiErrorMessage = (err, fallback) =>
  err?.response?.data?.message ||
  err?.response?.data?.errors?.pin_code?.[0] ||
  err?.response?.data?.errors?.operator_pin?.[0] ||
  err?.message ||
  fallback;

const getDirectoryAssignedCount = (users, employees) => {
  const count = (list) =>
    (Array.isArray(list) ? list : []).filter((i) => i?.has_pin).length;
  return count(users) + count(employees);
};

function PinToggle({ checked, disabled, onChange, ariaLabel }) {
  const { isDark } = useTheme();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={Boolean(checked)}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
        checked ? "bg-emerald-500" : isDark ? "bg-slate-700" : "bg-slate-300"
      } ${disabled ? "opacity-60 cursor-not-allowed" : ""}`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  );
}

export default function OperatorPinSetting({ form, setForm, disableInputs = false }) {
  const [directory, setDirectory] = useState({ users: [], employees: [] });
  const [loadingDir, setLoadingDir] = useState(false);
  const [pinDrafts, setPinDrafts] = useState({});
  const [moduleDrafts, setModuleDrafts] = useState({});
  const [savingKey, setSavingKey] = useState(null);
  const [revealedKeys, setRevealedKeys] = useState({});

  const requirePin = Boolean(form?.require_operator_pin);
  const autoSubmit = form?.operator_pin_auto_submit !== false;
  const activeModules = Array.isArray(form?.operator_pin_modules)
    ? form.operator_pin_modules
    : MODULE_OPTIONS.map((m) => m.key);

  const fetchDirectory = useCallback(async () => {
    setLoadingDir(true);
    try {
      const { data } = await axios.get("/api/operator-pins/directory");
      const users = Array.isArray(data?.users) ? data.users : [];
      const employees = Array.isArray(data?.employees) ? data.employees : [];
      setDirectory({ users, employees });
      setPinDrafts({});
      setModuleDrafts({});
    } catch (err) {
      console.error("Failed to load operator PIN directory:", err);
    } finally {
      setLoadingDir(false);
    }
  }, []);

  useEffect(() => {
    fetchDirectory();
  }, [fetchDirectory]);

  const toggleModule = (modKey) => {
    if (disableInputs) return;
    setForm((prev) => {
      const current = Array.isArray(prev?.operator_pin_modules)
        ? prev.operator_pin_modules
        : MODULE_OPTIONS.map((m) => m.key);
      const exists = current.includes(modKey);
      const next = exists ? current.filter((k) => k !== modKey) : [...current, modKey];
      return { ...prev, operator_pin_modules: next };
    });
  };

  const handleGenerate = async (type, id) => {
    const key = `${type}:${id}`;
    try {
      const { data } = await axios.get("/api/operator-pins/generate");
      if (data?.pin_code) {
        setPinDrafts((prev) => ({ ...prev, [key]: normalizePinDigits(data.pin_code) }));
        setRevealedKeys((prev) => ({ ...prev, [key]: true }));
      }
    } catch (err) {
      toast.error(extractApiErrorMessage(err, "Failed to generate 4-digit code."));
    }
  };

  const handleAssign = async (type, id) => {
    const key = `${type}:${id}`;
    const raw = normalizePinDigits(pinDrafts[key] ?? "");
    if (!isValidFourDigitPin(raw)) {
      toast.error("Operator code must be exactly 4 numeric digits (0000-9999).");
      return;
    }
    const module = moduleDrafts[key] || "all";

    setSavingKey(key);
    try {
      const { data } = await axios.put("/api/operator-pins/assign", {
        type,
        id,
        pin_code: raw,
        module,
      });
      toast.success(data?.message || "4-digit code updated.");
      await fetchDirectory();
    } catch (err) {
      toast.error(extractApiErrorMessage(err, "Failed to assign 4-digit code."));
    } finally {
      setSavingKey(null);
    }
  };

  const handleClearPin = async (type, id) => {
    const key = `${type}:${id}`;
    const module = moduleDrafts[key] || "all";
    setSavingKey(key);
    try {
      const { data } = await axios.put("/api/operator-pins/assign", {
        type,
        id,
        pin_code: null,
        module,
      });
      toast.success(data?.message || "4-digit code cleared.");
      await fetchDirectory();
    } catch (err) {
      toast.error(extractApiErrorMessage(err, "Failed to clear 4-digit code."));
    } finally {
      setSavingKey(null);
    }
  };

  const assignedCount = getDirectoryAssignedCount(directory.users, directory.employees);

  const renderStaffRow = (type, item) => {
    const key = `${type}:${item.id}`;
    const draft = pinDrafts[key] ?? "";
    const moduleDraft = moduleDrafts[key] || "all";
    const hasPin = Boolean(item.has_pin);
    const canSave = isValidFourDigitPin(draft);
    const isRevealed = Boolean(revealedKeys[key]);
    const isInactive = item.status !== "active";
    const assignedModules = Array.isArray(item.modules) ? item.modules : [];

    return (
      <tr key={key} className="border-t border-gray-200/70 dark:border-slate-700/70">
        <td className="py-2.5 px-3">
          <div className="font-semibold text-xs text-gray-900 dark:text-white flex items-center gap-2">
            <span>{item.name}</span>
            {isInactive && (
              <span className="px-1.5 py-0.5 text-[10px] rounded bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-slate-300">
                {item.status}
              </span>
            )}
          </div>
          <div className="text-[11px] text-gray-500 dark:text-slate-400">
            {type === "user"
              ? `${item.email}${(item.roles || []).length ? ` · ${item.roles.join(", ")}` : ""}`
              : `${item.employee_code} · ${item.designation || "Staff"}${item.user_name ? ` (Linked to ${item.user_name})` : ""}`}
          </div>
        </td>
        <td className="py-2.5 px-3">
          {hasPin ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 px-2 py-0.5 rounded-full">
              <CheckCircleIcon className="w-3.5 h-3.5" />
              Assigned
            </span>
          ) : (
            <span className="text-[11px] text-amber-600 dark:text-amber-400 font-medium">
              Not set
            </span>
          )}
          {assignedModules.length > 0 && (
            <div className="text-[10px] text-gray-500 dark:text-slate-400 mt-1">
              {assignedModules.includes("all")
                ? "All modules"
                : assignedModules.join(", ")}
            </div>
          )}
        </td>
        <td className="py-2.5 px-3">
          <div className="flex items-center gap-1.5 flex-wrap">
            <div className="relative">
              <input
                type={isRevealed ? "text" : "password"}
                inputMode="numeric"
                maxLength={4}
                disabled={disableInputs || savingKey === key}
                value={draft}
                onChange={(e) => {
                  const val = normalizePinDigits(e.target.value);
                  setPinDrafts((prev) => ({ ...prev, [key]: val }));
                }}
                placeholder={hasPin ? "•••• (set)" : "4 digits"}
                className="w-28 px-2.5 py-1 pr-7 text-xs font-mono tracking-widest rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <button
                type="button"
                onClick={() => setRevealedKeys((prev) => ({ ...prev, [key]: !prev[key] }))}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
                title={isRevealed ? "Hide PIN" : "Show PIN"}
              >
                {isRevealed ? <EyeSlashIcon className="w-3.5 h-3.5" /> : <EyeIcon className="w-3.5 h-3.5" />}
              </button>
            </div>
            <select
              value={moduleDraft}
              disabled={disableInputs || savingKey === key}
              onChange={(e) =>
                setModuleDrafts((prev) => ({ ...prev, [key]: e.target.value }))
              }
              title="Which module this code unlocks"
              className="px-2 py-1 text-[11px] rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {ASSIGN_MODULE_OPTIONS.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={disableInputs || savingKey === key}
              onClick={() => handleGenerate(type, item.id)}
              className="px-2 py-1 text-[11px] font-medium rounded-lg border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-700 text-gray-700 dark:text-slate-200 inline-flex items-center gap-1 cursor-pointer"
              title="Generate unique 4-digit code"
            >
              <SparklesIcon className="w-3 h-3 text-amber-500" />
              Auto
            </button>
            <GlassBtn
              variant="primary"
              disabled={disableInputs || savingKey === key || !canSave}
              onClick={() => handleAssign(type, item.id)}
              className="px-2.5 py-1 text-[11px] font-semibold disabled:opacity-40"
            >
              {savingKey === key ? "Saving…" : "Save"}
            </GlassBtn>
            {hasPin && (
              <button
                type="button"
                disabled={disableInputs || savingKey === key}
                onClick={() => handleClearPin(type, item.id)}
                className="px-2 py-1 text-[11px] font-medium rounded-lg border border-rose-300 dark:border-rose-700/70 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/30 disabled:opacity-40 cursor-pointer"
                title="Clear 4-digit code for the selected module"
              >
                Clear
              </button>
            )}
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div className="space-y-5">
      {/* ===== Enforcement Toggle Card ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <KeyIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">4-Digit Operator Passcode (Counter Attribution)</h2>
              <p className="settings-block-note">
                Optional store-wide control: when enabled, staff must enter their unique 4-digit code before saving
                invoices or returns, or before a sensitive action (discount, credit, void, drawer), so every
                transaction is tracked to the exact employee without logging out.
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body space-y-4">
          <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-gray-200/80 dark:border-slate-700/80 bg-gray-50/60 dark:bg-slate-800/40">
            <div>
              <div className="text-sm font-semibold text-gray-900 dark:text-white">
                Enforce 4-Digit Operator Code on Invoice Save
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                Off by default. Turn this on only if your store wants to require a 4-digit employee/user code on shared
                counters.
              </p>
            </div>
            <PinToggle
              checked={requirePin}
              disabled={disableInputs}
              onChange={(val) => setForm((s) => ({ ...s, require_operator_pin: Boolean(val) }))}
              ariaLabel="Enforce 4-digit operator code on invoice save"
            />
          </div>

          {requirePin && assignedCount === 0 && (
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
              <ExclamationTriangleIcon className="w-5 h-5 shrink-0 text-amber-500 mt-0.5" />
              <div>
                <span className="font-bold">No active staff has a 4-digit code yet.</span> Assign at least one
                4-digit code in the directory below before saving settings, otherwise staff will not be able to save
                invoices.
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-4 p-3.5 rounded-xl border border-gray-200/80 dark:border-slate-700/80">
            <div>
              <div className="text-sm font-semibold text-gray-900 dark:text-white">
                Auto-Submit Immediately on 4th Digit
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                When enabled, typing the 4th digit verifies the code right away without needing to press Enter.
              </p>
            </div>
            <PinToggle
              checked={autoSubmit}
              disabled={disableInputs || !requirePin}
              onChange={(val) => setForm((s) => ({ ...s, operator_pin_auto_submit: Boolean(val) }))}
              ariaLabel="Auto-submit on 4th digit"
            />
          </div>

          {/* Per-Module Checkboxes */}
          <div className="space-y-2">
            <div className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
              Document Types & Actions Requiring 4-Digit Code
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {MODULE_OPTIONS.map((mod) => {
                const checked = activeModules.includes(mod.key);
                return (
                  <label
                    key={mod.key}
                    className={`flex items-start gap-2.5 p-3 rounded-xl border transition-colors cursor-pointer ${
                      !requirePin ? "opacity-60 cursor-not-allowed" : ""
                    } ${
                      checked
                        ? "border-blue-400/70 bg-blue-50/50 dark:bg-blue-950/20"
                        : "border-gray-200 dark:border-slate-700"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disableInputs || !requirePin}
                      onChange={() => toggleModule(mod.key)}
                      className="mt-0.5 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-gray-900 dark:text-white">{mod.label}</div>
                      <div className="text-[11px] text-gray-500 dark:text-slate-400">{mod.description}</div>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* ===== Staff PIN Directory ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <UserGroupIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Employee & User 4-Digit Codes</h2>
              <p className="settings-block-note">
                Each user and employee must have a unique 4-digit code. Linked User + Employee pairs automatically share
                the same code. Pick a module per row, or “All modules” for one code that unlocks everything.
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body space-y-5">
          {loadingDir ? (
            <div className="text-xs text-gray-500 py-4 text-center">Loading users and employees…</div>
          ) : (
            <>
              {/* System Users */}
              <div>
                <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  <ShieldCheckIcon className="w-4 h-4 text-blue-500" />
                  System Login Users ({directory.users.length})
                </div>
                <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-gray-50 dark:bg-slate-800/70 text-[11px] uppercase tracking-wider text-gray-500 dark:text-slate-400">
                        <th className="py-2 px-3">User</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">4-Digit Code</th>
                      </tr>
                    </thead>
                    <tbody>
                      {directory.users.length === 0 ? (
                        <tr>
                          <td colSpan={3} className="py-4 text-center text-xs text-gray-500">
                            No users found.
                          </td>
                        </tr>
                      ) : (
                        directory.users.map((u) => renderStaffRow("user", u))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* HR Employees */}
              <div>
                <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                  <UserGroupIcon className="w-4 h-4 text-purple-500" />
                  HR Employees & Counter Salesmen ({directory.employees.length})
                </div>
                <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-gray-50 dark:bg-slate-800/70 text-[11px] uppercase tracking-wider text-gray-500 dark:text-slate-400">
                        <th className="py-2 px-3">Employee</th>
                        <th className="py-2 px-3">Status</th>
                        <th className="py-2 px-3">4-Digit Code</th>
                      </tr>
                    </thead>
                    <tbody>
                      {directory.employees.length === 0 ? (
                        <tr>
                          <td colSpan={3} className="py-4 text-center text-xs text-gray-500">
                            No employees found. Add employees in Employees, Salary & Advance Money.
                          </td>
                        </tr>
                      ) : (
                        directory.employees.map((e) => renderStaffRow("employee", e))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
