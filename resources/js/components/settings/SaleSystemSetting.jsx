// resources/js/components/settings/SaleSystemSetting.jsx
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { GlassInput } from "@/components/Glass.jsx";
import { IconShoppingCart as ShoppingCartIcon, IconCash as BanknotesIcon, IconScale as ScaleIcon, IconCheck as CheckIcon, IconRosetteDiscountCheck as CheckBadgeIcon, IconTrendingUp as ArrowTrendingUpIcon, IconInfoCircle as InformationCircleIcon, IconFlask as BeakerIcon, IconBuildingStore as BuildingStorefrontIcon } from "@tabler/icons-react";

// Feature sets shown for each sale system mode
const FEATURES = {
  retail: {
    icon: BanknotesIcon,
    title: 'Retail Only',
    tagline: 'Simple counter sales — one price per product',
    description:
      'Best for walk-in / counter businesses. One selling price per product and a clean, fast sale invoice workflow with no wholesale clutter.',
    bullets: [
      'Single selling price for every product',
      'Clean, fast sale invoice entry',
      'No wholesale price columns (pack / unit / margin %)',
      'No wholesale actions on the sale invoice list',
      'Hides wholesale-only pages and routes',
    ],
  },
  wholesale: {
    icon: ScaleIcon,
    title: 'Wholesale Only',
    tagline: 'Bulk / B2B sales — no retail counter',
    description:
      'Best for distribution businesses that sell only in bulk. Wholesale pricing and per-customer wholesale price memory, with retail counter sales hidden.',
    bullets: [
      'Wholesale price per product — pack, unit & wholesale margin %',
      'Per-customer wholesale price memory (last price + discount)',
      'Wholesale / bulk sale invoices and customer ledgers',
      'Retail sale actions hidden',
    ],
  },
  retail_wholesale: {
    icon: ScaleIcon,
    title: 'Retail + Wholesale',
    tagline: 'Full functionality — retail and bulk sales together',
    description:
      'Best for businesses that also sell in bulk. Adds wholesale pricing, wholesale invoices and full wholesale customer support while keeping all retail features.',
    bullets: [
      'Everything in Retail Only',
      'Wholesale price per product — pack, unit & wholesale margin %',
      'Wholesale / bulk sale invoices',
      'Wholesale columns in purchase invoice entry for accurate stock & margin',
      'Full wholesale customer support with ledgers',
    ],
  },
};

// Shop type choices shown for each kind of store
const SHOP_TYPES = {
  pharmacy: {
    icon: BeakerIcon,
    title: 'Pharmacy',
    tagline: 'Medicine, controlled items & prescription sales',
    description:
      'Best for medical / pharmacy stores. Unlocks pharmacy-specific fields like product formulation, the narcotic / controlled-product flag, and Doctor & Patient name fields on sale invoices.',
    bullets: [
      'Formulation field on product entry',
      'Narcotic / controlled-product flag',
      'Doctor & Patient name fields on sale invoices',
      'Doctor / Patient shown in search & reports',
    ],
  },
  general_store: {
    icon: BuildingStorefrontIcon,
    title: 'General Store',
    tagline: 'Everyday retail goods — no pharmacy-specific fields',
    description:
      'Best for general / grocery / non-pharmacy stores. Hides pharmacy-only fields so product entry and sale invoices stay clean and focused on standard pricing and stock.',
    bullets: [
      'No formulation field on product entry',
      'No narcotic / controlled-product flag',
      'No Doctor / Patient fields on sale invoices',
      'Clean, generic sale invoice workflow',
    ],
  },
};

function ChoiceGroup({ name, legend, options, selectedKey, onSelect, disableInputs, optionsClass = "settings-options-2" }) {
  return (
    <div className="settings-field">
      <span className="settings-label">{legend}</span>
      <div className={`settings-options ${optionsClass}`}>
        {Object.entries(options).map(([key, option]) => {
          const Icon = option.icon;
          const isActive = selectedKey === key;
          return (
            <label key={key} className={`settings-option ${isActive ? "is-active" : ""}`}>
              <input
                type="radio"
                name={name}
                value={key}
                checked={isActive}
                onChange={onSelect}
                disabled={disableInputs}
                className="sr-only"
              />

              <span className="settings-option-head">
                <Icon aria-hidden="true" />
                <span className="settings-option-title">{option.title}</span>
                {isActive && (
                  <CheckIcon
                    aria-hidden="true"
                    style={{ color: "var(--workspace-accent)", marginLeft: "auto" }}
                  />
                )}
              </span>

              <span className="settings-option-tagline">{option.tagline}</span>
              <span className="settings-option-note">{option.description}</span>

              <ul className="settings-bullets">
                {option.bullets.map((bullet, i) => (
                  <li key={i}>
                    <CheckIcon aria-hidden="true" />
                    <span>{bullet}</span>
                  </li>
                ))}
              </ul>
            </label>
          );
        })}
      </div>
    </div>
  );
}

