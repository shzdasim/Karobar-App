import React, { Suspense, lazy, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { IconCalculator as CalculatorIcon, IconFileInvoice as DocumentCurrencyDollarIcon, IconFileText as DocumentTextIcon, IconCash as BanknotesIcon, IconClipboard as ClipboardDocumentIcon, IconClipboardList as ClipboardDocumentListIcon, IconArrowBackUp as ArrowUturnLeftIcon, IconArrowBackUp as ArrowUturnDownIcon, IconBox as CubeIcon, IconClock as ClockIcon, IconArrowsExchange as ArrowsRightLeftIcon, IconFlask as BeakerIcon, IconChartBar as ChartBarIcon, IconGift as GiftIcon, IconScale as ScaleIcon } from "@tabler/icons-react";
import { usePermissions } from '@/api/usePermissions.js';
import { useSaleSystem } from '@/context/SaleSystemContext.jsx';
import { usePageTitle } from '@/utils/usePageTitle.js';

const NetProfitReport = lazy(() => import('./NetProfitReport.jsx'));
const TaxReturnReport = lazy(() => import('./TaxReturnReport.jsx'));
const CostOfSaleReport = lazy(() => import('./CostOfSaleReport.jsx'));
const CostOfSaleDetailReport = lazy(() => import('./CostOfSaleDetailReport.jsx'));
const SaleDetailReport = lazy(() => import('./SaleDetailReport.jsx'));
const PurchaseDetailReport = lazy(() => import('./PurchaseDetailReport.jsx'));
const CurrentStockReport = lazy(() => import('./CurrentStockReport.jsx'));
const ProductComprehensiveReport = lazy(() => import('./ProductComprehensiveReport.jsx'));
const NearExpiryProductReport = lazy(() => import('./NearExpiryProductReport.jsx'));
const StockAdjustmentReport = lazy(() => import('./StockAdjustmentReport.jsx'));
const NarcoticsReport = lazy(() => import('./NarcoticsReport.jsx'));
const PrescriptionsReport = lazy(() => import('./PrescriptionsReport.jsx'));
const MissingReports = lazy(() => import('./MissingReports.jsx'));
const LoyaltyReport = lazy(() => import('./LoyaltyReport.jsx'));
const AdvanceTaxReport = lazy(() => import('./AdvanceTaxReport.jsx'));
const ZakatReport = lazy(() => import('./ZakatReport.jsx'));

const REPORT_CATEGORIES = [
  { key: 'financial', label: 'Financial & Tax' },
  { key: 'sales-purchases', label: 'Sales, Purchases & Returns' },
  { key: 'inventory', label: 'Inventory & Stock' },
];

const REPORTS = [
  // Financial & Tax
  { key: 'net-profit', category: 'financial', label: 'Net Profit (P&L)', icon: CalculatorIcon, perms: ['report.net-profit.view'] },
  { key: 'tax-return', category: 'financial', label: 'Statutory Tax Return', icon: DocumentCurrencyDollarIcon, perms: ['report.net-profit.view', 'report.sale-detail.view', 'account.view'] },
  { key: 'cost-of-sale', category: 'sales-purchases', label: 'Cost of Sale', icon: CalculatorIcon, perms: ['report.cost-of-sale.view'] },
  { key: 'cost-of-sale-detail', category: 'sales-purchases', label: 'Cost of Sale Detail', icon: DocumentTextIcon, perms: ['report.cost-of-sale-detail.view'] },
  { key: 'outstanding-aging', category: 'financial', label: 'Outstanding Aging', icon: BanknotesIcon, perms: ['report.outstanding-aging.view'] },
  { key: 'loyalty', category: 'financial', label: 'Loyalty Points', icon: GiftIcon, perms: ['report.net-profit.view', 'report.sale-detail.view'], loyaltyOnly: true },
  { key: 'advance-tax', category: 'financial', label: 'Advance Tax 236H', icon: DocumentCurrencyDollarIcon, perms: ['advance-tax.view', 'advance-tax.manage', 'report.net-profit.view'] },
  { key: 'zakat', category: 'financial', label: 'Zakat', icon: ScaleIcon, perms: ['zakat.view', 'zakat.manage'] },
  // Sales, Purchases & Returns
  { key: 'sale-detail', category: 'sales-purchases', label: 'Sale Detail', icon: DocumentCurrencyDollarIcon, perms: ['report.sale-detail.view'] },
  { key: 'purchase-detail', category: 'sales-purchases', label: 'Purchase Detail', icon: ClipboardDocumentIcon, perms: ['report.purchase-detail.view'] },
  { key: 'purchase-summary', category: 'sales-purchases', label: 'Purchase Summary', icon: ClipboardDocumentListIcon, perms: ['report.purchase-summary.view'] },
  { key: 'sale-returns', category: 'sales-purchases', label: 'Sale Returns', icon: ArrowUturnLeftIcon, perms: ['report.sale-returns.view'] },
  { key: 'purchase-returns', category: 'sales-purchases', label: 'Purchase Returns', icon: ArrowUturnDownIcon, perms: ['report.purchase-returns.view'] },
  // Inventory & Stock
  { key: 'current-stock', category: 'inventory', label: 'Current Stock', icon: CubeIcon, perms: ['report.current-stock.view'] },
  { key: 'reorder', category: 'inventory', label: 'Low Stock & Reorder', icon: CubeIcon, perms: ['report.reorder.view'] },
  { key: 'product-comprehensive', category: 'inventory', label: 'Product Comprehensive', icon: ChartBarIcon, perms: ['report.product-comprehensive.view'] },
  { key: 'near-expiry-product', category: 'inventory', label: 'Near Expiry Product', icon: ClockIcon, perms: ['report.near-expiry-product.view'] },
  { key: 'stock-adjustment', category: 'inventory', label: 'Stock Adjustment', icon: ArrowsRightLeftIcon, perms: ['report.stock-adjustment.view'] },
  { key: 'narcotics', category: 'inventory', label: 'Narcotics Register', icon: BeakerIcon, perms: ['report.narcotics.view'] },
  { key: 'prescriptions', category: 'inventory', label: 'Prescriptions', icon: ClipboardDocumentListIcon, perms: ['report.prescriptions.view'] },
];

export default function ReportsCenter({ category = 'financial' }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const { loading: permsLoading, has } = usePermissions();
  const { loyaltyEnabled } = useSaleSystem();

  const categoryMeta = REPORT_CATEGORIES.find((c) => c.key === category) || REPORT_CATEGORIES[0];

  const visibleReports = useMemo(() => {
    const inCat = REPORTS.filter(
      (r) => r.category === categoryMeta.key && (!r.loyaltyOnly || loyaltyEnabled)
    );
    if (permsLoading) return inCat;
    return inCat.filter((r) => r.perms.some((p) => has(p)));
  }, [permsLoading, has, categoryMeta.key, loyaltyEnabled]);

  const requestedTab = searchParams.get('tab');
  const activeReport = useMemo(() => {
    return visibleReports.find((r) => r.key === requestedTab) || visibleReports[0] || null;
  }, [visibleReports, requestedTab]);

  const selectReport = (key) => {
    setSearchParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.delete('from');
        p.delete('to');
        p.set('tab', key);
        return p;
      },
      { replace: true }
    );
  };

  const activeKey = activeReport?.key;
  usePageTitle(activeReport ? `${activeReport.label} Report - Karobar App` : null);

  return (
    <div className="space-y-4">
      {/* Sub-Report Tabs for Active Category */}
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-2">
        {visibleReports.map((r) => {
          const Icon = r.icon;
          const isActive = activeKey === r.key;
          return (
            <button
              key={r.key}
              type="button"
              onClick={() => selectReport(r.key)}
              style={
                isActive
                  ? { backgroundColor: 'var(--color-brand-primary)' }
                  : undefined
              }
              className={`px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
                isActive
                  ? 'text-white shadow-sm'
                  : 'text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              {r.label}
            </button>
          );
        })}
      </div>

      {/* Report Content — renders page UI immediately; data loads only when user clicks Load Report */}
      <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading report...</div>}>
        {activeKey === 'net-profit' && <NetProfitReport />}
        {activeKey === 'tax-return' && <TaxReturnReport />}
        {activeKey === 'cost-of-sale' && <CostOfSaleReport />}
        {activeKey === 'cost-of-sale-detail' && <CostOfSaleDetailReport />}
        {activeKey === 'outstanding-aging' && <MissingReports type="outstanding-aging" />}
        {activeKey === 'sale-detail' && <SaleDetailReport />}
        {activeKey === 'purchase-detail' && <PurchaseDetailReport />}
        {activeKey === 'purchase-summary' && <MissingReports type="purchase-summary" />}
        {activeKey === 'sale-returns' && <MissingReports type="sale-returns" />}
        {activeKey === 'purchase-returns' && <MissingReports type="purchase-returns" />}
        {activeKey === 'current-stock' && <CurrentStockReport />}
        {activeKey === 'reorder' && <MissingReports type="reorder" />}
        {activeKey === 'product-comprehensive' && <ProductComprehensiveReport />}
        {activeKey === 'near-expiry-product' && <NearExpiryProductReport />}
        {activeKey === 'stock-adjustment' && <StockAdjustmentReport />}
        {activeKey === 'narcotics' && <NarcoticsReport />}
        {activeKey === 'prescriptions' && <PrescriptionsReport />}
        {activeKey === 'loyalty' && loyaltyEnabled && <LoyaltyReport />}
        {activeKey === 'advance-tax' && <AdvanceTaxReport />}
        {activeKey === 'zakat' && <ZakatReport />}
      </Suspense>
    </div>
  );
}
