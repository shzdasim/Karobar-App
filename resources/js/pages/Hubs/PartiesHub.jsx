import React, { lazy } from 'react';
import { IconUserPlus as UserPlusIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const Customers = lazy(() => import('../Customers/index.jsx'));
const Doctors = lazy(() => import('../Doctors/index.jsx'));

const TABS = [
  { key: 'customers', label: 'Customers', icon: UserPlusIcon, perms: ['customer.view'], component: Customers },
  { key: 'doctors', label: 'Doctors', icon: UserPlusIcon, perms: ['doctor.view'], component: Doctors },
];

export default function PartiesHub() {
  return <TabbedHub tabs={TABS} defaultTab="customers" />;
}