// One channel switch. Retail and Wholesale are independent on/off
// features; the saved sale_system is derived from the two switches and
// both can never be off (the last ON switch is locked with an explanation).
function ChannelToggle({ channel, title, tagline, on, locked, disabled, onToggle, onText, offText, icon: Icon }) {
  return (
    <div className={`settings-option ${on ? "is-active" : ""}`} data-testid={`sale-channel-${channel}`}>
      <span className="settings-option-head">
        <Icon aria-hidden="true" />
        <span className="settings-option-title">{title}</span>
        <span className="settings-chip" style={{ "--settings-chip": on ? "var(--color-primary)" : "var(--workspace-muted, #64748b)", marginLeft: "auto" }}>
          {on ? "ON" : "OFF"}
        </span>
      </span>
      <span className="settings-option-tagline">{tagline}</span>
      <span className="settings-option-note">{on ? onText : offText}</span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`${title} ${on ? "on" : "off"}`}
        data-testid={`sale-channel-${channel}-switch`}
        disabled={disabled || locked}
        onClick={() => onToggle(channel, !on)}
        className="settings-channel-switch"
        style={{
          justifySelf: "start", minWidth: 132, padding: "8px 14px", borderRadius: 999,
          border: "1px solid var(--workspace-border)", fontWeight: 800, fontSize: 13,
          cursor: disabled || locked ? "not-allowed" : "pointer",
          opacity: disabled || locked ? 0.65 : 1,
          background: on ? "var(--workspace-accent)" : "var(--workspace-reading-fill)",
          color: on ? "#fff" : "var(--workspace-ink)",
        }}
      >
        {on ? `Turn ${title} OFF` : `Turn ${title} ON`}
      </button>
      {locked && (
        <span className="settings-hint">At least one channel must stay ON — turn the other channel on first if you want to switch this one off.</span>
      )}
    </div>
  );
}

