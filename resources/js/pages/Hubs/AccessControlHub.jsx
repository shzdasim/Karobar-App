import React, { lazy } from 'react';
import { IconUsersGroup as UserGroupIcon, IconKey as KeyIcon } from "@tabler/icons-react";
import TabbedHub from '@/components/TabbedHub.jsx';

const UsersIndex = lazy(() => import('../users/index.jsx'));
const RolesIndex = lazy(() => import('../roles/index.jsx'));

const TABS = [
  { key: 'users', label: 'Users', icon: UserGroupIcon, perms: ['user.view', 'user.manage'], component: UsersIndex },
  { key: 'roles', label: 'Roles', icon: KeyIcon, perms: ['role.view'], component: RolesIndex },
];

export default function AccessControlHub() {
  return <TabbedHub tabs={TABS} defaultTab="users" gearTab="security" gearLabel="Security Settings" redirects={{ security: '/settings?tab=security' }} />;
}
