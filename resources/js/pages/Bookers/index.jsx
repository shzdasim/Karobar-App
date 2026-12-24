// resources/js/pages/Bookers/index.jsx
import useFormArrowNavigation from "@/hooks/useFormArrowNavigation.js";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";
import { BarcodeIcon, DeleteIcon, EditIcon, HistoryIcon } from "@/components/ActionIcons.jsx";
// Order Booker desk page: manage booker users, 4-digit phone PINs,
// QR device pairing, paired phones, and per-shop Firebase mailbox config.
import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { IconPlus as PlusIcon, IconKey as KeyIcon, IconDeviceMobile as DevicePhoneMobileIcon, IconRefresh as ArrowPathIcon, IconCircleX as XCircleIcon, IconCircleCheck as CheckCircleIcon, IconSearch as MagnifyingGlassIcon, IconCloud as CloudIcon, IconShieldCheck as ShieldCheckIcon, IconClipboard as ClipboardDocumentIcon, IconX as XMarkIcon, IconBook as BookOpenIcon, IconAntennaBars5 as SignalIcon, IconUsersGroup as UserGroupIcon, IconClipboardList as ClipboardDocumentListIcon, IconBuildingStore as BuildingStorefrontIcon, IconTruck as TruckIcon, IconMapPin as MapPinIcon, IconMap as MapIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import BookerOrderRequests from "./OrderRequests.jsx";
import BookerShopApprovals from "./ShopApprovals.jsx";
import BookerOutForDelivery from "./OutForDelivery.jsx";

const BookerRoutes = lazy(() => import("./Routes.jsx"));
const FieldForceManagement = lazy(() => import("../FieldForce/index.jsx"));

const FIRESTORE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /booker_pairing_claims/{claimId} {
      allow create: if request.auth != null
        && request.resource.data.uid == request.auth.uid
        && request.resource.data.status == 'pending';
      allow read: if request.auth != null
        && resource.data.uid == request.auth.uid;
      allow update, delete: if false;
    }
  }
}`;

function initialsOf(name) {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "OB";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatRelativeTime(v) {
  if (!v) return "Never";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const diffSec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return formatDateTime(v);
}

function formatDeviceLabel(deviceId) {
  const raw = String(deviceId || "").trim();
  if (!raw) return "Unknown Phone";
  if (raw.length <= 14) return raw;
  return `Phone ••${raw.slice(-6).toUpperCase()}`;
}

const AUDIT_EVENT_MAP = {
  "pairing.claim": { label: "Phone Paired", tone: "emerald" },
  "pairing_code.generate": { label: "Pairing QR Generated", tone: "blue" },
  "pairing_claim.failed": { label: "Pairing Failed", tone: "rose" },
  "pairing.revoke": { label: "Phone Revoked", tone: "rose" },
  "pairing.disconnect": { label: "Phone Disconnected", tone: "amber" },
  "pairing.pin_verified": { label: "PIN Verified", tone: "emerald" },
  "booker.create": { label: "Booker Created", tone: "blue" },
  "booker.update": { label: "Booker Updated", tone: "slate" },
  "booker.delete": { label: "Booker Removed", tone: "rose" },
  "firebase.config.save": { label: "Firebase Connected", tone: "emerald" },
  "firebase.config.test": { label: "Firebase Tested", tone: "blue" },
  "firebase.config.disconnect": { label: "Firebase Disconnected", tone: "amber" },
  "order_request.submit": { label: "Order Submitted", tone: "blue" },
  "order_request.edit": { label: "Order Edited", tone: "slate" },
  "order_request.cancel": { label: "Order Cancelled", tone: "amber" },
  "order_request.accept": { label: "Order Accepted", tone: "emerald" },
  "order_request.reject": { label: "Order Rejected", tone: "rose" },
  "order_request.stage": { label: "Order Stage Updated", tone: "blue" },
  "order_request.convert": { label: "Converted to Invoice", tone: "emerald" },
  "shop_request.create": { label: "New Shop Requested", tone: "blue" },
  "shop_request.approve": { label: "New Shop Approved", tone: "emerald" },
  "shop_request.reject": { label: "New Shop Rejected", tone: "rose" },
};

const TONE_BADGE = {
  emerald: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
  blue: "bg-blue-500/10 text-blue-700 dark:text-blue-300 border-blue-500/25",
  amber: "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25",
  rose: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25",
  slate: "bg-gray-500/10 text-gray-700 dark:text-slate-300 border-gray-500/25",
};

function formatAuditEntry(a) {
  const meta = AUDIT_EVENT_MAP[a.event] || {
    label: String(a.event || "Activity")
      .replace(/[._]/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase()),
    tone: "slate",
  };
  const parts = [];
  if (a.booker_name) parts.push(a.booker_name);
  if (a.device_id) parts.push(formatDeviceLabel(a.device_id));
  if (a.actor_name && a.actor_name !== a.booker_name) parts.push(`by ${a.actor_name}`);
  return {
    ...meta,
    summary: parts.length ? parts.join(" · ") : "System event",
  };
}

const VALID_TABS = ["bookers", "routes", "field-force", "order-requests", "out-for-delivery", "shop-approvals", "devices", "firebase"];

export default function BookersIndex({ initialTab = null } = {}) {
  const formArrowRef = useFormArrowNavigation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, has } = usePermissions();
  const canManage = !permsLoading && has("booker.manage");
  const canPair = !permsLoading && has("booker.pairing.manage");
  const canViewBookers = !permsLoading && has("booker.view");
  const canViewOrders = !permsLoading && (has("booker.orders.view") || has("booker.orders.manage"));
  const canViewShops =
    !permsLoading &&
    (has("booker.orders.view") || has("booker.orders.manage") || has("booker.manage"));
  const canView = canViewBookers || canViewOrders || canViewShops;

  const urlTab = searchParams.get("tab");
  const activeTab = VALID_TABS.includes(urlTab)
    ? urlTab
    : VALID_TABS.includes(initialTab)
      ? initialTab
      : "bookers";

  const setActiveTab = useCallback(
    (next) => {
      setSearchParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next === "bookers") p.delete("tab");
          else p.set("tab", next);
          return p;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const [pendingOrdersCount, setPendingOrdersCount] = useState(null);
  const [outForDeliveryCount, setOutForDeliveryCount] = useState(null);
  const [pendingShopsCount, setPendingShopsCount] = useState(null);
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState("all"); // 'all' | 'paired' | 'unpaired' | 'no_pin'

  const [bookers, setBookers] = useState([]);
  const [bookersLoading, setBookersLoading] = useState(false);
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);

  // Add Booker modal
  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [creating, setCreating] = useState(false);

  // Edit Booker modal
  const [editBooker, setEditBooker] = useState(null);
  const [editName, setEditName] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const [editSaving, setEditSaving] = useState(false);

  // Delete Booker confirm modal
  const [deleteBooker, setDeleteBooker] = useState(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // Set PIN modal
  const [pinBooker, setPinBooker] = useState(null);
  const [pinInput, setPinInput] = useState("");
  const [pinSaving, setPinSaving] = useState(false);

  // Pairing QR modal
  const [qr, setQr] = useState(null);
  const [qrGenerating, setQrGenerating] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(null);

  // Firebase mailbox (per-shop)
  const [fbStatus, setFbStatus] = useState(null);
  const [fbLoading, setFbLoading] = useState(false);
  const [saText, setSaText] = useState("");
  const [saFileName, setSaFileName] = useState("");
  const [wcText, setWcText] = useState("");
  const [fbBusy, setFbBusy] = useState(null); // 'save' | 'test' | 'disconnect' | null
  const [showGuide, setShowGuide] = useState(false);

  const fetchBookers = useCallback(async () => {
    setBookersLoading(true);
    try {
      const res = await axios.get("/api/booker/bookers", { params: { per_page: 100 } });
      const list = Array.isArray(res.data?.data)
        ? res.data.data
        : Array.isArray(res.data)
          ? res.data
          : [];
      setBookers(list);
    } catch {
      toast.error("Failed to load bookers");
    } finally {
      setBookersLoading(false);
    }
  }, []);

  const fetchStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await axios.get("/api/booker/pairing/status");
      setStatus(res.data || null);
    } catch {
      // Pairing status needs booker.pairing.view
    } finally {
      setStatusLoading(false);
    }
  }, []);

  const fetchFbStatus = useCallback(async () => {
    setFbLoading(true);
    try {
      const res = await axios.get("/api/booker/firebase/status");
      setFbStatus(res.data || null);
    } catch {
      // Firebase status needs booker.pairing.view
    } finally {
      setFbLoading(false);
    }
  }, []);

  const fetchTabBadges = useCallback(async () => {
    if (canViewOrders) {
      try {
        const [r1, r2, r3] = await Promise.all([
          axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "received" } }),
          axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "under_review" } }),
          axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "dispatched" } }),
        ]);
        setPendingOrdersCount(Number(r1.data?.total || 0) + Number(r2.data?.total || 0));
        setOutForDeliveryCount(Number(r3.data?.total || 0));
      } catch {
        /* ignore */
      }
    }
    if (canViewShops) {
      try {
        const sRes = await axios.get("/api/booker/desk/shops", { params: { per_page: 1, status: "pending" } });
        setPendingShopsCount(Number(sRes.data?.total || 0));
      } catch {
        /* ignore */
      }
    }
  }, [canViewOrders, canViewShops]);

  const refreshAll = useCallback(() => {
    if (canViewBookers) {
      fetchBookers();
      fetchStatus();
      fetchFbStatus();
    }
    fetchTabBadges();
  }, [canViewBookers, fetchBookers, fetchStatus, fetchFbStatus, fetchTabBadges]);

  useEffect(() => {
    document.title = "Bookers - Karobar App";
  }, []);

  useEffect(() => {
    if (!permsLoading && canView) {
      refreshAll();
    }
  }, [permsLoading, canView, refreshAll]);

  // QR expiry countdown (10 minutes from generation).
  useEffect(() => {
    if (!qr?.expires_at) {
      setSecondsLeft(null);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.floor((new Date(qr.expires_at).getTime() - Date.now()) / 1000));
      setSecondsLeft(left);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [qr]);

  const handleCreate = async (e) => {
    e?.preventDefault();
    if (!name.trim() || !email.trim()) {
      toast.error("A booker name and email are required.");
      return;
    }
    setCreating(true);
    try {
      await axios.post("/api/booker/bookers", { name: name.trim(), email: email.trim() });
      toast.success(`Booker ${name.trim()} created. Set their PIN next.`);
      setName("");
      setEmail("");
      setAddOpen(false);
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to create booker");
    } finally {
      setCreating(false);
    }
  };

  const handleSuggestPin = async () => {
    try {
      const res = await axios.get("/api/operator-pins/generate");
      if (res.data?.pin_code) setPinInput(String(res.data.pin_code));
    } catch {
      toast.error("Could not suggest a PIN");
    }
  };

  const openEdit = (b) => {
    setEditBooker(b);
    setEditName(b.name || "");
    setEditEmail(b.email || "");
  };

  const handleSaveEdit = async (e) => {
    e?.preventDefault();
    if (!editBooker) return;
    if (!editName.trim() || !editEmail.trim()) {
      toast.error("A booker name and email are required.");
      return;
    }
    setEditSaving(true);
    try {
      await axios.put(`/api/booker/bookers/${editBooker.id}`, {
        name: editName.trim(),
        email: editEmail.trim(),
      });
      toast.success(`Booker ${editName.trim()} updated.`);
      setEditBooker(null);
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to update booker");
    } finally {
      setEditSaving(false);
    }
  };

  const handleDeleteBooker = async () => {
    if (!deleteBooker) return;
    setDeleteBusy(true);
    try {
      const res = await axios.delete(`/api/booker/bookers/${deleteBooker.id}`);
      toast.success(
        `Booker ${deleteBooker.name} deleted.` +
          (res.data?.revoked_pairings
            ? ` Their paired phone was disconnected.`
            : "")
      );
      setDeleteBooker(null);
      fetchBookers();
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to delete booker");
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleSavePin = async (e) => {
    e?.preventDefault();
    if (!pinBooker) return;
    if (!/^\d{4}$/.test(pinInput.trim())) {
      toast.error("PIN must be exactly 4 digits.");
      return;
    }
    setPinSaving(true);
    try {
      await axios.put("/api/operator-pins/assign", {
        type: "user",
        id: pinBooker.id,
        pin_code: pinInput.trim(),
        module: "booker",
      });
      toast.success(`PIN set for ${pinBooker.name}.`);
      setPinBooker(null);
      setPinInput("");
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to set PIN");
    } finally {
      setPinSaving(false);
    }
  };

  const handleClearPin = async () => {
    if (!pinBooker) return;
    setPinSaving(true);
    try {
      await axios.put("/api/operator-pins/assign", {
        type: "user",
        id: pinBooker.id,
        pin_code: null,
        module: "booker",
      });
      toast.success(`PIN cleared for ${pinBooker.name}.`);
      setPinBooker(null);
      setPinInput("");
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to clear PIN");
    } finally {
      setPinSaving(false);
    }
  };

  const handleGenerateQr = async (booker) => {
    setQrGenerating(true);
    try {
      const res = await axios.post("/api/booker/pairing/generate", { booker_user_id: booker.id });
      setQr({ ...res.data, booker });
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to generate pairing code");
    } finally {
      setQrGenerating(false);
    }
  };

  const handleRevoke = async (pairing) => {
    if (!window.confirm(`Revoke the paired phone for ${pairing.booker_name}? The phone will be signed out at once.`)) return;
    try {
      await axios.post("/api/booker/pairing/revoke", { pairing_id: pairing.id });
      toast.success("Phone disconnected.");
      fetchStatus();
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to revoke pairing");
    }
  };

  const handleDeletePairing = async (pairing) => {
    if (!window.confirm(`Delete this old pairing record for ${pairing.booker_name}?`)) return;
    try {
      await axios.delete(`/api/booker/pairing/${pairing.id}`);
      toast.success("Old pairing deleted.");
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to delete pairing");
    }
  };

  const handleClearRevokedPairings = async () => {
    if (!window.confirm("Delete all old (disconnected) pairing records?")) return;
    try {
      const res = await axios.delete("/api/booker/pairing/revoked");
      toast.success(`Cleared ${res.data?.deleted ?? 0} old pairing(s).`);
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to clear old pairings");
    }
  };

  const handleDeleteAudit = async (entry) => {
    try {
      await axios.delete(`/api/booker/audit/${entry.id}`);
      toast.success("Activity entry deleted.");
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to delete activity entry");
    }
  };

  const handleClearAudit = async () => {
    if (!window.confirm("Clear all recent pairing activity entries?")) return;
    try {
      const res = await axios.delete("/api/booker/audit");
      toast.success(`Cleared ${res.data?.deleted ?? 0} activity entries.`);
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to clear activity log");
    }
  };

  const handleSaFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      setSaText(String(reader.result || ""));
      setSaFileName(f.name);
    };
    reader.onerror = () => toast.error("Could not read that file.");
    reader.readAsText(f);
  };

  const handleFbSave = async () => {
    if (!saText.trim() || !wcText.trim()) {
      toast.error("Paste both the service-account JSON and the web config.");
      return;
    }
    setFbBusy("save");
    try {
      const res = await axios.post("/api/booker/firebase/save", {
        service_account: saText.trim(),
        web_config: wcText.trim(),
      });
      setFbStatus(res.data || null);
      setSaText("");
      setSaFileName("");
      if (res.data?.warning) toast.error(res.data.warning, { duration: 12000 });
      else if (res.data?.connection_state === "connected") {
        toast.success(`Firebase connected — project ${res.data?.project_id || ""}.`);
      } else {
        // Key saved but Google has not accepted it — never say connected.
        toast.error(
          res.data?.health?.last_error
            || "Key saved, but Firebase has not accepted it yet. Press Test Connection.",
          { duration: 15000 }
        );
      }
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to save Firebase settings");
    } finally {
      setFbBusy(null);
    }
  };

  const handleFbTest = async () => {
    setFbBusy("test");
    try {
      const res = await axios.post("/api/booker/firebase/test", {});
      toast.success(res.data?.recovered
        ? "Reconnected — connection test passed, the mailbox answered."
        : "Connection test passed — the mailbox answered.");
      fetchFbStatus();
      fetchStatus();
    } catch (err) {
      // Server sends plain words + fix steps (never raw Google text).
      toast.error(
        err?.response?.data?.message
          || "Connection test failed. Check the PC date/time and internet, then try again.",
        { duration: 15000 }
      );
      fetchFbStatus();
      fetchStatus();
    } finally {
      setFbBusy(null);
    }
  };

  const handleFbDisconnect = async () => {
    if (!window.confirm("Disconnect this shop's Firebase project? Phones will not be able to pair until a project is connected again.")) return;
    setFbBusy("disconnect");
    try {
      const res = await axios.post("/api/booker/firebase/disconnect", {});
      setFbStatus(res.data || null);
      toast.success("Firebase disconnected.");
      fetchStatus();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to disconnect Firebase");
    } finally {
      setFbBusy(null);
    }
  };

  const copyText = async (text, label = "Copied") => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(label);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  };

  const watcher = status?.watcher || null;
  const pairings = useMemo(() => status?.pairings || [], [status]);
  const recentAudit = useMemo(() => status?.recent_audit || [], [status]);
  const activePairingsCount = useMemo(() => pairings.filter((p) => !p.revoked_at).length, [pairings]);
  const pinsConfiguredCount = useMemo(() => bookers.filter((b) => b.has_pin).length, [bookers]);
  const mmss =
    secondsLeft === null
      ? ""
      : `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;

  const filteredBookers = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bookers.filter((b) => {
      if (filterMode === "paired" && !b.active_pairing) return false;
      if (filterMode === "unpaired" && b.active_pairing) return false;
      if (filterMode === "no_pin" && b.has_pin) return false;
      if (!q) return true;
      return (
        String(b.name || "").toLowerCase().includes(q) ||
        String(b.email || "").toLowerCase().includes(q) ||
        String(b.active_pairing?.device_id || "").toLowerCase().includes(q)
      );
    });
  }, [bookers, search, filterMode]);

  const addModalRef = useModalFocusTrap({ isOpen: addOpen, onClose: () => { if (!creating) setAddOpen(false); } });
  const pinModalRef = useModalFocusTrap({ isOpen: Boolean(pinBooker), onClose: () => { if (!pinSaving) { setPinBooker(null); setPinInput(""); } } });
  const qrModalRef = useModalFocusTrap({ isOpen: Boolean(qr), onClose: () => setQr(null) });
  const editModalRef = useModalFocusTrap({ isOpen: Boolean(editBooker), onClose: () => { if (!editSaving) setEditBooker(null); } });
  const deleteModalRef = useModalFocusTrap({ isOpen: Boolean(deleteBooker), onClose: () => { if (!deleteBusy) setDeleteBooker(null); } });
  if (permsLoading) {
    return (
      <div className="p-6 text-sm text-gray-500 dark:text-slate-400">Loading bookers…</div>
    );
  }
  if (!canView) {
    return (
      <GlassCard className="p-8 text-center">
        <XCircleIcon className="w-10 h-10 mx-auto text-rose-500 mb-2" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view order bookers.
        </p>
      </GlassCard>
    );
  }

  // configured = a key file is saved; connected = Google actually
  // answered. Never label the first as the second (2026-12-23 photo:
  // "Connected / Running" beside a rejected login).
  const fbConnected = Boolean(fbStatus?.configured);
  const fbState = fbStatus?.connection_state
    || (fbConnected ? "checking" : "not_configured");
  const fbHealthy = fbState === "connected";
  const fbRejected = fbState === "login_rejected";
  const fbLabel = fbHealthy
    ? "Connected"
    : fbRejected
      ? "Login Rejected — Action Needed"
      : fbState === "problem"
        ? "Connection Problem"
        : fbConnected
          ? "Key Saved — Checking…"
          : "Setup Needed";
  const pairingLabel = fbRejected
    ? "Stopped — Firebase login rejected"
    : watcher?.started
      ? "Running"
      : watcher?.enabled
        ? "Waiting to start"
        : "Standby";

  return (
    <div ref={formArrowRef} className="w-full max-w-none space-y-5">
      {/* Header */}
      <GlassCard className="p-4 sm:p-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3.5 min-w-0">
            <div className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-blue-500/15 text-blue-600 dark:text-blue-400">
              <DevicePhoneMobileIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">
                  Order Bookers
                </h1>
                <button
                  type="button"
                  onClick={() => setActiveTab("firebase")}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border transition ${
                    fbHealthy
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30 hover:bg-emerald-500/20"
                      : fbRejected
                        ? "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/20"
                        : "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/30 hover:bg-amber-500/20"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      fbHealthy ? "bg-emerald-500" : fbRejected ? "bg-rose-500" : "bg-amber-500"
                    }`}
                  />
                  {fbStatus === null
                    ? fbLoading
                      ? "Checking mailbox…"
                      : "Mailbox unknown"
                    : fbHealthy
                      ? `Firebase: ${fbStatus.project_id}`
                      : fbRejected
                        ? "Firebase Login Rejected — Fix Needed"
                        : fbConnected
                          ? `Firebase: ${fbStatus.project_id} — ${fbLabel}`
                          : "Firebase Not Connected"}
                </button>
              </div>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
                Manage field order bookers, 4-digit phone PINs, and QR device pairing via your shop&apos;s Firebase mailbox.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <GlassBtn onClick={refreshAll} disabled={bookersLoading || statusLoading || fbLoading}>
              <ArrowPathIcon
                className={`w-4 h-4 ${bookersLoading || statusLoading ? "animate-spin" : ""}`}
              />
              Refresh
            </GlassBtn>
            <GlassBtn variant="primary" onClick={() => setAddOpen(true)} disabled={!canManage}>
              <PlusIcon className="w-4 h-4" />
              Add Booker
            </GlassBtn>
          </div>
        </div>
      </GlassCard>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <GlassCard className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Total Bookers</span>
            <UserGroupIcon className="w-4 h-4 text-blue-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {bookers.length}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Registered field accounts
          </div>
        </GlassCard>

        <GlassCard className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">PINs Configured</span>
            <KeyIcon className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {pinsConfiguredCount}
            <span className="text-sm font-semibold text-gray-400 dark:text-slate-500">
              {" "}
              / {bookers.length}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            {bookers.length - pinsConfiguredCount === 0
              ? "All bookers ready"
              : `${bookers.length - pinsConfiguredCount} pending PIN`}
          </div>
        </GlassCard>

        <GlassCard className="p-4">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Paired Phones</span>
            <DevicePhoneMobileIcon className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {activePairingsCount}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            {fbRejected
              ? "Pairing stopped — Firebase login rejected"
              : watcher?.started
                ? "Pairing watcher active"
                : watcher?.enabled
                  ? "Watcher not started"
                  : "Watcher paused"}
          </div>
        </GlassCard>

        <GlassCard
          className="p-4 cursor-pointer hover:border-blue-400/50 transition"
          onClick={() => setActiveTab("firebase")}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Firebase Mailbox</span>
            <CloudIcon className={`w-4 h-4 ${fbHealthy ? "text-emerald-500" : fbRejected ? "text-rose-500" : "text-amber-500"}`} />
          </div>
          <div className={`mt-1.5 text-lg font-extrabold truncate ${fbRejected ? "text-rose-600 dark:text-rose-400" : "text-gray-900 dark:text-white"}`}>
            {fbLabel}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400 truncate">
            {fbConnected ? fbStatus.project_id : "Click to connect project"}
          </div>
        </GlassCard>
      </div>

      {/* Warning banner if Firebase isn't ready */}
      {watcher && !watcher.enabled && (
        <div className="rounded-2xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/90 dark:bg-amber-950/40 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 text-xs text-amber-900 dark:text-amber-200">
            <SignalIcon className="w-4 h-4 text-amber-600 shrink-0" />
            <span>
              <strong>Firebase mailbox not connected.</strong> You can still create bookers and generate QRs,
              but phones cannot claim a QR until you connect your shop&apos;s Firebase project.
            </span>
          </div>
          <GlassBtn
            onClick={() => setActiveTab("firebase")}
            className="shrink-0 border-amber-400/50 text-amber-800 dark:text-amber-200"
          >
            Configure Firebase
          </GlassBtn>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-2">
        <button
          type="button"
          onClick={() => setActiveTab("bookers")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "bookers"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <UserGroupIcon className="w-4 h-4" />
          Bookers
          <span
            className={`px-1.5 py-0.5 rounded-full text-[10px] ${
              activeTab === "bookers"
                ? "bg-white/20 text-white"
                : "bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300"
            }`}
          >
            {bookers.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("order-requests")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "order-requests"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <ClipboardDocumentListIcon className="w-4 h-4" />
          Order Requests
          {pendingOrdersCount !== null && (
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                activeTab === "order-requests"
                  ? "bg-white/20 text-white"
                  : pendingOrdersCount > 0
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300"
              }`}
            >
              {pendingOrdersCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("out-for-delivery")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "out-for-delivery"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <TruckIcon className="w-4 h-4" />
          Out for Delivery
          {outForDeliveryCount !== null && (
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                activeTab === "out-for-delivery"
                  ? "bg-white/20 text-white"
                  : outForDeliveryCount > 0
                    ? "bg-cyan-500/15 text-cyan-700 dark:text-cyan-300"
                    : "bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300"
              }`}
            >
              {outForDeliveryCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("shop-approvals")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "shop-approvals"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <BuildingStorefrontIcon className="w-4 h-4" />
          New Shop Approvals
          {pendingShopsCount !== null && (
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] ${
                activeTab === "shop-approvals"
                  ? "bg-white/20 text-white"
                  : pendingShopsCount > 0
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300"
              }`}
            >
              {pendingShopsCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("devices")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "devices"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <DevicePhoneMobileIcon className="w-4 h-4" />
          Paired Devices &amp; Activity
          <span
            className={`px-1.5 py-0.5 rounded-full text-[10px] ${
              activeTab === "devices"
                ? "bg-white/20 text-white"
                : "bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-300"
            }`}
          >
            {activePairingsCount}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("firebase")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "firebase"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <CloudIcon className="w-4 h-4" />
          Firebase Mailbox
          {!fbHealthy && (
            <span
              className={`w-2 h-2 rounded-full ${fbRejected ? "bg-rose-500" : "bg-amber-500"}`}
              title={fbLabel}
            />
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("routes")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "routes"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <MapIcon className="w-4 h-4" />
          Routes &amp; Areas
        </button>

        <button
          type="button"
          onClick={() => setActiveTab("field-force")}
          className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
            activeTab === "field-force"
              ? "is-active shadow-sm"
              : "text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
          }`}
        >
          <MapPinIcon className="w-4 h-4" />
          Field Force Management
        </button>
      </div>

      {/* TAB: ROUTES & AREAS */}
      {activeTab === "routes" && (
        <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading Routes &amp; Areas...</div>}>
          <BookerRoutes />
        </Suspense>
      )}

      {/* TAB: FIELD FORCE MANAGEMENT */}
      {activeTab === "field-force" && (
        <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading Field Force Management...</div>}>
          <FieldForceManagement />
        </Suspense>
      )}

      {/* TAB: ORDER REQUESTS */}
      {activeTab === "order-requests" && <BookerOrderRequests embedded />}

      {/* TAB: OUT FOR DELIVERY */}
      {activeTab === "out-for-delivery" && (
        <BookerOutForDelivery embedded onChanged={fetchTabBadges} />
      )}

      {/* TAB: NEW SHOP APPROVALS */}
      {activeTab === "shop-approvals" && <BookerShopApprovals embedded />}

      {/* TAB 1: BOOKERS */}
      {activeTab === "bookers" && (
        <GlassCard className="p-4 sm:p-5 space-y-4">
          {/* Search & Filter Bar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <GlassInput
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search bookers by name, email, or device ID…"
                className="w-full pl-9 text-xs sm:text-sm"
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: "all", label: "All" },
                { id: "paired", label: "Paired" },
                { id: "unpaired", label: "Unpaired" },
                { id: "no_pin", label: "PIN Missing" },
              ].map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setFilterMode(f.id)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                    filterMode === f.id
                      ? "bg-blue-500/15 text-blue-700 dark:text-blue-300 border border-blue-500/30"
                      : "text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 border border-transparent"
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Bookers Table */}
          <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
            <table className="index-table w-full text-sm">
              <thead>
                <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                  <th className="px-4 py-3">Booker</th>
                  <th className="px-4 py-3">4-Digit PIN</th>
                  <th className="px-4 py-3">Paired Device</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                {filteredBookers.map((b) => (
                  <tr
                    key={b.id}
                    className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-full bg-blue-500/15 text-blue-700 dark:text-blue-300 font-bold text-xs flex items-center justify-center shrink-0">
                          {initialsOf(b.name)}
                        </div>
                        <div className="min-w-0">
                          <div className="font-semibold text-gray-900 dark:text-white truncate">
                            {b.name}
                          </div>
                          <div className="text-xs text-gray-500 dark:text-slate-400 truncate">
                            {b.email}
                          </div>
                        </div>
                      </div>
                    </td>

                    <td className="px-4 py-3">
                      {b.has_pin ? (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                          <CheckCircleIcon className="w-3.5 h-3.5" />
                          PIN Set
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                          <HistoryIcon className="w-3.5 h-3.5" />
                          Not Set
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3">
                      {b.active_pairing ? (
                        <div>
                          <div className="inline-flex items-center gap-1.5 text-xs font-mono font-semibold text-gray-800 dark:text-slate-200">
                            <span className="w-2 h-2 rounded-full bg-emerald-500" />
                            {b.active_pairing.device_id}
                          </div>
                          <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">
                            Paired {formatDateTime(b.active_pairing.paired_at)}
                          </div>
                        </div>
                      ) : (
                        <span className="text-xs text-gray-400 dark:text-slate-500">
                          Not paired
                        </span>
                      )}
                    </td>

                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-2">
                        <GlassBtn
                          disabled={!canManage}
                          onClick={() => {
                            setPinBooker(b);
                            setPinInput("");
                          }}
                        >
                          <KeyIcon className="w-3.5 h-3.5" />
                          {b.has_pin ? "Change PIN" : "Set PIN"}
                        </GlassBtn>
                        <GlassBtn
                          variant="primary"
                          disabled={!canPair || qrGenerating}
                          onClick={() => handleGenerateQr(b)}
                        >
                          <BarcodeIcon className="w-3.5 h-3.5" />
                          Pair QR
                        </GlassBtn>
                        {b.active_pairing && (
                          <GlassBtn
                            disabled={!canPair}
                            onClick={() =>
                              handleRevoke({
                                id: b.active_pairing.id,
                                booker_name: b.name,
                              })
                            }
                            className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                          >
                            Revoke
                          </GlassBtn>
                        )}
                        <GlassBtn disabled={!canManage} onClick={() => openEdit(b)}>
                          <EditIcon className="w-3.5 h-3.5" />
                          Edit
                        </GlassBtn>
                        <GlassBtn
                          disabled={!canManage}
                          onClick={() => setDeleteBooker(b)}
                          className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                        >
                          <DeleteIcon className="w-3.5 h-3.5" />
                          Delete
                        </GlassBtn>
                      </div>
                    </td>
                  </tr>
                ))}

                {!filteredBookers.length && !bookersLoading && (
                  <tr>
                    <td colSpan={4} className="px-4 py-10 text-center">
                      <UserGroupIcon className="w-9 h-9 mx-auto text-gray-300 dark:text-slate-600 mb-2" />
                      <div className="text-sm font-semibold text-gray-700 dark:text-slate-300">
                        {bookers.length === 0 ? "No order bookers yet" : "No matching bookers"}
                      </div>
                      <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                        {bookers.length === 0
                          ? "Create a booker account, assign a 4-digit PIN, and generate their pairing QR."
                          : "Try clearing your search or filter."}
                      </p>
                      {bookers.length === 0 && canManage && (
                        <div className="mt-3">
                          <GlassBtn variant="primary" onClick={() => setAddOpen(true)}>
                            <PlusIcon className="w-4 h-4" />
                            Add First Booker
                          </GlassBtn>
                        </div>
                      )}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </GlassCard>
      )}

      {/* TAB 2: PAIRED DEVICES & ACTIVITY */}
      {activeTab === "devices" && (
        <div className="space-y-4">
          <GlassCard className="p-4 sm:p-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-gray-900 dark:text-white">
                  Paired Phones ({pairings.length})
                </h2>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Phones linked to order bookers. Disconnecting signs the phone out immediately; old disconnected records can be deleted.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {pairings.some((p) => p.revoked_at) && canPair && (
                  <GlassBtn
                    onClick={handleClearRevokedPairings}
                    className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                  >
                    <DeleteIcon className="w-3.5 h-3.5" />
                    Clear Old Pairings
                  </GlassBtn>
                )}
                <GlassBtn onClick={fetchStatus} disabled={statusLoading}>
                  <ArrowPathIcon className={`w-3.5 h-3.5 ${statusLoading ? "animate-spin" : ""}`} />
                  Refresh
                </GlassBtn>
              </div>
            </div>

            <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
              <table className="index-table w-full text-sm">
                <thead>
                  <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                    <th className="px-4 py-3">Booker</th>
                    <th className="px-4 py-3">Phone</th>
                    <th className="px-4 py-3">Paired On</th>
                    <th className="px-4 py-3">Last Active</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                  {pairings.map((p) => (
                    <tr key={p.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-full bg-blue-500/15 text-blue-700 dark:text-blue-300 font-bold text-[11px] flex items-center justify-center shrink-0">
                            {initialsOf(p.booker_name)}
                          </div>
                          <div className="min-w-0">
                            <div className="font-semibold text-gray-900 dark:text-white truncate">
                              {p.booker_name}
                            </div>
                            {p.booker_email && (
                              <div className="text-[11px] text-gray-500 dark:text-slate-400 truncate">
                                {p.booker_email}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-700 dark:text-slate-200"
                          title={p.device_id || ""}
                        >
                          <DevicePhoneMobileIcon className="w-4 h-4 text-gray-400 shrink-0" />
                          {formatDeviceLabel(p.device_id)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(p.paired_at)}
                      </td>
                      <td
                        className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400 whitespace-nowrap"
                        title={p.last_seen_at ? formatDateTime(p.last_seen_at) : "Never"}
                      >
                        {formatRelativeTime(p.last_seen_at)}
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {p.revoked_at ? (
                          <div>
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/25">
                              Disconnected
                            </span>
                            <div className="text-[10px] text-gray-400 dark:text-slate-500 mt-0.5">
                              {formatDateTime(p.revoked_at)}
                            </div>
                          </div>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                            Active
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        {!p.revoked_at ? (
                          <GlassBtn
                            disabled={!canPair}
                            onClick={() => handleRevoke(p)}
                            className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                          >
                            Disconnect
                          </GlassBtn>
                        ) : (
                          <GlassBtn
                            disabled={!canPair}
                            onClick={() => handleDeletePairing(p)}
                            className="text-gray-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400"
                            title="Delete old pairing"
                          >
                            <DeleteIcon className="w-3.5 h-3.5" />
                            Delete
                          </GlassBtn>
                        )}
                      </td>
                    </tr>
                  ))}
                  {!pairings.length && !statusLoading && (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-xs text-gray-500 dark:text-slate-400">
                        No phones paired yet. Generate a QR from the Bookers tab to pair a device.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </GlassCard>

          <GlassCard className="p-4 sm:p-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-gray-900 dark:text-white">
                  Recent Pairing &amp; Booker Activity
                </h2>
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Summary of recent phone pairings, verifications, and booker actions.
                </p>
              </div>
              {recentAudit.length > 0 && canPair && (
                <GlassBtn
                  onClick={handleClearAudit}
                  className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10 shrink-0"
                >
                  <DeleteIcon className="w-3.5 h-3.5" />
                  Clear Activity
                </GlassBtn>
              )}
            </div>
            {recentAudit.length > 0 ? (
              <div className="divide-y divide-gray-100 dark:divide-slate-800">
                {recentAudit.slice(0, 20).map((a) => {
                  const info = formatAuditEntry(a);
                  return (
                    <div key={a.id} className="py-2.5 flex items-center justify-between gap-3 text-xs">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                            TONE_BADGE[info.tone] || TONE_BADGE.slate
                          }`}
                        >
                          {info.label}
                        </span>
                        <span className="text-gray-700 dark:text-slate-200 font-medium truncate">
                          {info.summary}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className="text-gray-400 dark:text-slate-500 whitespace-nowrap"
                          title={formatDateTime(a.created_at)}
                        >
                          {formatRelativeTime(a.created_at)}
                        </span>
                        {canPair && (
                          <button
                            type="button"
                            onClick={() => handleDeleteAudit(a)}
                            className="p-1 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition"
                            title="Delete activity entry"
                          >
                            <DeleteIcon className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-gray-500 dark:text-slate-400">No pairing activity recorded yet.</p>
            )}
          </GlassCard>
        </div>
      )}

      {/* TAB 3: FIREBASE MAILBOX */}
      {activeTab === "firebase" && (
        <GlassCard className="p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-200/80 dark:border-slate-700/80">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CloudIcon className="w-5 h-5 text-blue-500" />
                <h2 className="text-sm font-bold text-gray-900 dark:text-white">
                  Per-Shop Firebase Mailbox
                </h2>
                {fbConnected ? (
                  <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${
                    fbHealthy
                      ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
                      : fbRejected
                        ? "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25"
                        : "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25"
                  }`}>
                    {fbHealthy
                      ? <CheckCircleIcon className="w-3.5 h-3.5" />
                      : <XCircleIcon className="w-3.5 h-3.5" />}
                    {fbLabel} — {fbStatus.project_id}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                    <XCircleIcon className="w-3.5 h-3.5" />
                    Not connected
                  </span>
                )}
              </div>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Booker phones pair and send orders through your own free Firebase project — never directly to this PC.
                The service-account key stays locked on this PC and is never sent back to the browser.
                {fbStatus?.source === "env" && " (Using server BOOKER_FIREBASE_KEY_PATH.)"}
              </p>
              {fbStatus?.last_test?.at && (
                <p className="text-xs text-gray-500 dark:text-slate-400">
                  Last connection test:{" "}
                  <span className={fbStatus.last_test.ok ? "text-emerald-600 font-semibold" : "text-rose-600 font-semibold"}>
                    {fbStatus.last_test.ok ? "Passed" : "Failed"}
                  </span>{" "}
                  — {formatDateTime(fbStatus.last_test.at)}
                  {!fbStatus.last_test.ok && fbStatus.last_test.error ? ` (${fbStatus.last_test.error})` : ""}
                </p>
              )}
            </div>

            <GlassBtn onClick={() => setShowGuide((v) => !v)} className="shrink-0">
              <BookOpenIcon className="w-4 h-4" />
              {showGuide ? "Hide Setup Guide" : "Setup Guide"}
            </GlassBtn>
          </div>

          {fbConnected && !fbHealthy && fbStatus?.health?.last_error && (
            <div className={`rounded-xl border px-4 py-3 text-xs leading-relaxed ${
              fbRejected
                ? "border-rose-300/70 dark:border-rose-800/60 bg-rose-50/90 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200"
                : "border-amber-300/70 dark:border-amber-700/60 bg-amber-50/90 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200"
            }`}>
              <strong>{fbLabel}.</strong> {fbStatus.health.last_error}
              {fbStatus.health.last_successful_contact_at && (
                <> Last successful contact: {formatDateTime(fbStatus.health.last_successful_contact_at)}.</>
              )}
            </div>
          )}

          {showGuide && (
            <div className="rounded-xl border border-blue-200/70 dark:border-blue-800/60 bg-blue-50/50 dark:bg-slate-800/60 p-4 text-xs text-gray-600 dark:text-slate-300 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <p className="font-bold text-gray-900 dark:text-white">
                  Set up your shop&apos;s Firebase project (Spark free plan, no card needed)
                </p>
                <GlassBtn onClick={() => copyText(FIRESTORE_RULES, "Firestore rules copied")}>
                  <ClipboardDocumentIcon className="w-3.5 h-3.5" />
                  Copy Rules
                </GlassBtn>
              </div>
              <ol className="list-decimal ml-4 space-y-1">
                <li>
                  Open{" "}
                  <a
                    href="https://console.firebase.google.com/"
                    target="_blank"
                    rel="noreferrer"
                    className="text-blue-600 dark:text-blue-400 hover:underline font-medium"
                  >
                    Firebase Console
                  </a>{" "}
                  → Add project → name it after your shop → turn Google Analytics off → Create.
                </li>
                <li>Build → Firestore Database → Create database → Native mode → Start in <strong>production mode</strong>.</li>
                <li>Project settings → Service accounts → Generate new private key → download the <code>.json</code> file.</li>
                <li>Project settings → Your apps → Web app (<code>&lt;/&gt;</code>) → Register → copy <code>firebaseConfig</code>.</li>
                <li>Paste both below → Save Firebase settings → Test connection.</li>
                <li>Firestore Database → Rules → paste the rules below → Publish.</li>
              </ol>
              <pre className="overflow-x-auto rounded-lg bg-slate-900 text-slate-100 p-3 text-[11px] leading-relaxed">
                {FIRESTORE_RULES}
              </pre>
            </div>
          )}

          {fbConnected && (
            <div className={`rounded-xl border p-4 sm:p-5 space-y-4 ${
              fbHealthy
                ? "border-emerald-200/80 dark:border-emerald-800/60 bg-emerald-50/60 dark:bg-emerald-950/25"
                : fbRejected
                  ? "border-rose-200/80 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/25"
                  : "border-amber-200/80 dark:border-amber-800/60 bg-amber-50/60 dark:bg-amber-950/25"
            }`}>
              <div className="grid gap-3 sm:grid-cols-3 text-xs">
                <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 border border-emerald-200/60 dark:border-emerald-800/40 p-3">
                  <div className="text-gray-500 dark:text-slate-400">Firebase Project ID</div>
                  <div className="mt-1 font-mono font-bold text-sm text-gray-900 dark:text-white truncate">
                    {fbStatus.project_id}
                  </div>
                </div>
                <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 border border-emerald-200/60 dark:border-emerald-800/40 p-3">
                  <div className="text-gray-500 dark:text-slate-400">Configuration Source</div>
                  <div className="mt-1 font-semibold text-sm text-gray-900 dark:text-white">
                    {fbStatus.source === "env" ? "Server Environment" : "Shop UI Settings"}
                  </div>
                </div>
                <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 border border-emerald-200/60 dark:border-emerald-800/40 p-3">
                  <div className="text-gray-500 dark:text-slate-400">Pairing Watcher</div>
                  <div className={`mt-1 font-semibold text-sm ${fbRejected ? "text-rose-600 dark:text-rose-400" : "text-gray-900 dark:text-white"}`}>
                    {pairingLabel}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <GlassBtn
                  onClick={handleFbTest}
                  disabled={!canPair || fbBusy !== null}
                  variant="primary"
                >
                  <SignalIcon className="w-4 h-4" />
                  {fbBusy === "test" ? "Testing…" : "Test Connection"}
                </GlassBtn>
                <GlassBtn
                  onClick={handleFbDisconnect}
                  disabled={!canPair || fbBusy !== null || fbStatus?.source !== "ui"}
                  className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                  title={
                    fbStatus?.source !== "ui"
                      ? "Configured via server environment variable"
                      : "Disconnect Firebase project"
                  }
                >
                  <XCircleIcon className="w-4 h-4" />
                  {fbBusy === "disconnect" ? "Disconnecting…" : "Disconnect"}
                </GlassBtn>
              </div>
            </div>
          )}
          {(!fbConnected || fbRejected) && (
            <div className="space-y-4">
              {fbRejected && (
                <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                  Paste a NEW service-account JSON and the web config below, then press Save.
                </p>
              )}
              <div className="grid gap-5 lg:grid-cols-2">
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs sm:text-sm font-semibold text-gray-700 dark:text-slate-200">
                      Service-account JSON
                    </label>
                    <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60 cursor-pointer transition">
                      Upload .json file
                      <input
                        type="file"
                        accept=".json,application/json"
                        className="hidden"
                        onChange={handleSaFile}
                        disabled={!canPair}
                      />
                    </label>
                  </div>
                  <textarea
                    value={saText}
                    onChange={(e) => {
                      setSaText(e.target.value);
                      setSaFileName("");
                    }}
                    rows={12}
                    disabled={!canPair}
                    placeholder='{"type": "service_account", "project_id": "…", "private_key": "-----BEGIN PRIVATE KEY-----…", "client_email": "…@….iam.gserviceaccount.com"}'
                    className="w-full min-h-[260px] rounded-xl border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-900/80 p-3.5 font-mono text-xs leading-relaxed text-gray-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 resize-y"
                  />
                  {saFileName ? (
                    <p className="text-xs text-emerald-600 dark:text-emerald-400 font-medium">
                      Loaded {saFileName}
                    </p>
                  ) : (
                    <p className="text-xs text-gray-500 dark:text-slate-400">
                      Paste the downloaded private-key JSON or upload the <code>.json</code> file above.
                    </p>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs sm:text-sm font-semibold text-gray-700 dark:text-slate-200">
                      Firebase web config (firebaseConfig)
                    </label>
                    <span className="text-[11px] text-gray-400 dark:text-slate-500">
                      JS snippet or JSON
                    </span>
                  </div>
                  <textarea
                    value={wcText}
                    onChange={(e) => setWcText(e.target.value)}
                    rows={12}
                    disabled={!canPair}
                    placeholder='Paste const firebaseConfig = { apiKey: "…", authDomain: "…", projectId: "…", … }; or JSON'
                    className="w-full min-h-[260px] rounded-xl border border-gray-300 dark:border-slate-700 bg-white dark:bg-slate-900/80 p-3.5 font-mono text-xs leading-relaxed text-gray-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 resize-y"
                  />
                  <p className="text-xs text-gray-500 dark:text-slate-400">
                    From Firebase Console → Project settings → Your apps → Web app.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <GlassBtn onClick={handleFbSave} disabled={!canPair || fbBusy !== null} variant="primary">
                  <ShieldCheckIcon className="w-4 h-4" />
                  {fbBusy === "save" ? "Connecting…" : "Save & Connect Firebase"}
                </GlassBtn>
              </div>
            </div>
          )}
        </GlassCard>
      )}

      {/* MODAL: ADD BOOKER */}
      {addOpen && (
        <div ref={addModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Add booker"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creating) setAddOpen(false);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                  <PlusIcon className="w-4 h-4" />
                </div>
                <h3 className="text-base font-bold text-gray-900 dark:text-white">Add Order Booker</h3>
              </div>
              <button
                type="button"
                onClick={() => !creating && setAddOpen(false)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreate} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  Full Name
                </label>
                <GlassInput
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Ahmed Raza"
                  disabled={!canManage || creating}
                  className="w-full"
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  Email Address
                </label>
                <GlassInput
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="e.g. ahmed@example.com"
                  disabled={!canManage || creating}
                  className="w-full"
                />
              </div>

              <p className="text-xs text-gray-500 dark:text-slate-400">
                Bookers sign in on their phone using a 4-digit PIN instead of a password. You can set the PIN right after creating the account.
              </p>

              <div className="flex items-center justify-end gap-2 pt-2">
                <GlassBtn type="button" onClick={() => setAddOpen(false)} disabled={creating}>
                  Cancel
                </GlassBtn>
                <GlassBtn type="submit" variant="primary" disabled={!canManage || creating}>
                  {creating ? "Creating…" : "Create Booker"}
                </GlassBtn>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: SET PIN */}
      {pinBooker && (
        <div ref={pinModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Set booker PIN"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !pinSaving) {
              setPinBooker(null);
              setPinInput("");
            }
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
                  <KeyIcon className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-gray-900 dark:text-white">
                    {pinBooker.has_pin ? "Change Booker PIN" : "Set Booker PIN"}
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">{pinBooker.name}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (!pinSaving) {
                    setPinBooker(null);
                    setPinInput("");
                  }
                }}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSavePin} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  4-Digit PIN
                </label>
                <div className="flex items-center gap-2">
                  <GlassInput
                    value={pinInput}
                    onChange={(e) => setPinInput(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="••••"
                    inputMode="numeric"
                    className="w-full text-center font-mono text-xl tracking-[0.5em]"
                    autoFocus
                  />
                  <GlassBtn type="button" onClick={handleSuggestPin} disabled={pinSaving} className="shrink-0">
                    Suggest
                  </GlassBtn>
                </div>
              </div>

              <p className="text-xs text-gray-500 dark:text-slate-400">
                Used to sign in on the paired phone. Trivial PINs like <code>1111</code> or <code>1234</code> are rejected.
              </p>

              <div className="flex items-center justify-between gap-2 pt-2">
                {pinBooker.has_pin ? (
                  <GlassBtn
                    type="button"
                    onClick={handleClearPin}
                    disabled={pinSaving}
                    className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                  >
                    Clear PIN
                  </GlassBtn>
                ) : (
                  <span />
                )}
                <div className="flex items-center gap-2">
                  <GlassBtn
                    type="button"
                    onClick={() => {
                      setPinBooker(null);
                      setPinInput("");
                    }}
                    disabled={pinSaving}
                  >
                    Cancel
                  </GlassBtn>
                  <GlassBtn type="submit" variant="primary" disabled={pinSaving}>
                    {pinSaving ? "Saving…" : "Save PIN"}
                  </GlassBtn>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: PAIRING QR */}
      {qr && (
        <div ref={qrModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Booker pairing QR"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQr(null);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                  <BarcodeIcon className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-gray-900 dark:text-white">
                    Pair Phone — {qr.booker?.name}
                  </h3>
                  <p className="text-xs text-gray-500 dark:text-slate-400">{qr.business_name}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setQr(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <div className="flex flex-col items-center text-center space-y-3 py-2">
              <div className="p-3 rounded-2xl bg-white border border-gray-200 shadow-sm">
                <img
                  src={qr.qr_data_url}
                  alt="Pairing QR code"
                  className="w-52 h-52 object-contain"
                />
              </div>

              <div className="space-y-1">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-gray-500 dark:text-slate-400">
                  Or enter manual code
                </div>
                <div className="flex items-center justify-center gap-2">
                  <span className="font-mono text-2xl font-extrabold tracking-[0.35em] text-gray-900 dark:text-white">
                    {qr.manual_code}
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(qr.manual_code, "Pairing code copied")}
                    className="p-1.5 rounded-lg text-gray-400 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-800"
                    title="Copy manual code"
                  >
                    <ClipboardDocumentIcon className="w-4 h-4" />
                  </button>
                </div>
              </div>

              <div
                className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold ${
                  secondsLeft === 0
                    ? "bg-rose-500/10 text-rose-600 dark:text-rose-400"
                    : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                }`}
              >
                <HistoryIcon className="w-3.5 h-3.5" />
                {secondsLeft === 0 ? "Expired — generate a fresh QR" : `Expires in ${mmss}`}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              {secondsLeft === 0 && qr.booker && (
                <GlassBtn
                  variant="primary"
                  onClick={() => handleGenerateQr(qr.booker)}
                  disabled={qrGenerating}
                >
                  <ArrowPathIcon className="w-4 h-4" />
                  Regenerate QR
                </GlassBtn>
              )}
              <GlassBtn onClick={() => setQr(null)}>Close</GlassBtn>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: EDIT BOOKER */}
      {editBooker && (
        <div ref={editModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Edit booker"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !editSaving) setEditBooker(null);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center">
                  <EditIcon className="w-4 h-4" />
                </div>
                <h3 className="text-base font-bold text-gray-900 dark:text-white">Edit Booker</h3>
              </div>
              <button
                type="button"
                onClick={() => !editSaving && setEditBooker(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  Full Name
                </label>
                <GlassInput
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                  placeholder="e.g. Ahmed Raza"
                  disabled={!canManage || editSaving}
                  className="w-full"
                  autoFocus
                />
              </div>

              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  Email Address
                </label>
                <GlassInput
                  type="email"
                  value={editEmail}
                  onChange={(e) => setEditEmail(e.target.value)}
                  placeholder="e.g. ahmed@example.com"
                  disabled={!canManage || editSaving}
                  className="w-full"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <GlassBtn type="button" onClick={() => setEditBooker(null)} disabled={editSaving}>
                  Cancel
                </GlassBtn>
                <GlassBtn type="submit" variant="primary" disabled={!canManage || editSaving}>
                  {editSaving ? "Saving…" : "Save Changes"}
                </GlassBtn>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: DELETE BOOKER — confirm what will be revoked */}
      {deleteBooker && (
        <div ref={deleteModalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Delete booker"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleteBusy) setDeleteBooker(null);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className="w-8 h-8 rounded-xl bg-rose-500/15 text-rose-600 dark:text-rose-400 flex items-center justify-center">
                  <DeleteIcon className="w-4 h-4" />
                </div>
                <h3 className="text-base font-bold text-gray-900 dark:text-white">Delete Booker</h3>
              </div>
              <button
                type="button"
                onClick={() => !deleteBusy && setDeleteBooker(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-2 text-sm text-gray-700 dark:text-slate-300">
              <p>
                Delete <span className="font-semibold text-gray-900 dark:text-white">{deleteBooker.name}</span>{" "}
                <span className="text-gray-500 dark:text-slate-400">({deleteBooker.email})</span>?
                This cannot be undone.
              </p>
              <ul className="list-disc pl-5 space-y-1 text-xs text-gray-600 dark:text-slate-400">
                {deleteBooker.active_pairing ? (
                  <li>
                    Paired phone <span className="font-mono font-semibold">{deleteBooker.active_pairing.device_id}</span> will
                    be disconnected at once — the phone signs out and must re-pair if this booker is ever
                    re-created.
                  </li>
                ) : (
                  <li>No phone is currently paired (0 paired phones).</li>
                )}
                <li>Their 4-digit PIN and shop assignments will be removed.</li>
                <li>Any unclaimed pairing codes for this booker will be deleted.</li>
              </ul>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <GlassBtn type="button" onClick={() => setDeleteBooker(null)} disabled={deleteBusy}>
                Cancel
              </GlassBtn>
              <GlassBtn
                type="button"
                onClick={handleDeleteBooker}
                disabled={!canManage || deleteBusy}
                className="bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/25"
              >
                {deleteBusy ? "Deleting…" : "Delete Booker"}
              </GlassBtn>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
