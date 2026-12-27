import React, { Suspense, lazy, useMemo } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import SettingsGearLink from '@/components/settings/SettingsGearLink.jsx';
import { IconCash as BanknotesIcon, IconBuildingBank as BuildingLibraryIcon, IconCoin as CurrencyDollarIcon, IconCalculator as CalculatorIcon } from "@tabler/icons-react";
import { usePermissions } from '@/api/usePermissions.js';

const PaymentsPage = lazy(() => import('../Payments/index.jsx'));
const CashDrawerPage = lazy(() => import('../CashDrawer/index.jsx'));
const AccountsPage = lazy(() => import('../Accounts/index.jsx'));
const ExpensesIndex = lazy(() => import('../Expenses/index.jsx'));
const AccountingPage = lazy(() => import('../Accounting/index.jsx'));

const TABS = [
  {
    key: 'payments',
    label: 'Payment Vouchers',
    icon: BanknotesIcon,
    perms: ['payment.view'],
  },
  {
    key: 'cash-drawer',
    label: 'Cash Drawer',
    icon: BanknotesIcon,
    perms: ['cash-drawer.view'],
  },
  {
    key: 'accounts',
    label: 'Financial Accounts',
    icon: BuildingLibraryIcon,
    perms: ['account.view'],
  },
  {
    key: 'expenses',
    label: 'Operating Expenses',
    icon: CurrencyDollarIcon,
    perms: ['expense.view'],
  },
  {
    key: 'accounting',
    label: 'Double-Entry & GL',
    icon: CalculatorIcon,
    perms: ['account.view', 'report.net-profit.view'],
  },
];

export default function FinanceHub() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  // Old Finance -> Tax & FBR tab now lives in Settings.
  React.useEffect(() => {
    if (searchParams.get('tab') === 'tax-fbr') navigate('/settings?tab=tax', { replace: true });
  }, [searchParams, navigate]);
  const { loading: permsLoading, has } = usePermissions();

  const visibleTabs = useMemo(() => {
    if (permsLoading) return TABS;
    return TABS.filter((t) => t.perms.some((p) => has(p)));
  }, [permsLoading, has]);

  const requestedTab = searchParams.get('tab') || 'payments';
  const activeTab = useMemo(() => {
    if (visibleTabs.some((t) => t.key === requestedTab)) return requestedTab;
    return visibleTabs[0]?.key || 'payments';
  }, [visibleTabs, requestedTab]);

  const handleTabChange = (key) => {
    setSearchParams(
      (prev) => {
        const p = new URLSearchParams(prev);
        p.set('tab', key);
        return p;
      },
      { replace: true }
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-b border-gray-200 dark:border-slate-800 pb-2">
        {visibleTabs.map((t) => {
          const Icon = t.icon;
          const isActive = activeTab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              onClick={() => handleTabChange(t.key)}
              className={`karobar-tab px-3.5 py-2 rounded-xl text-xs sm:text-sm font-semibold transition flex items-center gap-2 ${
                isActive
                  ? 'is-active shadow-sm'
                  : 'text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800'
              }`}
            >
              <Icon className="w-4 h-4" />
              {t.label}
            </button>
          );
        })}
        <SettingsGearLink tab="tax" label="Tax & FBR Settings" />
      </div>

      <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading module...</div>}>
        {activeTab === 'payments' && <PaymentsPage />}
        {activeTab === 'cash-drawer' && <CashDrawerPage />}
        {activeTab === 'accounts' && <AccountsPage />}
        {activeTab === 'expenses' && <ExpensesIndex />}
        {activeTab === 'accounting' && <AccountingPage />}
      </Suspense>
    </div>
  );
}
