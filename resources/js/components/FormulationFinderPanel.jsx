import React, { useState } from 'react';
import axios from 'axios';
import toast from 'react-hot-toast';
import { IconFlask as BeakerIcon, IconSearch as MagnifyingGlassIcon, IconRosetteDiscountCheck as CheckBadgeIcon, IconShieldCheck as ShieldCheckIcon, IconExternalLink as ArrowTopRightOnSquareIcon, IconCirclePlus as PlusCircleIcon, IconWorld as GlobeAltIcon, IconBox as CubeIcon } from "@tabler/icons-react";

const CACHE_KEY = 'karobar_formulation_finder_cache';
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

function loadCachedSearch() {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.savedAt || Date.now() - parsed.savedAt > CACHE_TTL_MS) {
      sessionStorage.removeItem(CACHE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export default function FormulationFinderPanel({ isDark = false, isUr = false, onNavigate = null }) {
  const initialCache = loadCachedSearch();
  const [query, setQuery] = useState(() => initialCache?.query || '');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(() => initialCache?.result || null);
  const [error, setError] = useState(null);

  const handleSearch = async (e) => {
    if (e) e.preventDefault();
    const q = query.trim();
    if (!q) return toast.error(isUr ? 'براہ کرم فارمولیشن درج کریں' : 'Please enter a formulation to search.');
    setLoading(true);
    setError(null);
    try {
      const res = await axios.post('/api/cube/formulation-search', { formulation: q });
      setResult(res.data);
      try {
        sessionStorage.setItem(
          CACHE_KEY,
          JSON.stringify({ query: q, result: res.data, savedAt: Date.now() })
        );
      } catch {
        /* ignore storage quota */
      }
    } catch (err) {
      setError(err?.response?.data?.message || 'Formulation search failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleAddDemand = (item) => {
    const requestedName = item.generic_formulation
      ? `${item.brand_name} (${item.generic_formulation})`
      : item.brand_name;
    const notes = [
      item.generic_formulation ? `Formulation: ${item.generic_formulation}` : '',
      item.manufacturer ? `Mfr: ${item.manufacturer}` : '',
      item.dosage_form ? `Form: ${item.dosage_form}` : '',
      item.source ? `Source: ${item.source}` : '',
    ].filter(Boolean).join(' · ');

    const payload = {
      prefillId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      product_id: item.id || null,
      requested_name: requestedName,
      requested_quantity: 1,
      notes,
      brand_name: item.manufacturer || item.brand_name || '',
    };

    try {
      sessionStorage.setItem('karobar_prefill_demand', JSON.stringify(payload));
      window.dispatchEvent(new CustomEvent('karobar-prefill-demand', { detail: payload }));
    } catch {
      /* ignore storage error */
    }

    if (onNavigate) {
      onNavigate('/user-demands/create');
    }
    toast.success(`Added "${item.brand_name}" to the Demand form.`);
  };

  const summary = result?.verification_summary;

  return (
    <div
      dir={isUr ? 'rtl' : 'ltr'}
      className={`guide-bot-drawer-body p-3.5 space-y-3.5 ${isDark ? 'bg-slate-950/40' : 'bg-slate-50/50'}`}
    >
      {/* Search Header Card */}
      <div className={`p-3 rounded-2xl border space-y-2.5 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
        <div className="flex items-center gap-2">
          <div
            className="w-8 h-8 rounded-xl flex items-center justify-center text-white shrink-0"
            style={{ backgroundColor: 'var(--color-brand-primary)' }}
          >
            <BeakerIcon className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <h4 className="text-xs font-extrabold text-slate-900 dark:text-white">
              {isUr ? 'فارمولیشن فائنڈر (دوہری تصدیق شدہ)' : 'Formulation Finder (Double-Verified)'}
            </h4>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {isUr
                ? 'سافٹ ویئر اور آن لائن دونوں میں درست فارمولیشن والی ادویات تلاش کریں'
                : 'Searches your software inventory & online registries with 2-stage verification'}
            </p>
          </div>
        </div>

        <form onSubmit={handleSearch} className="flex gap-1.5">
          <div className="relative flex-1">
            <MagnifyingGlassIcon className="w-4 h-4 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={isUr ? 'مثلاً Paracetamol, Amoxicillin 500mg...' : 'e.g. Paracetamol, Amoxicillin + Clavulanic Acid...'}
              className={`w-full pl-8 pr-3 py-2 rounded-xl border text-xs outline-none ${
                isDark
                  ? 'bg-slate-950 border-slate-700 text-white placeholder-slate-500'
                  : 'bg-slate-50 border-slate-200 text-slate-900 placeholder-slate-400'
              }`}
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            style={{ backgroundColor: 'var(--color-brand-primary)' }}
            className="px-3.5 py-2 rounded-xl text-xs font-bold text-white shadow-sm hover:opacity-95 disabled:opacity-60 shrink-0 cursor-pointer"
          >
            {loading ? (isUr ? 'تلاش...' : 'Verifying...') : (isUr ? 'تلاش کریں' : 'Search')}
          </button>
        </form>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-600 dark:text-red-300">
          {error}
        </div>
      )}

      {result && (
        <>
          {/* Double-Verification Summary */}
          <div className={`p-2.5 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-[11px] ${
            isDark ? 'bg-emerald-950/25 border-emerald-800/60 text-emerald-200' : 'bg-emerald-50/80 border-emerald-200 text-emerald-900'
          }`}>
            <div className="flex items-center gap-1.5 font-bold">
              <ShieldCheckIcon className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>
                Double-Verified for &ldquo;{result.query}&rdquo;
                {summary?.ai_double_verified ? ' (AI QA + Token Check)' : ' (Ingredient Token Check)'}
              </span>
            </div>
            <div className="flex items-center gap-2 font-mono text-[10px]">
              <span>Software: <strong>{summary?.local_count || 0}</strong></span>
              <span>Online: <strong>{summary?.online_verified_count || 0}</strong></span>
              {summary?.online_rejected_count > 0 && (
                <span className="text-amber-700 dark:text-amber-300">
                  Filtered false: <strong>{summary.online_rejected_count}</strong>
                </span>
              )}
            </div>
          </div>

          {/* Section 1: In Your Software */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-700 dark:text-slate-200">
              <CubeIcon className="w-4 h-4" style={{ color: 'var(--color-brand-primary)' }} />
              <span>In Your Software ({result.local_results?.length || 0})</span>
            </div>

            {!result.local_results?.length ? (
              <div className={`p-3 rounded-xl border text-xs text-slate-500 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                No matching products found in your local inventory.
              </div>
            ) : (
              <div className="space-y-1.5">
                {result.local_results.map((p) => (
                  <div
                    key={p.id}
                    className={`p-2.5 rounded-xl border flex items-start justify-between gap-2 ${
                      isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-bold text-slate-900 dark:text-white">{p.name}</span>
                        <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                          p.verification?.status === 'verified_exact'
                            ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                            : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                        }`}>
                          {p.verification?.status === 'verified_exact' ? 'Exact Match' : `${p.verification?.score}% Match`}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Formula: <span className="font-medium text-slate-700 dark:text-slate-200">{p.formulation || '—'}</span>
                        {p.brand_name ? ` · ${p.brand_name}` : ''}
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                        Stock: <strong>{p.quantity}</strong> · Sale: {p.pack_sale_price ?? p.unit_sale_price ?? '—'}
                        {p.rack ? ` · Rack: ${p.rack}` : ''}
                      </div>
                    </div>
                    {onNavigate && (
                      <button
                        type="button"
                        onClick={() => onNavigate(`/products/${p.id}/edit`)}
                        className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 shrink-0 inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Open</span>
                        <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Section 2: Online Verified Brands */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-extrabold text-slate-700 dark:text-slate-200">
              <GlobeAltIcon className="w-4 h-4 text-blue-600 dark:text-blue-400" />
              <span>Online Verified Brands ({result.online_results?.length || 0})</span>
            </div>

            {!result.online_results?.length ? (
              <div className={`p-3 rounded-xl border text-xs text-slate-500 ${isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'}`}>
                No verified online brands returned (check internet or Cube AI settings).
              </div>
            ) : (
              <div className="space-y-1.5">
                {result.online_results.map((item, idx) => (
                  <div
                    key={`${item.brand_name}-${idx}`}
                    className={`p-2.5 rounded-xl border flex items-start justify-between gap-2 ${
                      isDark ? 'bg-slate-900 border-slate-800' : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-xs font-bold text-slate-900 dark:text-white">{item.brand_name}</span>
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                          <CheckBadgeIcon className="w-3 h-3" />
                          Verified
                        </span>
                        <span className="px-1.5 py-0.5 rounded text-[10px] bg-blue-500/10 text-blue-700 dark:text-blue-300">
                          {item.source}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        {item.generic_formulation}
                        {item.manufacturer ? ` · ${item.manufacturer}` : ''}
                        {item.dosage_form ? ` · ${item.dosage_form}` : ''}
                      </div>
                      {item.verification?.note && (
                        <div className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5">
                          {item.verification.note}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleAddDemand(item)}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-blue-50 hover:bg-blue-100 dark:bg-blue-900/30 dark:hover:bg-blue-900/50 text-blue-700 dark:text-blue-300 shrink-0 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <PlusCircleIcon className="w-3.5 h-3.5" />
                      <span>Demand</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