export default function SaleSystemSetting({
  form,
  handleSaleSystemChange,
  handleShopTypeChange,
  handleChange,
  setForm,
  disableInputs,
}) {
  const {
    saleSystem: activeSaleSystem,
    hasRetail,
    hasWholesale,
    isWholesaleOnly,
    shopType: activeShopType,
    isPharmacy,
    loading: saleSystemLoading,
  } = useSaleSystem();

  const handleLicenceChange =
    handleChange ||
    ((e) => setForm?.((s) => ({ ...s, [e.target.name]: e.target.value })));

  // Pending selection (from the settings form) falls back to the saved system
  const selected = form?.sale_system || activeSaleSystem || 'retail_wholesale';
  const retailOn = selected !== 'wholesale';
  const wholesaleOn = selected !== 'retail';
  const pendingLabel = retailOn && wholesaleOn ? 'Retail + Wholesale' : wholesaleOn ? 'Wholesale Only' : 'Retail Only';
  const toggleChannel = (channel, nextOn) => {
    const nextRetail = channel === 'retail' ? nextOn : retailOn;
    const nextWholesale = channel === 'wholesale' ? nextOn : wholesaleOn;
    if (!nextRetail && !nextWholesale) return; // cannot both be off
    const value = nextRetail && nextWholesale ? 'retail_wholesale' : nextWholesale ? 'wholesale' : 'retail';
    handleSaleSystemChange?.({ target: { name: 'sale_system', value } });
  };

  // Pending shop type falls back to the saved shop type
  const selectedShopType = form?.shop_type || activeShopType || 'pharmacy';

  const activeLabel = isWholesaleOnly
    ? 'Wholesale Only'
    : hasWholesale
      ? 'Retail + Wholesale'
      : 'Retail Only';
  const activeShopTypeLabel = isPharmacy ? 'Pharmacy' : 'General Store';
  const activeNote = isWholesaleOnly
    ? 'Wholesale only — bulk sales with per-customer price memory; retail counter sales are hidden.'
    : hasWholesale
      ? 'Wholesale is enabled — you can sell both retail and in bulk.'
      : 'Retail only — wholesale columns and bulk sale actions are hidden.';

  return (
    <>
      {/* ===== Header + currently active ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <ShoppingCartIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Sale System Configuration</h2>
              <p className="settings-block-note">
                Turn Retail and Wholesale on or off, and choose your shop type (pharmacy / general store).
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <div className="settings-field">
            <span className="settings-label">Currently active</span>
            <div className="flex flex-wrap items-center gap-3">
              {saleSystemLoading ? (
                <span className="settings-hint">Loading…</span>
              ) : (
                <>
                  <span
                    className="settings-chip"
                    style={{ "--settings-chip": "var(--color-primary)" }}
                  >
                    <CheckBadgeIcon aria-hidden="true" />
                    {activeLabel}
                  </span>
                  <span
                    className="settings-chip"
                    style={{ "--settings-chip": "var(--color-secondary)" }}
                  >
                    <CheckBadgeIcon aria-hidden="true" />
                    {activeShopTypeLabel}
                  </span>
                  <span className="settings-hint">{activeNote}</span>
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ===== Mode selection ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <ScaleIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Sale Channels — Retail / Wholesale</h2>
              <p className="settings-block-note">
                Switch each channel on or off. Changes apply across the app once you press Save Settings.
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <div className="settings-field">
            <span className="settings-label">Turn each sale channel on or off</span>
            <p className="settings-hint">
              Retail and Wholesale are separate features. Turn on only what your shop does — one, or both.
              Both cannot be off. Nothing is deleted when you turn a channel off: old invoices stay, you just
              cannot create new ones in that channel and its screens are hidden.
            </p>
            <div className="settings-options settings-options-2">
              <ChannelToggle
                channel="retail" title="Retail" icon={BanknotesIcon}
                tagline="Counter sales to walk-in customers (SI- invoices)"
                on={retailOn} locked={retailOn && !wholesaleOn} disabled={disableInputs}
                onToggle={toggleChannel}
                onText="ON: retail invoice + Barcode POS are available, one selling price per product."
                offText="OFF: retail invoice and Barcode POS are hidden and new retail sales are blocked."
              />
              <ChannelToggle
                channel="wholesale" title="Wholesale" icon={ScaleIcon}
                tagline="Bulk / B2B sales to named customers (WS- invoices)"
                on={wholesaleOn} locked={wholesaleOn && !retailOn} disabled={disableInputs}
                onToggle={toggleChannel}
                onText="ON: wholesale invoice is available with pack/unit prices and per-customer price memory."
                offText="OFF: wholesale invoice and wholesale price columns are hidden and new wholesale sales are blocked."
              />
            </div>
            <p className="settings-hint" data-testid="sale-system-pending">
              After saving: <strong>{pendingLabel}</strong>
              {selected !== activeSaleSystem ? ' (changed — press Save Settings to apply)' : ''}
            </p>
          </div>
        </div>
      </div>

      {/* ===== Retail / wholesale licences ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <CheckBadgeIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Retail / Wholesale Licences</h2>
              <p className="settings-block-note">
                Separate licence numbers for each sale channel. Leave a field
                empty if that channel has no separate licence.
              </p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <div className="settings-fields">
            {hasRetail !== false && selected !== 'wholesale' && (
              <div className="settings-field">
                <label className="settings-label" htmlFor="setting-retail-licence">
                  Retail Licence Number
                </label>
                <GlassInput
                  id="setting-retail-licence"
                  type="text"
                  name="retail_license_number"
                  value={form?.retail_license_number || ""}
                  onChange={handleLicenceChange}
                  disabled={disableInputs}
                  placeholder="e.g. 05-352-0067-12345P"
                  className="w-full"
                />
              </div>
            )}
            {selected !== 'retail' && (
              <div className="settings-field">
                <label className="settings-label" htmlFor="setting-wholesale-licence">
                  Wholesale Licence Number
                </label>
                <GlassInput
                  id="setting-wholesale-licence"
                  type="text"
                  name="wholesale_license_number"
                  value={form?.wholesale_license_number || ""}
                  onChange={handleLicenceChange}
                  disabled={disableInputs}
                  placeholder="e.g. 05-352-0067-67890W"
                  className="w-full"
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ===== Shop type selection ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <BeakerIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Shop Type</h2>
              <p className="settings-block-note">
                Pharmacy fields stay available only for medical stores.
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <ChoiceGroup
            name="shop_type"
            legend="Choose a shop type"
            options={SHOP_TYPES}
            selectedKey={selectedShopType}
            onSelect={handleShopTypeChange}
            disableInputs={disableInputs}
          />
        </div>
      </div>

      {/* ===== What changes when you switch ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <ArrowTrendingUpIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">What changes when you switch</h2>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <div className="settings-tiles">
            <div className="settings-tile">
              <div className="settings-tile-title">
                <BanknotesIcon aria-hidden="true" />
                Retail Only mode shows you
              </div>
              <ul className="settings-bullets">
                {[
                  'Single selling price per product',
                  'Clean sale invoice — no wholesale unit / pack / margin columns',
                  'Only retail actions on the sale invoice list',
                  'Wholesale-only routes stay hidden / blocked',
                ].map((item, i) => (
                  <li key={i}>
                    <CheckIcon aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="settings-tile">
              <div className="settings-tile-title">
                <ScaleIcon aria-hidden="true" />
                Retail + Wholesale mode adds
              </div>
              <ul className="settings-bullets">
                {[
                  'Wholesale price per product — pack, unit & margin %',
                  'Wholesale columns inside purchase invoice entry',
                  'Wholesale / bulk sale invoices and extra list actions',
                  'Full wholesale customer workflow with ledgers',
                ].map((item, i) => (
                  <li key={i}>
                    <CheckIcon aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>

          <div className="settings-note">
            <InformationCircleIcon aria-hidden="true" />
            <div>
              <span className="settings-note-title">How this works</span>
              Your selection is saved together with the rest of your settings. It takes effect immediately across
              the whole app — forms, invoice lists and pages adapt to the mode you choose. Use Retail + Wholesale
              if you sell in bulk; switch to Retail Only for a simpler, counter-only workflow.
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
