// Canonical table-action icons for Karobar-App.
//
// Malik's rule: the same existing app icons everywhere. Every primary and
// More-menu table action imports from here, so View/Edit/Share/Print/Delete
// (and friends) can never drift between pages or icon sets again.
// These are the app's existing Heroicons 24 solid icons — the set already
// used across the sidebar and tables — re-exported under action names.
// Do not add outline, emoji, unicode, or hand-drawn icons for table actions.
export { IconEye as ViewIcon, IconPencil as EditIcon, IconShare as ShareIcon, IconPrinter as PrintIcon, IconTrash as DeleteIcon, IconClock as HistoryIcon, IconArrowBackUp as VoidIcon, IconDotsVertical as MoreIcon, IconDownload as ReceiveIcon, IconFileText as ReceiptsIcon, IconQrcode as BarcodeIcon, IconHome as HomeIssueIcon, IconSparkles as AllocateIcon } from "@tabler/icons-react";
