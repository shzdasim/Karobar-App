// resources/js/components/PageSearchModal.jsx
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";
import React, { useState, useEffect, useRef, useMemo } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconHome as HomeIcon, IconUser as UserIcon, IconBox as CubeIcon, IconBolt as BoltIcon, IconLayoutGrid as Squares2X2Icon, IconTag as TagIcon, IconTruck as TruckIcon, IconUserPlus as UserPlusIcon, IconQrcode as QrCodeIcon, IconFileInvoice as DocumentCurrencyDollarIcon, IconBuildingStore as BuildingStorefrontIcon, IconClipboardList as ClipboardDocumentListIcon, IconClipboardCheck as ClipboardDocumentCheckIcon, IconArrowBackUp as ArrowUturnLeftIcon, IconArrowBackUp as ArrowUturnDownIcon, IconClock as ClockIcon, IconHandStop as HandRaisedIcon, IconArrowsExchange as ArrowsRightLeftIcon, IconShieldExclamation as ShieldExclamationIcon, IconUsers as UsersIcon, IconCash as BanknotesIcon, IconBuildingBank as BuildingLibraryIcon, IconCoin as CurrencyDollarIcon, IconCalculator as CalculatorIcon, IconUsersGroup as UserGroupIcon, IconChartBar as ChartBarIcon, IconFileText as DocumentTextIcon, IconClipboard as ClipboardDocumentIcon, IconSettings as Cog6ToothIcon, IconKey as KeyIcon, IconServer as ServerIcon, IconArrowRight as ArrowRightIcon, IconMessages as ChatBubbleLeftRightIcon, IconMapPin as MapPinIcon, IconRoute as RouteIcon, IconBuilding as BuildingIcon, IconBook as BookOpenIcon, IconInfoCircle as InfoCircleIcon, IconShoppingBag as ShoppingBagIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions.js";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { useTheme } from "@/context/ThemeContext.jsx";

