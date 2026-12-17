// Canonical table-action icons for Karobar-App.
//
// Malik's rule: the same existing app icons everywhere. Every primary and
// More-menu table action imports from here, so View/Edit/Share/Print/Delete
// (and friends) can never drift between pages or icon sets again.
// These are the app's existing Heroicons 24 solid icons — the set already
// used across the sidebar and tables — re-exported under action names.
// Do not add outline, emoji, unicode, or hand-drawn icons for table actions.
export {
  EyeIcon as ViewIcon,
  PencilSquareIcon as EditIcon,
  ShareIcon,
  PrinterIcon as PrintIcon,
  TrashIcon as DeleteIcon,
  ClockIcon as HistoryIcon,
  ArrowUturnLeftIcon as VoidIcon,
  EllipsisVerticalIcon as MoreIcon,
  ArrowDownTrayIcon as ReceiveIcon,
  DocumentTextIcon as ReceiptsIcon,
  QrCodeIcon as BarcodeIcon,
  HomeIcon as HomeIssueIcon,
  SparklesIcon as AllocateIcon,
} from "@heroicons/react/24/solid";
