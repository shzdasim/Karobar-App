// resources/js/pages/PrintPreviews.jsx
// Print template previews — one page listing every print preview the Node
// backend serves (GET /print/thermal-preview/:template,
// /print/a4-preview/:template, /print/sticker-preview/:template?,
// /print/share-preview/:size/:template). Each preview renders a fixed
// SAMPLE invoice, never a real one.
//
// Why a page instead of a settings component: PrinterSetting.jsx already
// embeds its own thermal/A4 template thumbnails and DocumentSharingSetting
// embeds the share preview, so adding another settings section would
// duplicate them. This page is the single place to check all four preview
// families side by side — including the dosage-sticker previews, which have
// no settings home yet. The coordinator wires the route; this file only
// needs to exist.
import React, { useState } from "react";
import { IconPrinter as PrinterIcon, IconFileText as DocumentTextIcon, IconTag as TagIcon, IconShare as ShareIcon, IconEye as EyeIcon, IconExternalLink as ArrowTopRightOnSquareIcon } from "@tabler/icons-react";
import { GlassCard, GlassSectionHeader, GlassBtn } from "@/components";
import { SignedPrintPreviewFrame, fetchSignedPrintUrl } from "@/components/SignedPrintPreview.jsx";
import { printUrlViaIframe } from "@/utils/printHelper.js";

const INVOICE_TEMPLATES = [
  { id: "standard", name: "Standard", desc: "Classic layout with store branding" },
  { id: "minimal", name: "Minimal", desc: "Clean, slim receipt with essential details" },
  { id: "detailed", name: "Detailed", desc: "Full customer header, batch/expiry and remarks" },
  { id: "compact", name: "Compact", desc: "Space-saving layout, tight spacing" },
  { id: "bold", name: "Bold", desc: "High-contrast banner header, prominent totals" },
  { id: "barcode", name: "Barcode", desc: "Invoice barcode strip and per-item barcodes" },
];

const STICKER_TEMPLATES = [
  { id: "classic", name: "Classic", desc: "Bordered dosage sticker" },
  { id: "minimal", name: "Minimal", desc: "Hairline borders, uncluttered" },
  { id: "bold", name: "Bold", desc: "Dark header band, high contrast" },
  { id: "urdu_focus", name: "Urdu Focus", desc: "Large Urdu dosage line (RTL)" },
];

const SHARE_SIZES = [
  { id: "a4", name: "A4", desc: "Colour A4 share page" },
  { id: "thermal", name: "Thermal", desc: "Colour 80mm share receipt" },
];

const GROUPS = [
  {
    key: "thermal",
    title: "Thermal Receipt Previews",
    note: "58mm–80mm receipt layouts for thermal printers.",
    icon: PrinterIcon,
    url: (t) => `/print/thermal-preview/${t}`,
  },
  {
    key: "a4",
    title: "A4 Invoice Previews",
    note: "Full-page invoice layouts for A4 printers.",
    icon: DocumentTextIcon,
    url: (t) => `/print/a4-preview/${t}`,
  },
  {
    key: "sticker",
    title: "Dosage Sticker Previews",
    note: "Patient dosage stickers (sample: Augmentin 625mg, Ahmed Khan).",
    icon: TagIcon,
    url: (t) => `/print/sticker-preview/${t}`,
    templates: STICKER_TEMPLATES,
  },
  {
    key: "share",
    title: "Share Previews",
    note: "Colour share pages — pick a size, then a template.",
    icon: ShareIcon,
    url: (t, size) => `/print/share-preview/${size}/${t}`,
    sizes: SHARE_SIZES,
  },
];

export default function PrintPreviews() {
  const [selected, setSelected] = useState({
    url: "/print/thermal-preview/standard",
    label: "Thermal — Standard",
  });
  const [shareSize, setShareSize] = useState("a4");

  const openPreview = (url, label) => {
    setSelected({ url, label });
  };

  return (
    <div className="space-y-4">
      <GlassCard>
        <GlassSectionHeader title="Print Template Previews" />
        <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">
          Every preview below renders the same fixed <b>sample</b> invoice — never a real
          invoice — so you can compare templates before selecting one in Settings.
          Pick a template to preview it inline, or open it in a new tab to print it.
        </p>
      </GlassCard>

      <div className="grid gap-4 lg:grid-cols-2">
        {GROUPS.map((group) => {
          const Icon = group.icon;
          const templates = group.templates || INVOICE_TEMPLATES;
          return (
            <GlassCard key={group.key}>
              <GlassSectionHeader
                title={
                  <span className="flex items-center gap-2">
                    <Icon className="w-5 h-5" aria-hidden="true" />
                    {group.title}
                  </span>
                }
              />
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-1">{group.note}</p>

              {group.sizes && (
                <div className="flex flex-wrap gap-2 mt-3">
                  {group.sizes.map((s) => (
                    <GlassBtn
                      key={s.id}
                      variant={shareSize === s.id ? "primary" : "chip"}
                      onClick={() => setShareSize(s.id)}
                      title={s.desc}
                    >
                      {s.name}
                    </GlassBtn>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap gap-2 mt-3">
                {templates.map((t) => {
                  const url = group.url(t.id, shareSize);
                  const label = `${group.title.replace(" Previews", "")} — ${t.name}`;
                  const isActive = selected.url === url;
                  return (
                    <span key={t.id} className="inline-flex gap-1">
                      <GlassBtn
                        variant={isActive ? "primary" : "chip"}
                        onClick={() => openPreview(url, label)}
                        title={t.desc}
                      >
                        <EyeIcon className="w-4 h-4" aria-hidden="true" />
                        {t.name}
                      </GlassBtn>
                      <a
                        href="#"
                        onClick={async (e) => {
                          e.preventDefault();
                          const u = await fetchSignedPrintUrl(url).catch(() => null);
                          if (u) printUrlViaIframe(u, { title: `${t.name} preview` });
                        }}
                        className="g-btn-ghost inline-flex items-center gap-1 px-2"
                        title={`Open ${t.name} in the print popup`}
                        aria-label={`Open ${t.name} in the print popup`}
                      >
                        <ArrowTopRightOnSquareIcon className="w-4 h-4" aria-hidden="true" />
                      </a>
                    </span>
                  );
                })}
              </div>
            </GlassCard>
          );
        })}
      </div>

      <GlassCard>
        <GlassSectionHeader title={selected.label} />
        <div className="mt-3 rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden bg-white">
          <SignedPrintPreviewFrame
            key={selected.url}
            path={selected.url}
            sandbox="allow-same-origin allow-scripts"
            className="border-0 w-full"
            style={{ minHeight: "640px" }}
            title={`${selected.label} preview`}
          />
        </div>
        <div className="mt-3">
          <a
            href="#"
            onClick={async (e) => {
              e.preventDefault();
              const u = await fetchSignedPrintUrl(selected.url).catch(() => null);
              if (u) printUrlViaIframe(u, { title: selected.label });
            }}
            className="g-btn-ghost inline-flex items-center gap-2 px-3 py-2"
          >
            <ArrowTopRightOnSquareIcon className="w-4 h-4" aria-hidden="true" />
            Open {selected.label} in print popup
          </a>
        </div>
      </GlassCard>
    </div>
  );
}
