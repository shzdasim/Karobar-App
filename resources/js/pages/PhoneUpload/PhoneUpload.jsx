import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconDeviceMobile as DeviceMobileIcon,
  IconQrcode as QrcodeIcon,
  IconRefresh as RefreshIcon,
  IconInbox as InboxIcon,
  IconPlugConnectedX as DisconnectIcon,
  IconCircleCheck as CheckIcon,
  IconAlertTriangle as AlertIcon,
} from "@tabler/icons-react";
import SettingsGearLink from "@/components/settings/SettingsGearLink.jsx";

// Phone Upload hub (Malik-approved design 2026-12-27): scan QR once
// per computer session, phone stays connected while this computer
// is on, uploads land in Upload Inbox for approval. Pairing is
// Admin/Manager only; New QR disconnects every phone at once.
const errText = (e, fallback) =>
  e?.response?.data?.message || e?.message || fallback;

function countdownText(iso) {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return "now";
  const s = Math.ceil(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} sec` : `${s} sec`;
}

function whenText(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

export default function PhoneUpload() {
  const [params] = useSearchParams();
  const [status, setStatus] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const timer = useRef(null);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/phone-upload/status");
      setStatus(data);
      setError("");
    } catch (e) {
      setError(errText(e, "Could not load Phone Upload."));
    }
  }, []);

  useEffect(() => {
    load();
    timer.current = setInterval(load, 3000);
    return () => clearInterval(timer.current);
  }, [load]);

  // Shortcut intent (Scan Invoice / Scan with Phone): tell the
  // connected phone which section to open first.
  useEffect(() => {
    const section = params.get("section");
    if (!section) return;
    axios.post("/api/phone-upload/intent", {
      section,
      customer_id: params.get("customer_id") || undefined,
      supplier_id: params.get("supplier_id") || undefined,
    }).then(load).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (fn, okMessage) => {
    setBusy(true);
    try {
      await fn();
      if (okMessage) toast.success(okMessage);
      await load();
    } catch (e) {
      toast.error(errText(e, "Something went wrong. Please try again."));
    } finally {
      setBusy(false);
    }
  };

  const pairing = status?.pairing;
  const phones = status?.phones || [];
  const pending = status?.pending || [];

  return (
    <div data-phone-upload-page className="p-6 space-y-4 max-w-6xl mx-auto">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2">
            <DeviceMobileIcon className="w-6 h-6" aria-hidden="true" />
            Phone Upload
          </h1>
          <p className="text-sm text-gray-600 dark:text-slate-300">
            Connect a phone once. It stays connected while this computer is on,
            and can send purchase invoices, drug licences, NTN certificates and
            other documents to the Upload Inbox.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            to="/phone-upload/inbox"
            className="inline-flex items-center gap-2 rounded-[5px] bg-[#0e7490] text-white px-4 py-2 text-sm font-semibold"
          >
            <InboxIcon className="w-4 h-4" aria-hidden="true" />
            Upload Inbox
            {status?.waiting_count > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-500 text-white">
                {status.waiting_count}
              </span>
            )}
          </Link>
          <SettingsGearLink tab="phone-upload" />
        </div>
      </div>

      {error && (
        <div className="rounded-[5px] border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {status && !status.enabled && (
        <div className="rounded-[5px] border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-4 text-sm">
          <b>Phone Upload is turned off.</b> Turn it on in{" "}
          <Link className="underline font-semibold" to="/settings?tab=phone-upload">
            Settings → Phone Upload
          </Link>
          . Uploads already in the inbox can still be approved.
        </div>
      )}

      {status?.intent && (
        <div className="rounded-[5px] border border-[#0e7490]/40 bg-cyan-50 dark:bg-cyan-950/30 p-3 text-sm">
          On the connected phone, the{" "}
          <b>{status.intent.section.replace(/_/g, " ")}</b> section is ready
          {status.intent.label ? <> for <b>{status.intent.label}</b></> : null}.
          {phones.length === 0 && " Connect a phone below first."}
        </div>
      )}

      <div className="grid md:grid-cols-2 gap-4">
        <section className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3">
          <h2 className="font-bold flex items-center gap-2">
            <QrcodeIcon className="w-5 h-5" aria-hidden="true" /> Connect a phone
          </h2>
          {!status ? (
            <p className="text-sm text-gray-500">Loading…</p>
          ) : !status.can_pair ? (
            <p className="text-sm text-gray-600 dark:text-slate-300">
              Only <b>Admin or Manager</b> can connect a phone. Ask them to open
              this page. You can still approve uploads in the Upload Inbox if
              you have that permission.
            </p>
          ) : !status.enabled ? (
            <p className="text-sm text-gray-600 dark:text-slate-300">
              Turn Phone Upload on in Settings first.
            </p>
          ) : pairing ? (
            <>
              <ol className="text-sm space-y-1 list-decimal pl-5">
                <li>Keep the phone and this computer on the same Wi-Fi.</li>
                <li>Scan this QR code with the phone camera.</li>
                <li>Type the 6-digit code on the phone.</li>
                <li>Approve the phone here. One time only.</li>
              </ol>
              {pairing.qr_data_url ? (
                <img
                  src={pairing.qr_data_url}
                  alt="Phone Upload QR code"
                  data-phone-upload-qr
                  className="w-56 h-56 mx-auto rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white p-2"
                />
              ) : (
                <p className="text-sm text-red-600">
                  No Wi-Fi/LAN address found on this computer. Connect the PC and
                  phone to the same Wi-Fi, or use the phone hotspot.
                </p>
              )}
              <div className="text-center">
                <div className="text-xs text-gray-500">
                  6-digit code (changes every 10 minutes
                  {pairing.code_expires_at
                    ? ` · new code in ${countdownText(pairing.code_expires_at)}`
                    : ""})
                </div>
                <div data-phone-upload-code className="text-4xl font-extrabold tracking-[0.3em]">
                  {pairing.code}
                </div>
              </div>
              {pairing.ip_changed && (
                <p className="text-sm text-amber-700 dark:text-amber-300 flex gap-2">
                  <AlertIcon className="w-5 h-5 shrink-0" aria-hidden="true" />
                  This computer's Wi-Fi address changed. Phones may not reach it.
                  Show a new QR code below and connect phones again.
                </p>
              )}
              {!pairing.https && (
                <p className="text-sm text-amber-700 dark:text-amber-300">
                  Secure phone connection could not start
                  {pairing.https_error ? ` (${pairing.https_error})` : ""}. Android
                  may still work; iPhone may refuse. Check that nothing else is
                  using the phone connection port, then reload this page.
                </p>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (window.confirm("Show a new QR code? This disconnects every connected phone at once. Phones connect again with the new QR and code.")) {
                    act(() => axios.post("/api/phone-upload/pairing/new-qr"),
                      "New QR code shown. All phones disconnected.");
                  }
                }}
                className="inline-flex items-center gap-2 rounded-[5px] border border-gray-300 dark:border-slate-600 px-4 py-2 text-sm font-semibold disabled:opacity-50"
              >
                <RefreshIcon className="w-4 h-4" aria-hidden="true" />
                New QR (disconnects all phones)
              </button>
              <p className="text-xs text-gray-500">
                Works while this computer is on. After a restart, connect phones
                once with the new QR. Failed uploads stay safe on the phone with
                a Retry button.
              </p>
            </>
          ) : null}
        </section>

        <section className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3">
          <h2 className="font-bold">Connected phones</h2>
          {pending.length > 0 && (
            <div className="space-y-2">
              {pending.map((p) => (
                <div
                  key={p.id}
                  data-phone-upload-pending
                  className="rounded-[5px] border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3"
                >
                  <p className="text-sm">
                    <b>{p.phone_name}</b> wants to connect. Check the phone is
                    yours, then approve
                    {p.expires_at
                      ? <> within <b>{countdownText(p.expires_at)}</b></>
                      : null}.
                  </p>
                  <div className="flex gap-2 mt-2">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act(
                        () => axios.post(`/api/phone-upload/pairing/${p.id}/approve`),
                        `${p.phone_name} connected.`)}
                      className="rounded-[5px] bg-[#0e7490] text-white px-4 py-2 text-sm font-semibold disabled:opacity-50"
                    >
                      Approve phone
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act(
                        () => axios.post(`/api/phone-upload/pairing/${p.id}/reject`),
                        "Phone not approved.")}
                      className="rounded-[5px] border border-gray-300 dark:border-slate-600 px-4 py-2 text-sm font-semibold disabled:opacity-50"
                    >
                      Do not approve
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {phones.length === 0 ? (
            <p className="text-sm text-gray-600 dark:text-slate-300">
              No phone connected yet.
            </p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-slate-800">
              {phones.map((phone) => (
                <li key={phone.id} className="py-3 flex items-start justify-between gap-3">
                  <div className="text-sm">
                    <div className="font-semibold flex items-center gap-2">
                      <CheckIcon className="w-4 h-4 text-green-600" aria-hidden="true" />
                      {phone.name}
                    </div>
                    <div className="text-gray-500">
                      Connected since {whenText(phone.paired_at)}
                      {phone.last_upload_at
                        ? ` · last upload ${whenText(phone.last_upload_at)}`
                        : " · no upload yet"}
                    </div>
                  </div>
                  {status?.can_pair && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`Disconnect ${phone.name}? It stops uploading at once. Queued uploads stay on that phone.`)) {
                          act(() => axios.delete(`/api/phone-upload/phones/${phone.id}`),
                            `${phone.name} disconnected.`);
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-[5px] border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold disabled:opacity-50"
                    >
                      <DisconnectIcon className="w-4 h-4" aria-hidden="true" />
                      Disconnect
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-gray-500">
            Phones can only send documents and see their own upload status.
            They never see balances, prices or customer phone/NTN numbers.
          </p>
        </section>
      </div>
    </div>
  );
}
