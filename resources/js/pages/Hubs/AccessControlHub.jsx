import React, { lazy } from 'react';
import { IconUsersGroup as UserGroupIcon, IconKey as KeyIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const UsersIndex = lazy(() => import('../users/index.jsx'));
const RolesIndex = lazy(() => import('../roles/index.jsx'));
const SecuritySettingsTab = lazy(() => import('@/components/settings/ModuleSettingsPanel.jsx'));

const TABS = [
  { key: 'users', label: 'Users', icon: UserGroupIcon, perms: ['user.view', 'user.manage'], component: UsersIndex },
  { key: 'roles', label: 'Roles', icon: KeyIcon, perms: ['role.view'], component: RolesIndex },
  { key: 'security', label: 'Security', icon: KeyIcon, perms: ['setting.view'], component: () => <SecuritySettingsTab module="security" /> },
];

export default function AccessControlHub() {
  return <TabbedHub tabs={TABS} defaultTab="users" />;
}