export default function PageSearchModal({ isOpen, onClose }) {
  const modalRef = useModalFocusTrap({ isOpen, onClose, autoFocus: false });
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const { loading: permsLoading, has } = usePermissions();
  const { hasWholesale, hasDistribution } = useSaleSystem();
  const { isDark } = useTheme();

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const inputRef = useRef(null);
  const rowRefs = useRef([]);
  const mouseDownTargetRef = useRef(null);

  const allPages = useMemo(
    () => [
      // Overview
      {
        name: "Dashboard",
        path: "/dashboard",
        section: "Overview",
        keywords: "home main overview stats summary",
        icon: HomeIcon,
      },
      {
        name: "Profile",
        path: "/profile",
        section: "Overview",
        keywords: "account my profile password user",
        icon: UserIcon,
      },

      // Items & Masters
      {
        name: "Products",
        path: "/products",
        section: "Inventory",
        keywords: "items medicine inventory catalog list",
        icon: CubeIcon,
        perm: "product.view",
      },
      {
        name: "Add Product",
        path: "/products/create",
        section: "Inventory",
        keywords: "new product create item medicine",
        icon: CubeIcon,
        perm: "product.create",
      },
      {
        name: "Product Batches",
        path: "/product-batches",
        section: "Inventory",
        keywords: "batches workbench lot expiry",
        icon: BoltIcon,
        permAny: ["product.view", "product.update", "batch-expiry.view"],
      },
      {
        name: "Categories",
        path: "/categories",
        section: "Inventory",
        keywords: "product categories groups",
        icon: Squares2X2Icon,
        perm: "category.view",
      },
      {
        name: "Brands",
        path: "/brands",
        section: "Inventory",
        keywords: "company manufacturer brand",
        icon: TagIcon,
        perm: "brand.view",
      },
      {
        name: "Suppliers",
        path: "/catalog-masters?tab=suppliers",
        section: "Inventory",
        keywords: "vendors distributors supplier",
        icon: TruckIcon,
        perm: "supplier.view",
      },
      {
        name: "Customers",
        path: "/parties?tab=customers",
        section: "Customers & Pharmacy",
        keywords: "clients buyers patients customer",
        icon: UserPlusIcon,
        perm: "customer.view",
      },
      {
        name: "Doctors",
        path: "/parties?tab=doctors",
        section: "Customers & Pharmacy",
        keywords: "doctors doctor",
        icon: UserPlusIcon,
        perm: "doctor.view",
      },
      {
        name: "Barcode Labels",
        path: "/barcode-labels",
        section: "Inventory",
        keywords: "barcode labels print stickers studio",
        icon: QrCodeIcon,
        permAny: ["barcode.view", "barcode.print"],
      },

      // Invoices
      {
        name: "Barcode POS",
        path: "/sale-invoices/pos",
        section: "Sales",
        keywords: "pos terminal point of sale counter billing",
        icon: QrCodeIcon,
        permAny: ["barcode-pos.view", "barcode-pos.create"],
      },
      {
        name: "Sale Invoices",
        path: "/sale-invoices",
        section: "Sales",
        keywords: "sales bills invoices list retail",
        icon: DocumentCurrencyDollarIcon,
        perm: "sale-invoice.view",
      },
      {
        // City Pharmacy customer-app desk — always listed with
        // permission, mirroring the sidebar (utils/navigation.js).
        name: "Online Orders",
        path: "/online-orders",
        section: "Sales",
        keywords: "online orders customer app delivery pickup prescription",
        icon: ShoppingBagIcon,
        permAny: ["customer_app.orders.view", "customer_app.orders.manage"],
      },
      {
        name: "Create Retail Sale Invoice",
        path: "/sale-invoices/create/retail",
        section: "Sales",
        keywords: "new sale invoice retail bill create",
        icon: DocumentCurrencyDollarIcon,
        perm: "sale-invoice.create",
      },
      ...(hasWholesale
        ? [
            {
              name: "Wholesale Invoices",
              path: "/sale-invoices?tab=wholesale",
              section: "Sales",
              keywords: "wholesale sales b2b invoices list",
              icon: BuildingStorefrontIcon,
              perm: "sale-invoice.view",
            },
            {
              name: "Create Wholesale Invoice",
              path: "/sale-invoices/create/wholesale",
              section: "Sales",
              keywords: "new wholesale sale invoice create b2b",
              icon: BuildingStorefrontIcon,
              perm: "sale-invoice.create",
            },
          ]
        : []),
      {
        name: "Purchase Invoices",
        path: "/purchase-invoices",
        section: "Purchases",
        keywords: "purchases bills grn buying list",
        icon: ClipboardDocumentListIcon,
        perm: "purchase-invoice.view",
      },
      {
        name: "Create Purchase Invoice",
        path: "/purchase-invoices/create",
        section: "Purchases",
        keywords: "new purchase invoice bill add stock",
        icon: ClipboardDocumentListIcon,
        perm: "purchase-invoice.create",
      },
      {
        name: "Purchase Orders",
        path: "/purchasing?tab=purchase-orders",
        section: "Purchases",
        keywords: "po purchase orders procurement",
        icon: ClipboardDocumentCheckIcon,
        perm: "purchase-order.view",
      },
      {
        name: "Smart Order Forecast",
        path: "/purchase-orders/forecast",
        section: "Purchases",
        keywords: "forecast smart order reorder purchase planning",
        icon: ClipboardDocumentCheckIcon,
        perm: "purchase-order.view",
      },
      {
        name: "Create Purchase Order",
        path: "/purchase-orders/create",
        section: "Purchases",
        keywords: "new po create purchase order",
        icon: ClipboardDocumentCheckIcon,
        perm: "purchase-order.create",
      },

      // Returns
      {
        name: "Sale Returns",
        path: "/sale-returns",
        section: "Sales",
        keywords: "customer return refund sale returns",
        icon: ArrowUturnLeftIcon,
        perm: "sale-return.view",
      },
      {
        name: "Create Sale Return",
        path: "/sale-returns/create",
        section: "Sales",
        keywords: "new sale return customer refund",
        icon: ArrowUturnLeftIcon,
        perm: "sale-return.create",
      },
      {
        name: "Purchase Returns",
        path: "/purchase-returns",
        section: "Purchases",
        keywords: "supplier return debit note purchase returns",
        icon: ArrowUturnDownIcon,
        perm: "purchase-return.view",
      },
      {
        name: "Create Purchase Return",
        path: "/purchase-returns/create",
        section: "Purchases",
        keywords: "new purchase return supplier return",
        icon: ArrowUturnDownIcon,
        perm: "purchase-return.create",
      },

      // Stock & Inventory
      {
        name: "Batch & Expiry",
        path: "/batch-expiry",
        section: "Inventory",
        keywords: "expiry tracking near expired batches",
        icon: ClockIcon,
        perm: "batch-expiry.view",
      },
      {
        name: "User Demands",
        path: "/purchasing?tab=user-demands",
        section: "Purchases",
        keywords: "demands requests missing items",
        icon: HandRaisedIcon,
        perm: "user-demands.view",
      },
      {
        name: "New Product Demand",
        path: "/user-demands/create",
        section: "Purchases",
        keywords: "create demand request product",
        icon: HandRaisedIcon,
        perm: "user-demands.create",
      },
      {
        name: "Stock Adjustments",
        path: "/stock-operations?tab=stock-adjustments",
        section: "Inventory",
        keywords: "inventory adjustment stock correction",
        icon: ArrowsRightLeftIcon,
        perm: "stock-adjustment.view",
      },
      {
        name: "Add Stock Adjustment",
        path: "/stock-adjustments/create",
        section: "Inventory",
        keywords: "new stock adjustment create",
        icon: ArrowsRightLeftIcon,
        perm: "stock-adjustment.create",
      },
      {
        name: "Stocktake Sessions",
        path: "/stock-operations?tab=stocktake-sessions",
        section: "Inventory",
        keywords: "audit physical count stocktake",
        icon: ClipboardDocumentCheckIcon,
        perm: "stocktake.view",
      },
      {
        name: "New Stocktake Session",
        path: "/stocktake-sessions/create",
        section: "Inventory",
        keywords: "create stocktake session physical count",
        icon: ClipboardDocumentCheckIcon,
        perm: "stocktake.create",
      },
      {
        name: "Quarantine & Disposal",
        path: "/stock-operations?tab=stock-disposals",
        section: "Inventory",
        keywords: "damaged expired disposal quarantine writeoff",
        icon: ShieldExclamationIcon,
        perm: "stock-disposal.view",
      },
      {
        name: "New Disposal",
        path: "/stock-disposals/create",
        section: "Inventory",
        keywords: "create stock disposal quarantine",
        icon: ShieldExclamationIcon,
        perm: "stock-disposal.create",
      },

      // Finance & Ledgers
      {
        name: "Customer Ledger",
        path: "/customer-ledger",
        section: "Finance & Ledgers",
        keywords: "udhar udhaar khata receivables customer statement balance ledger",
        icon: UsersIcon,
        perm: "customer-ledger.view",
      },
      {
        name: "Supplier Ledger",
        path: "/supplier-ledger",
        section: "Finance & Ledgers",
        keywords: "payables supplier statement balance ledger",
        icon: BuildingStorefrontIcon,
        perm: "supplier-ledger.view",
      },
      {
        name: "Payments",
        path: "/finance?tab=payments",
        section: "Finance & Ledgers",
        keywords: "receipts payments vouchers cash bank",
        icon: BanknotesIcon,
        perm: "payment.view",
      },
      {
        name: "Cash Drawer",
        path: "/finance?tab=cash-drawer",
        section: "Finance & Ledgers",
        keywords: "till shift register cash drawer float",
        icon: BanknotesIcon,
        perm: "cash-drawer.view",
      },
      {
        name: "Cash & Bank",
        path: "/finance?tab=accounts",
        section: "Finance & Ledgers",
        keywords: "cash bank accounts wallets balances cash in hand",
        icon: BuildingLibraryIcon,
        perm: "account.view",
      },
      {
        name: "Expenses",
        path: "/finance?tab=expenses",
        section: "Finance & Ledgers",
        keywords: "expenses kharcha bills utility rent vouchers",
        icon: CurrencyDollarIcon,
        perm: "expense.view",
      },
      {
        name: "Accounting",
        path: "/finance?tab=accounting",
        section: "Finance & Ledgers",
        keywords: "general ledger journal entries trial balance chart of accounts",
        icon: CalculatorIcon,
        permAny: ["account.view", "report.net-profit.view"],
      },
      {
        name: "Employees, Salary & Advance Money",
        path: "/hr-payroll",
        section: "HR",
        keywords: "tankhwah tankha employees salary payroll advances commissions attendance",
        icon: UserGroupIcon,
        permAny: ["expense.view", "account.view", "user.view"],
      },

      // Reports
      {
        name: "Net Profit (P&L)",
        path: "/reports/net-profit",
        section: "Reports",
        keywords: "profit and loss income statement report",
        icon: CalculatorIcon,
        perm: "report.net-profit.view",
      },
      {
        name: "Statutory Tax Return",
        path: "/reports/tax-return",
        section: "Reports",
        keywords: "gst tax return report",
        icon: DocumentCurrencyDollarIcon,
        permAny: ["report.net-profit.view", "report.sale-detail.view", "account.view"],
      },
      {
        name: "Cost of Sale",
        path: "/reports/cost-of-sale",
        section: "Reports",
        keywords: "cogs cost of sale report",
        icon: CalculatorIcon,
        perm: "report.cost-of-sale.view",
      },
      {
        name: "Cost of Sale Detail",
        path: "/reports/cost-of-sale-detail",
        section: "Reports",
        keywords: "cogs detail cost of sale detail report",
        icon: DocumentTextIcon,
        perm: "report.cost-of-sale-detail.view",
      },
      {
        name: "Outstanding Aging",
        path: "/reports/outstanding-aging",
        section: "Reports",
        keywords: "aging receivables payables overdue report",
        icon: BanknotesIcon,
        perm: "report.outstanding-aging.view",
      },
      {
        name: "Sale Detail Report",
        path: "/reports/sale-detail",
        section: "Reports",
        keywords: "sales report detail",
        icon: DocumentCurrencyDollarIcon,
        perm: "report.sale-detail.view",
      },
      {
        name: "Purchase Detail Report",
        path: "/reports/purchase-detail",
        section: "Reports",
        keywords: "purchases report detail",
        icon: ClipboardDocumentIcon,
        perm: "report.purchase-detail.view",
      },
      {
        name: "Purchase Summary Report",
        path: "/reports/purchase-summary",
        section: "Reports",
        keywords: "purchase summary report",
        icon: ClipboardDocumentListIcon,
        perm: "report.purchase-summary.view",
      },
      {
        name: "Sale Returns Report",
        path: "/reports/sale-returns",
        section: "Reports",
        keywords: "sale returns report",
        icon: ArrowUturnLeftIcon,
        perm: "report.sale-returns.view",
      },
      {
        name: "Purchase Returns Report",
        path: "/reports/purchase-returns",
        section: "Reports",
        keywords: "purchase returns report",
        icon: ArrowUturnDownIcon,
        perm: "purchase-return.view",
        permAny: ["report.purchase-returns.view", "purchase-return.view"],
      },
      {
        name: "Current Stock Report",
        path: "/reports/current-stock",
        section: "Reports",
        keywords: "inventory valuation current stock report",
        icon: CubeIcon,
        perm: "report.current-stock.view",
      },
      {
        name: "Low Stock & Reorder",
        path: "/reports/reorder",
        section: "Reports",
        keywords: "low stock reorder shortage report",
        icon: ChartBarIcon,
        perm: "report.reorder.view",
      },
      {
        name: "Product Comprehensive",
        path: "/reports/product-comprehensive",
        section: "Reports",
        keywords: "product comprehensive history ledger report",
        icon: ClipboardDocumentListIcon,
        perm: "report.product-comprehensive.view",
      },
      {
        name: "Near Expiry Product",
        path: "/reports/near-expiry-product",
        section: "Reports",
        keywords: "near expiry product report",
        icon: ClockIcon,
        perm: "report.near-expiry-product.view",
      },
      {
        name: "Stock Adjustment Report",
        path: "/reports/stock-adjustment",
        section: "Reports",
        keywords: "stock adjustment report",
        icon: ArrowsRightLeftIcon,
        perm: "report.stock-adjustment.view",
      },

      // Distribution-only pages: searchable exactly when the paid
      // add-on is enabled (entitled + Distribution/Both mode) — the
      // same gate as the sidebar and DistributionGuard. In Retail
      // they never appear (no locked teasers, no bounce to Settings).
      ...(hasDistribution
        ? [
            {
              name: "Towns, Blocks & Zones",
              path: "/distribution/towns",
              section: "Distribution",
              keywords: "distribution town area route city block zone blocks zones route tree pd2010",
              icon: MapPinIcon,
              perm: "distribution.view",
            },
            {
              name: "Salesmen & Routes",
              path: "/distribution/salesmen",
              section: "Distribution",
              keywords: "distribution salesman salesmen supply man route recovery",
              icon: RouteIcon,
              perm: "distribution.view",
            },
            {
              name: "Companies (Principals)",
              path: "/distribution/companies",
              section: "Distribution",
              keywords: "distribution company principal manufacturer claim",
              icon: BuildingIcon,
              perm: "distribution.view",
            },
            {
              name: "Supply / Gatepass",
              path: "/distribution/supply",
              section: "Distribution",
              keywords: "distribution supply gatepass challan delivery builty freight packing load sheet carton backorder",
              icon: TruckIcon,
              perm: "gatepass.view",
            },
            {
              name: "Schemes & Rates",
              path: "/distribution/schemes",
              section: "Distribution",
              keywords: "distribution scheme rates bonus buy get free price list rest bonus late discount declaration special rate",
              icon: TagIcon,
              perm: "schemes.view",
            },
            {
              name: "Recovery",
              path: "/distribution/recovery",
              section: "Distribution",
              keywords: "distribution recovery udhar udhaar collection town zone block wise day wise wasooli khata",
              icon: BanknotesIcon,
              perm: "recovery.view",
            },
            {
              name: "Company Claims",
              path: "/distribution/claims",
              section: "Distribution",
              keywords: "distribution company claims expiry damage rate difference scheme shortage settlement credit note",
              icon: DocumentCurrencyDollarIcon,
              perm: "claims.view",
            },
            {
              name: "Company Ledger",
              path: "/distribution/company-ledger",
              section: "Distribution",
              keywords: "distribution company ledger principal companys payable claims receivable purchase allocation opening balance",
              icon: BuildingIcon,
              perm: "distribution.company_ledger",
            },
            {
              name: "Med Reps & Doctors",
              path: "/distribution/med-reps",
              section: "Distribution",
              keywords: "distribution med rep medical rep doctor clinic visit spo commission pmdc samples",
              icon: UsersIcon,
              perm: "distribution.medrep.view",
            },
            {
              name: "SPO Orders",
              path: "/distribution/med-reps?tab=spo",
              section: "Distribution",
              keywords: "distribution spo order special promotion convert invoice",
              icon: ClipboardDocumentListIcon,
              perm: "distribution.medrep.view",
            },
            {
              name: "Group Reports",
              path: "/distribution/reports",
              section: "Distribution",
              keywords: "distribution group reports sales by town zone block salesman company profit aging compare",
              icon: ChartBarIcon,
              perm: "distribution.reports.view",
            },
            {
              name: "Sales Matrix",
              path: "/distribution/reports/matrix",
              section: "Distribution",
              keywords: "distribution sales matrix who buys what stopped buying zero buyer product customer company",
              icon: ChartBarIcon,
              perm: "reports.matrix",
            },
            {
              name: "Bonus & Hidden Discount",
              path: "/distribution/reports/scheme-cost",
              section: "Distribution",
              keywords: "distribution bonus hidden discount scheme cost true cost net rate margin rest bonus due",
              icon: TagIcon,
              perm: "reports.scheme_cost",
            },
            {
              name: "Period Comparison",
              path: "/distribution/reports/compare",
              section: "Distribution",
              keywords: "distribution period comparison week month quarter growth variance recovery profit",
              icon: ChartBarIcon,
              perm: "reports.compare",
            },
            {
              name: "Retail vs Wholesale",
              path: "/distribution/reports/mode-picture",
              section: "Distribution",
              keywords: "retail vs wholesale mode picture split margin due credit bills",
              icon: ChartBarIcon,
              perm: "reports.mode_picture",
            },
            {
              name: "Urdu Reports",
              path: "/distribution/urdu-reports",
              section: "Distribution",
              keywords: "distribution urdu reports rtl print sales purchase stock ledger recovery daybook",
              icon: ChartBarIcon,
              perm: "printing.urdu_reports",
            },
            {
              name: "Company Excel Formats",
              path: "/distribution/excel-formats",
              section: "Distribution",
              keywords: "distribution company excel formats principal format builder xlsx csv",
              icon: ChartBarIcon,
              perm: "distribution.excel_formats",
            },
            {
              name: "Warranty Splitting",
              path: "/distribution/warranty",
              section: "Distribution",
              keywords: "warranty split groups months serial card guarantee",
              icon: ChartBarIcon,
              perm: "sales.warranty",
            },
            {
              name: "Cheque Register",
              path: "/distribution/cheques",
              section: "Distribution",
              keywords: "cheque register received deposited cleared bounced deposit slip due",
              icon: ChartBarIcon,
              perm: "money.cheques",
            },
            {
              name: "Samples Register",
              path: "/distribution/samples",
              section: "Distribution",
              keywords: "samples register doctor rep company expiry fefo free",
              icon: ChartBarIcon,
              perm: "distribution.samples",
            },
            {
              name: "Shift Sales",
              path: "/distribution/shifts",
              section: "Distribution",
              keywords: "shift sales float counted variance z report counter",
              icon: ChartBarIcon,
              perm: "money.shifts",
            },
            {
              name: "Invoice Book Serials",
              path: "/distribution/invoice-books",
              section: "Distribution",
              keywords: "invoice book serials missing gap audit cancelled duplicate",
              icon: ChartBarIcon,
              perm: "sales.invoice_books",
            },
            {
              name: "Principal Excel Pack",
              path: "/distribution/excel-pack",
              section: "Distribution",
              keywords: "distribution principal excel pack company xlsx monthly report summary sales stock expiry claims",
              icon: ChartBarIcon,
              perm: "excel_pack.view",
            },
            {
              name: "Start Empty",
              path: "/distribution/start-empty",
              section: "Distribution",
              keywords: "distribution start empty trial setup wizard go live checklist your data",
              icon: ClipboardDocumentCheckIcon,
              perm: "distribution.view",
            },
          ]
        : []),

      // Both-modes distribution pages (retail-available by design,
      // matching their route guards): period close, Urdu printing,
      // day book, dead stock, help & training.
      {
        name: "Period Close",
        path: "/distribution/period-close",
        section: "Finance & Ledgers",
        keywords: "period close month close year close lock locked opening balance unlock",
        icon: ClockIcon,
        permAny: ["period.view", "account.view"],
      },
      {
        name: "Urdu Printing",
        path: "/distribution/urdu-printing",
        section: "Finance & Ledgers",
        keywords: "urdu printing invoice bill recovery ledger stock print language nastaliq",
        icon: DocumentTextIcon,
        permAny: ["urdu_print.view", "setting.view"],
      },
      {
        name: "Day Book & Cash Book",
        path: "/distribution/books",
        section: "Finance & Ledgers",
        keywords: "day book cash book roz namcha day close counted cash",
        icon: ClipboardDocumentListIcon,
        perm: "books.view",
      },
      {
        name: "Dead Stock",
        path: "/distribution/dead-stock",
        section: "Inventory",
        keywords: "dead stock slow stock not selling sleeping stock",
        icon: CubeIcon,
        perm: "dead-stock.view",
      },
      {
        name: "Help & Training",
        path: "/distribution/help",
        section: "System",
        keywords: "help training manual urdu help guide about version update",
        icon: BookOpenIcon,
        permAny: ["sale-invoice.view", "distribution.view", "setting.view"],
      },

      // Tools
      {
        name: "Phone Upload",
        path: "/phone-upload",
        section: "Tools",
        keywords: "phone upload qr connect mobile camera document licence ntn",
        icon: QrCodeIcon,
        permAny: ["phone_upload.view", "phone_upload.manage", "purchase-invoice.create", "distribution.documents.view", "distribution.documents.manage"],
      },
      {
        name: "Upload Inbox",
        path: "/phone-upload/inbox",
        section: "Tools",
        keywords: "upload inbox waiting approve phone documents",
        icon: ClipboardDocumentListIcon,
        permAny: ["phone_upload.view", "phone_upload.manage", "purchase-invoice.create", "distribution.documents.view", "distribution.documents.manage"],
      },

      // System & Settings
      {
        name: "WhatsApp",
        path: "/whatsapp",
        section: "Customers & Pharmacy",
        keywords: "whatsapp inbox messages chat qr link connection reply",
        icon: ChatBubbleLeftRightIcon,
        perm: "whatsapp.view",
      },
      {
        name: "Settings",
        path: "/settings",
        section: "System",
        keywords: "configuration preferences theme store settings",
        icon: Cog6ToothIcon,
        perm: "setting.view",
      },
      {
        name: "About & Updates",
        path: "/settings?tab=user-manual",
        section: "System",
        keywords: "about version check for updates update app version help",
        icon: InfoCircleIcon,
        perm: "setting.view",
      },
      {
        name: "Users",
        path: "/users",
        section: "System",
        keywords: "staff accounts users management",
        icon: UserGroupIcon,
        permAny: ["user.view", "user.manage"],
      },
      {
        name: "Add User",
        path: "/users/create",
        section: "System",
        keywords: "create new user staff",
        icon: UserGroupIcon,
        perm: "user.create",
      },
      {
        name: "Roles & Permissions",
        path: "/roles",
        section: "System",
        keywords: "roles permissions access control",
        icon: KeyIcon,
        perm: "role.view",
      },
      {
        name: "Create Role",
        path: "/roles/create",
        section: "System",
        keywords: "new role permissions create",
        icon: KeyIcon,
        perm: "role.create",
      },
      {
        name: "Backups & Storage",
        path: "/backups",
        section: "System",
        keywords: "database backup restore cloud storage",
        icon: ServerIcon,
        perm: "backup.view",
      },
    ],
    [hasWholesale, hasDistribution]
  );

  // Filter pages by user permissions
  const availablePages = useMemo(() => {
    return allPages.filter((page) => {
      if (page.permAny) {
        return !permsLoading && page.permAny.some((p) => has(p));
      }
      if (page.perm) {
        return !permsLoading && has(page.perm);
      }
      return true;
    });
  }, [allPages, permsLoading, has]);

  // Filter & rank by search query
  const filteredPages = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return availablePages;

    const startsWithName = [];
    const wordStartsWithName = [];
    const includesMatches = [];

    for (const page of availablePages) {
      const nameLower = page.name.toLowerCase();
      const sectionLower = page.section.toLowerCase();
      const keywordsLower = (page.keywords || "").toLowerCase();
      const pathLower = page.path.toLowerCase();

      if (nameLower.startsWith(q)) {
        startsWithName.push(page);
      } else if (nameLower.split(/\s+/).some((w) => w.startsWith(q))) {
        wordStartsWithName.push(page);
      } else if (
        nameLower.includes(q) ||
        sectionLower.includes(q) ||
        keywordsLower.includes(q) ||
        pathLower.includes(q)
      ) {
        includesMatches.push(page);
      }
    }

    return [...startsWithName, ...wordStartsWithName, ...includesMatches];
  }, [availablePages, query]);

  // Reset search and focus input on open
  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setActiveIdx(0);
      setTimeout(() => {
        inputRef.current?.focus();
      }, 30);
    }
  }, [isOpen]);

  // Keep activeIdx within bounds when filtered results change
  useEffect(() => {
    setActiveIdx(0);
    rowRefs.current = [];
  }, [query]);

  // Auto-scroll active item into view when navigating with arrows
  useEffect(() => {
    if (!isOpen || activeIdx < 0) return;
    const row = rowRefs.current[activeIdx];
    if (row) {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [activeIdx, isOpen, filteredPages.length]);

  const handleSelectPage = (page, openInNewTab = false) => {
    if (!page) return;
    onClose?.();
    if (openInNewTab) {
      window.open(page.path, "_blank", "noopener,noreferrer");
    } else {
      navigate(page.path);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose?.();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filteredPages.length > 0) {
        setActiveIdx((prev) => (prev + 1) % filteredPages.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filteredPages.length > 0) {
        setActiveIdx((prev) => (prev - 1 + filteredPages.length) % filteredPages.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filteredPages[activeIdx];
      if (target) {
        handleSelectPage(target, e.ctrlKey || e.metaKey);
      }
    }
  };

  if (!isOpen) return null;

  return (
    <div
      onMouseDown={(e) => {
        mouseDownTargetRef.current = e.target;
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && mouseDownTargetRef.current === e.currentTarget) {
          onClose?.();
        }
      }}
      className="fixed inset-0 z-100000 flex items-start justify-center pt-12 sm:pt-24 p-3 sm:p-4 bg-black/55 backdrop-blur-xs animate-in fade-in duration-150"
      ref={modalRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="Go to page"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
        className={`w-full max-w-xl flex flex-col rounded-2xl shadow-2xl border overflow-hidden animate-in zoom-in-95 duration-150 ${
          isDark
            ? "bg-slate-900 border-slate-700/80 text-slate-100"
            : "bg-white border-slate-200 text-slate-900"
        }`}
      >
        {/* Search Input Header */}
        <div
          className={`flex items-center gap-3 px-4 py-3.5 border-b ${
            isDark ? "border-slate-800 bg-slate-900" : "border-slate-200 bg-white"
          }`}
        >
          <MagnifyingGlassIcon className="w-5 h-5 text-blue-500 shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Go to page (e.g. udhar, expiry, wholesale, tankhwah)..."
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-label="Search available pages"
            className="flex-1 bg-transparent text-base sm:text-sm font-medium text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="p-1 rounded-md text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
              title="Clear search"
            >
              <XMarkIcon className="w-4 h-4" />
            </button>
          )}
          <kbd className="hidden sm:inline-block px-1.5 py-0.5 text-[10px] font-mono font-bold bg-slate-100 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded text-slate-500">
            Esc
          </kbd>
        </div>

        {/* Results List */}
        <div className="max-h-[60dvh] overflow-y-auto p-2 divide-y divide-slate-100/60 dark:divide-slate-800/60">
          {filteredPages.length === 0 ? (
            <div className="py-12 text-center text-slate-400">
              <p className="text-sm font-medium">No pages found for "{query}"</p>
            </div>
          ) : (
            filteredPages.map((page, idx) => {
              const Icon = page.icon;
              const isActive = idx === activeIdx;
              const isCurrentRoute = pathname === page.path;

              return (
                <button
                  key={page.path}
                  ref={(el) => (rowRefs.current[idx] = el)}
                  type="button"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={(e) => handleSelectPage(page, e.ctrlKey || e.metaKey)}
                  className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl text-left transition-colors cursor-pointer ${
                    isActive
                      ? "bg-blue-600 text-white shadow-xs"
                      : "hover:bg-slate-100 dark:hover:bg-slate-800/70 text-slate-800 dark:text-slate-200"
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div
                      className={`p-2 rounded-lg shrink-0 ${
                        isActive
                          ? "bg-white/20 text-white"
                          : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300"
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-bold truncate">{page.name}</span>
                        {isCurrentRoute && (
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded-full ${
                              isActive
                                ? "bg-white/25 text-white"
                                : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20"
                            }`}
                          >
                            Current
                          </span>
                        )}
                      </div>
                      <div
                        className={`text-[11px] truncate ${
                          isActive ? "text-blue-100" : "text-slate-400 dark:text-slate-500"
                        }`}
                      >
                        {page.section}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <ArrowRightIcon
                      className={`w-4 h-4 transition-transform ${
                        isActive ? "text-white translate-x-0.5" : "text-slate-300 dark:text-slate-600"
                      }`}
                    />
                  </div>
                </button>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div
          className={`px-4 py-2.5 border-t flex items-center justify-between text-[11px] ${
            isDark
              ? "border-slate-800 bg-slate-900/80 text-slate-400"
              : "border-slate-100 bg-slate-50 text-slate-500"
          }`}
        >
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-[10px]">
                ↑↓
              </kbd>
              <span>Navigate</span>
            </span>
            <span className="flex items-center gap-1">
              <kbd className="px-1.5 py-0.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 font-mono text-[10px]">
                ↵
              </kbd>
              <span>Go to page</span>
            </span>
          </div>
          <span>{filteredPages.length} available pages</span>
        </div>
      </div>
    </div>
  );
}

