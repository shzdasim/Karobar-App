import React, { lazy } from 'react';
import { IconHandStop as HandRaisedIcon, IconClipboardCheck as ClipboardDocumentCheckIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const UserDemandsIndex = lazy(() => import('../UserDemand/index.jsx'));
const PurchaseOrders = lazy(() => import('../PurchaseOrders.jsx'));

const TABS = [
  { key: 'user-demands', label: 'User Demands', icon: HandRaisedIcon, perms: ['user-demands.view'], component: UserDemandsIndex },
  { key: 'purchase-orders', label: 'Purchase Orders', icon: ClipboardDocumentCheckIcon, perms: ['purchase-order.view'], component: PurchaseOrders },
];

export default function PurchasingHub() {
  return <TabbedHub tabs={TABS} defaultTab="user-demands" />;
}
