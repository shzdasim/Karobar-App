import React, { Suspense, lazy, useMemo } from 'react';
import { IconFileInvoice as DocumentCurrencyDollarIcon, IconBuildingStore as BuildingStorefrontIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';
import { useSaleSystem } from '@/context/SaleSystemContext.jsx';

const IndexSaleInvoice = lazy(() => import('../SaleInvoice/Index.jsx'));

const RetailTab = () => (
  <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading Sale Invoices...</div>}>
    <IndexSaleInvoice key="retail" defaultSaleType="retail" />
  </Suspense>
);

const WholesaleTab = () => (
  <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading Wholesale Invoices...</div>}>
    <IndexSaleInvoice key="wholesale" defaultSaleType="wholesale" />
  </Suspense>
);

export default function SalesHub() {
  const { hasWholesale } = useSaleSystem();

  const tabs = useMemo(() => {
    const list = [
      {
        key: 'retail',
        label: 'Sale Invoices',
        icon: DocumentCurrencyDollarIcon,
        perms: ['sale-invoice.view'],
        component: RetailTab,
      },
    ];
    if (hasWholesale) {
      list.push({
        key: 'wholesale',
        label: 'Wholesale Invoices',
        icon: BuildingStorefrontIcon,
        perms: ['sale-invoice.view'],
        component: WholesaleTab,
      });
    }
    return list;
  }, [hasWholesale]);

  return <TabbedHub tabs={tabs} defaultTab="retail" gearTab="sales" redirects={{ settings: '/settings?tab=sales' }} />;
}
