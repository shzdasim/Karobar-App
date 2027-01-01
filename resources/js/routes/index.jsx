import React, { Suspense, lazy } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";

import DashboardLayout from "../layouts/DashboardLayout.jsx";
import ProtectedRoute from "../components/ProtectedRoute.jsx";
import AuthGuard from "../components/AuthGuard.jsx";
import SaleSystemGuard from "../components/SaleSystemGuard.jsx";
import PageSkeleton from "../components/PageSkeleton.jsx";
import { registerRoutePreloader, preloadRoute } from "../utils/routePreload.js";
import { useSaleSystem } from "../context/SaleSystemContext.jsx";
import { usePermissions } from "../api/usePermissions.js";

export { preloadRoute };


// SWEEP-A5-BUG-02 (SQ7-BUG-04 regression): legacy routes must carry the
// current query string forward. A bare <Navigate to="...?tab=x" /> drops
// ?from=/?to= (and any other params) from bookmarked/shared links, so every
// dated deep link landed on the hub's default dates with "No data found".
// Every legacy alias below goes through this component. The target's own
// `?tab=` wins over an incoming `tab=` (it comes first in the string);
// a `#hash` on the target is kept after the query string.
function LegacyRedirect({ to }) {
  const { search } = useLocation();
  const [base, hash] = to.split("#");
  const target =
    base +
    (search ? `${base.includes("?") ? "&" : "?"}${search.slice(1)}` : "") +
    (hash ? `#${hash}` : "");
  return <Navigate to={target} replace />;
}

// Perf Batch 3 (audit Q14): preload registry lives in
// utils/routePreload.js — several factories per path (hub + default
// tab together, no Map overwrite), ":param" edit/show patterns, and
// idle preload of the counter's top routes after login.
function registerLazy(factory, paths = []) {
  const Comp = lazy(factory);
  registerRoutePreloader(factory, paths);
  return Comp;
}

const Login = registerLazy(() => import("../pages/Login.jsx"), ["/"]);
const ForgotPassword = registerLazy(() => import("../pages/ForgotPassword.jsx"), ["/forgot-password"]);
const ResetPassword = registerLazy(() => import("../pages/ResetPassword.jsx"), ["/reset-password/:token"]);
const Profile = registerLazy(() => import("../pages/Profile.jsx"), ["/profile"]);
const Suppliers = registerLazy(() => import("../pages/Suppliers/index.jsx"), ["/suppliers"]);
const CreateSupplier = registerLazy(() => import("../pages/Suppliers/Create.jsx"), ["/suppliers/create"]);
const EditSupplier = registerLazy(() => import("../pages/Suppliers/Edit.jsx"), ["/suppliers/:id/edit"]);
const Customers = registerLazy(() => import("../pages/Customers/index.jsx"), ["/customers"]);
const CreateCustomer = registerLazy(() => import("../pages/Customers/Create.jsx"), ["/customers/create"]);
const EditCustomer = registerLazy(() => import("../pages/Customers/Edit.jsx"), ["/customers/:id/edit"]);
const ShowCustomer = registerLazy(() => import("../pages/Customers/Show.jsx"), ["/customers/:id"]);
const Categories = registerLazy(() => import("../pages/Categories.jsx"), ["/categories"]);
const Brands = registerLazy(() => import("../pages/Brands/index.jsx"), ["/brands"]);
const CreateBrand = registerLazy(() => import("../pages/Brands/Create.jsx"), ["/brands/create"]);
const EditBrand = registerLazy(() => import("../pages/Brands/Edit.jsx"), ["/brands/:id/edit"]);
const Doctors = registerLazy(() => import("../pages/Doctors/index.jsx"), ["/doctors"]);
const CreateDoctor = registerLazy(() => import("../pages/Doctors/Create.jsx"), ["/doctors/create"]);
const EditDoctor = registerLazy(() => import("../pages/Doctors/Edit.jsx"), ["/doctors/:id/edit"]);
const TradeSchemesIndex = registerLazy(() => import("../pages/TradeSchemes/index.jsx"), ["/trade-schemes"]);
const InsurancePage = registerLazy(() => import("../pages/Insurance/index.jsx"), ["/insurance"]);
const RefillsPage = registerLazy(() => import("../pages/Refills/index.jsx"), ["/refills"]);
const HomeUsePage = registerLazy(() => import("../pages/HomeUse/index.jsx"), ["/home-use"]);
const BookersIndex = registerLazy(() => import("../pages/Bookers/index.jsx"), ["/bookers"]);
const WhatsApp = registerLazy(() => import("../pages/WhatsApp.jsx"), ["/whatsapp"]);
const BookerOrderRequests = registerLazy(() => import("../pages/Bookers/OrderRequests.jsx"), ["/bookers/order-requests"]);
const OnlineOrders = registerLazy(() => import("../pages/CustomerApp/OnlineOrders.jsx"), ["/online-orders"]);
const CustomerOrderDetail = registerLazy(() => import("../pages/CustomerApp/CustomerOrderDetail.jsx"), ["/online-orders"]);
const BookerShopApprovals = registerLazy(() => import("../pages/Bookers/ShopApprovals.jsx"), ["/bookers/shop-approvals"]);
const CreateTradeScheme = registerLazy(() => import("../pages/TradeSchemes/Create.jsx"), ["/trade-schemes/create"]);
const EditTradeScheme = registerLazy(() => import("../pages/TradeSchemes/Edit.jsx"), ["/trade-schemes/:id/edit"]);
const PartyCreditsPage = registerLazy(() => import("../pages/Payments/PartyCredits.jsx"), ["/party-credits"]);
const ProductsIndex = registerLazy(() => import("../pages/Products/index.jsx"), ["/products"]);
const CreateProduct = registerLazy(() => import("../pages/Products/Create.jsx"), ["/products/create"]);
const EditProduct = registerLazy(() => import("../pages/Products/Edit.jsx"), ["/products/:id/edit"]);
const PurchaseInvoicesIndex = registerLazy(() => import("../pages/PurchaseInvoice/index.jsx"), ["/purchase-invoices"]);
const CreatePurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Create.jsx"), ["/purchase-invoices/create"]);
const EditPurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Edit.jsx"), ["/purchase-invoices/:id/edit"]);
const ShowPurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Show.jsx"), ["/purchase-invoices/:id"]);
const PurchaseReturnsIndex = registerLazy(() => import("../pages/PurchaseReturn/index.jsx"), ["/purchase-returns"]);
const CreatePurchaseReturn = registerLazy(() => import("../pages/PurchaseReturn/Create.jsx"), ["/purchase-returns/create"]);
const EditPurchaseReturn = registerLazy(() => import("../pages/PurchaseReturn/Edit.jsx"), ["/purchase-returns/:id/edit"]);
const IndexSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Index.jsx"), ["/sale-invoices", "/wholesale-invoices"]);
const CreateSaleInvoiceRetail = registerLazy(() => import("../pages/SaleInvoice/CreateRetail.jsx"), ["/sale-invoices/create/retail", "/sale-invoices/create-retail"]);
const CreateSaleInvoiceWholesale = registerLazy(() => import("../pages/SaleInvoice/CreateWholesale.jsx"), ["/wholesale-invoices/create", "/sale-invoices/create/wholesale", "/sale-invoices/create-wholesale"]);
const BarcodePos = registerLazy(() => import("../pages/SaleInvoice/BarcodePos.jsx"), ["/sale-invoices/pos", "/sale-invoices/barcode-pos"]);
const EditSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Edit.jsx"), ["/sale-invoices/:id/edit"]);
const ShowSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Show.jsx"), ["/sale-invoices/:id", "/wholesale-invoices/:id"]);
const IndexSaleReturn = registerLazy(() => import("../pages/SaleReturn/Index.jsx"), ["/sale-returns"]);
const CreateSaleReturn = registerLazy(() => import("../pages/SaleReturn/Create.jsx"), ["/sale-returns/create"]);
const EditSaleReturn = registerLazy(() => import("../pages/SaleReturn/Edit.jsx"), ["/sale-returns/:id/edit"]);
const PurchaseOrders = registerLazy(() => import("../pages/PurchaseOrders.jsx"), ["/purchase-orders", "/purchase-orders/create"]);
const PurchaseOrder = registerLazy(() => import("../pages/PurchaseOrder.jsx"), ["/purchase-orders/forecast"]);
const UserDemandsIndex = registerLazy(() => import("../pages/UserDemand/index.jsx"), ["/user-demands"]);
const CreateUserDemand = registerLazy(() => import("../pages/UserDemand/Create.jsx"), ["/user-demands/create"]);
const Dashboard = registerLazy(() => import("../pages/Dashboard.jsx"), ["/dashboard"]);
const ReportsCenter = registerLazy(() => import("../pages/Reports/index.jsx"), [
  "/reports",
  "/reports/financial",
  "/reports/sales-purchases",
  "/reports/inventory",
  // Legacy report paths redirect into the center's tabs; preload the
  // center alongside the tab component registered below.
  "/reports/cost-of-sale",
  "/reports/cost-of-sale-detail",
  "/reports/purchase-detail",
  "/reports/sale-detail",
  "/reports/current-stock",
  "/reports/stock-adjustment",
  "/reports/product-comprehensive",
  "/reports/near-expiry-product",
  "/reports/narcotics",
  "/reports/net-profit",
  "/reports/tax-return",
  "/reports/purchase-returns",
  "/reports/sale-returns",
  "/reports/purchase-summary",
  "/reports/outstanding-aging",
  "/reports/reorder",
]);
const CostOfSaleReport = registerLazy(() => import("../pages/Reports/CostOfSaleReport.jsx"), ["/reports/cost-of-sale"]);
const CostOfSaleDetailReport = registerLazy(() => import("../pages/Reports/CostOfSaleDetailReport.jsx"), ["/reports/cost-of-sale-detail"]);
const PurchaseDetailReport = registerLazy(() => import("../pages/Reports/PurchaseDetailReport.jsx"), ["/reports/purchase-detail"]);
const SaleDetailReport = registerLazy(() => import("../pages/Reports/SaleDetailReport.jsx"), ["/reports/sale-detail"]);
const CurrentStockReport = registerLazy(() => import("../pages/Reports/CurrentStockReport.jsx"), ["/reports/current-stock"]);
const StockAdjustmentReport = registerLazy(() => import("../pages/Reports/StockAdjustmentReport.jsx"), ["/reports/stock-adjustment"]);
const ProductComprehensiveReport = registerLazy(() => import("../pages/Reports/ProductComprehensiveReport.jsx"), ["/reports/product-comprehensive"]);
const NearExpiryProductReport = registerLazy(() => import("../pages/Reports/NearExpiryProductReport.jsx"), ["/reports/near-expiry-product"]);
const NarcoticsReport = registerLazy(() => import("../pages/Reports/NarcoticsReport.jsx"), ["/reports/narcotics"]);
const BatchExpiryTracking = registerLazy(() => import("../pages/BatchExpiry/BatchExpiryTracking.jsx"), ["/batch-expiry"]);
const NetProfitReport = registerLazy(() => import("../pages/Reports/NetProfitReport.jsx"), ["/reports/net-profit"]);
const ExpensesIndex = registerLazy(() => import("../pages/Expenses/index.jsx"), ["/expenses"]);
const MissingReports = registerLazy(() => import("../pages/Reports/MissingReports.jsx"), [
  "/reports/purchase-returns",
  "/reports/sale-returns",
  "/reports/purchase-summary",
  "/reports/outstanding-aging",
  "/reports/reorder",
]);
const Setting = registerLazy(() => import("../pages/Setting.jsx"), ["/settings"]);
const AiAssistant = registerLazy(() => import("../pages/AiAssistant.jsx"), ["/ai-assistant"]);
const BackupsIndex = registerLazy(() => import("../pages/Backups/Index.jsx"), ["/backups"]);
const BarcodeIndex = registerLazy(() => import("../pages/Barcodes/Index.jsx"), ["/barcode-labels"]);
const StockAdjustmentsIndex = registerLazy(() => import("../pages/stock-adjustments/index.jsx"), ["/stock-adjustments"]);
const CreateStockAdjustment = registerLazy(() => import("../pages/stock-adjustments/Create.jsx"), ["/stock-adjustments/create"]);
const ShowStockAdjustment = registerLazy(() => import("../pages/stock-adjustments/Show.jsx"), ["/stock-adjustments/:id"]);
// Stocktake Sessions
const StocktakeIndex = registerLazy(() => import("../pages/stocktake/index.jsx"), ["/stocktake-sessions"]);
const CreateStocktake = registerLazy(() => import("../pages/stocktake/Create.jsx"), ["/stocktake-sessions/create"]);
const StocktakeSession = registerLazy(() => import("../pages/stocktake/Session.jsx"), ["/stocktake-sessions/:id"]);
const StocktakeReview = registerLazy(() => import("../pages/stocktake/Review.jsx"), ["/stocktake-sessions/:id/review"]);
// Stock Disposals & Quarantine
const StockDisposalsIndex = registerLazy(() => import("../pages/StockDisposals/index.jsx"), ["/stock-disposals"]);
const CreateStockDisposal = registerLazy(() => import("../pages/StockDisposals/Create.jsx"), ["/stock-disposals/create"]);
// Financial Accounts & Payment Vouchers
const FinanceHub = registerLazy(() => import("../pages/Finance/index.jsx"), ["/finance"]);
const AccessControlHub = registerLazy(() => import("../pages/Hubs/AccessControlHub.jsx"), ["/access-control"]);
const DataManagementHub = registerLazy(() => import("../pages/Hubs/DataManagementHub.jsx"), ["/data-management"]);
const PurchasingHub = registerLazy(() => import("../pages/Hubs/PurchasingHub.jsx"), ["/purchasing"]);
const StockOperationsHub = registerLazy(() => import("../pages/Hubs/StockOperationsHub.jsx"), ["/stock-operations"]);
const BatchesHub = registerLazy(() => import("../pages/Hubs/BatchesHub.jsx"), ["/batches"]);
const CatalogMastersHub = registerLazy(() => import("../pages/Hubs/CatalogMastersHub.jsx"), ["/catalog-masters"]);
const PartiesHub = registerLazy(() => import("../pages/Hubs/PartiesHub.jsx"), ["/parties"]);
const SalesHub = registerLazy(() => import("../pages/Hubs/SalesHub.jsx"), ["/sale-invoices"]);
const AccountsPage = registerLazy(() => import("../pages/Accounts/index.jsx"), ["/accounts"]);
const PaymentsPage = registerLazy(() => import("../pages/Payments/index.jsx"), ["/payments"]);
const AccountingPage = registerLazy(() => import("../pages/Accounting/index.jsx"), ["/accounting"]);
const TaxReturnReport = registerLazy(() => import("../pages/Reports/TaxReturnReport.jsx"), ["/reports/tax-return"]);
const ProductBatchWorkbench = registerLazy(() => import("../pages/Batches/ProductBatchWorkbench.jsx"), ["/product-batches"]);
const HrPayrollCenter = registerLazy(() => import("../pages/HrPayroll/HrPayrollCenter.jsx"), ["/hr-payroll"]);
// Cash Drawer
const CashDrawerPage = registerLazy(() => import("../pages/CashDrawer/index.jsx"), ["/cash-drawer"]);
const SupplierLedgerPage = registerLazy(() => import("../pages/Ledger/SupplierLedgerPage.jsx"), ["/supplier-ledger"]);
const CustomerLedgerPage = registerLazy(() => import("../pages/Ledger/CustomerLedgerPage.jsx"), ["/customer-ledger"]);
const UsersIndex = registerLazy(() => import("../pages/users/index.jsx"), ["/users"]);
const CreateUser = registerLazy(() => import("../pages/users/Create.jsx"), ["/users/create"]);
const EditUser = registerLazy(() => import("../pages/users/Edit.jsx"), ["/users/:id/edit"]);
const RolesIndex = registerLazy(() => import("../pages/roles/index.jsx"), ["/roles"]);
const CreateRole = registerLazy(() => import("../pages/roles/Create.jsx"), ["/roles/create"]);
const EditRole = registerLazy(() => import("../pages/roles/Edit.jsx"), ["/roles/:id/edit"]);
const ActivateLicense = registerLazy(() => import("../pages/ActivateLicenseReal.jsx"), ["/activate"]);
const UserManual = registerLazy(() => import("../pages/UserManual.jsx"), ["/user-manual"]);
const PrintPreviews = registerLazy(() => import("../pages/PrintPreviews.jsx"), ["/print-previews"]);
const ServerDashboard = registerLazy(() => import("../pages/ServerDashboard.jsx"), ["/server-dashboard"]);
const LiveBilling = registerLazy(() => import("../pages/LiveBilling.jsx"), ["/live-billing"]);
const SqliteImportPage = registerLazy(() => import("../pages/SqliteImportPage.jsx"), ["/sqlite-import"]);
const SetupWizard = registerLazy(() => import("../pages/SetupWizard.jsx"), ["/setup"]);
const BackgroundTasksPage = registerLazy(() => import("../pages/BackgroundTasks/Index.jsx"), ["/background-tasks"]);
// Distribution Module 1 masters (paid add-on, mode + entitlement gated).
const DistributionTowns = registerLazy(() => import("../pages/Distribution/Towns.jsx"), ["/distribution/towns"]);
const DistributionSalesmen = registerLazy(() => import("../pages/Distribution/Salesmen.jsx"), ["/distribution/salesmen"]);
const DistributionCompanies = registerLazy(() => import("../pages/Distribution/Companies.jsx"), ["/distribution/companies"]);
// Distribution Module 2: claims / recovery / group reports (guarded),
// day-cash book + dead stock (both modes, API permission-gated).
const DistributionClaims = registerLazy(() => import("../pages/Distribution/Module2.jsx").then((m) => ({ default: m.ClaimsPage })), ["/distribution/claims"]);
// Company Ledger (proposal row 1): principal payable/claims/split/opening.
const DistributionCompanyLedger = registerLazy(() => import("../pages/Distribution/CompanyLedger.jsx"), ["/distribution/company-ledger"]);
// Med Rep / Doctor / SPO (proposal row 3): reps/doctors/visits/SPO/reports.
const DistributionMedRep = registerLazy(() => import("../pages/Distribution/MedRep.jsx"), ["/distribution/med-reps"]);
const DistributionSupply = registerLazy(() => import("../pages/Distribution/Module3.jsx").then((m) => ({ default: m.SupplyPage })), ["/distribution/supply"]);
const DistributionSchemes = registerLazy(() => import("../pages/Distribution/Module3.jsx").then((m) => ({ default: m.SchemesPage })), ["/distribution/schemes"]);
const DistributionRecovery = registerLazy(() => import("../pages/Distribution/Module2.jsx").then((m) => ({ default: m.RecoveryPage })), ["/distribution/recovery"]);
const DistributionGroupReports = registerLazy(() => import("../pages/Distribution/Module2.jsx").then((m) => ({ default: m.GroupReportsPage })), ["/distribution/reports"]);
// Missing-features Modules 4-7: matrix / scheme cost / compare / mode picture.
const DistributionSalesMatrix = registerLazy(() => import("../pages/Distribution/Reports47.jsx").then((m) => ({ default: m.SalesMatrixPage })), ["/distribution/reports/matrix"]);
const DistributionSchemeCost = registerLazy(() => import("../pages/Distribution/Reports47.jsx").then((m) => ({ default: m.SchemeCostPage })), ["/distribution/reports/scheme-cost"]);
const DistributionPeriodCompare = registerLazy(() => import("../pages/Distribution/Reports47.jsx").then((m) => ({ default: m.PeriodComparePage })), ["/distribution/reports/compare"]);
const DistributionModePicture = registerLazy(() => import("../pages/Distribution/Reports47.jsx").then((m) => ({ default: m.ModePicturePage })), ["/distribution/reports/mode-picture"]);
// Missing-features Modules 8-14: Urdu Reports, Company Excel
// Formats, Warranty, Cheques, Samples, Shifts, Invoice Books.
const DistributionUrduReports = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.UrduReportsPage })), ["/distribution/urdu-reports"]);
const DistributionExcelFormats = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.ExcelFormatsPage })), ["/distribution/excel-formats"]);
const DistributionWarranty = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.WarrantyPage })), ["/distribution/warranty"]);
const DistributionCheques = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.ChequesPage })), ["/distribution/cheques"]);
const DistributionSamples = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.SamplesPage })), ["/distribution/samples"]);
const DistributionShifts = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.ShiftsPage })), ["/distribution/shifts"]);
const DistributionInvoiceBooks = registerLazy(() => import("../pages/Distribution/Modules814.jsx").then((m) => ({ default: m.InvoiceBooksPage })), ["/distribution/invoice-books"]);
const DistributionBooks = registerLazy(() => import("../pages/Distribution/Module2.jsx").then((m) => ({ default: m.DayCashBookPage })), ["/distribution/books"]);
const DistributionDeadStock = registerLazy(() => import("../pages/Distribution/Module2.jsx").then((m) => ({ default: m.DeadStockPage })), ["/distribution/dead-stock"]);
// Distribution Module 4: period close + Urdu printing (both modes,
// API permission-gated like books/dead-stock), Excel pack (guarded).
const DistributionPeriodClose = registerLazy(() => import("../pages/Distribution/Module4.jsx").then((m) => ({ default: m.PeriodClosePage })), ["/distribution/period-close"]);
const DistributionExcelPack = registerLazy(() => import("../pages/Distribution/Module4.jsx").then((m) => ({ default: m.ExcelPackPage })), ["/distribution/excel-pack"]);
const DistributionUrduPrinting = registerLazy(() => import("../pages/Distribution/Module4.jsx").then((m) => ({ default: m.UrduPrintingPage })), ["/distribution/urdu-printing"]);
// Distribution Module 5: start-empty trial, setup wizard, help
// EN/Urdu, go-live checklist. Help is readable without the add-on
// (support first question); the rest sit behind DistributionGuard.
const DistributionStartEmpty = registerLazy(() => import("../pages/Distribution/Module5.jsx").then((m) => ({ default: m.StartEmptyPage })), ["/distribution/start-empty"]);
const DistributionSetup = registerLazy(() => import("../pages/Distribution/Module5.jsx").then((m) => ({ default: m.SetupWizardPage })), ["/distribution/setup"]);
const DistributionHelp = registerLazy(() => import("../pages/Distribution/Module5.jsx").then((m) => ({ default: m.HelpTrainingPage })), ["/distribution/help"]);
const DistributionGoLive = registerLazy(() => import("../pages/Distribution/Module5.jsx").then((m) => ({ default: m.GoLivePage })), ["/distribution/go-live"]);
// Phone Upload hub + Upload Inbox (Tools).
const PhoneUploadPage = registerLazy(() => import("../pages/PhoneUpload/PhoneUpload.jsx"), ["/phone-upload"]);
const UploadInboxPage = registerLazy(() => import("../pages/PhoneUpload/UploadInbox.jsx"), ["/phone-upload/inbox"]);

// Distribution screens exist only with the paid add-on on the licence
// AND a distribution business mode, for users with distribution.view.
// Retail mode / no add-on lands on Settings -> Business Mode, which
// explains it plainly (no locked teaser); no permission goes home.
function DistributionGuard({ children, perm = "distribution.view" }) {
  const { loading: modeLoading, hasDistribution } = useSaleSystem();
  const { loading: permsLoading, has } = usePermissions();
  if (modeLoading || permsLoading) return <PageSkeleton />;
  if (!hasDistribution) return <Navigate to="/settings?tab=business-mode" replace />;
  // Fix A-06: the SPECIFIC page permission is required —
  // distribution.view alone no longer opens claims/recovery/supply/
  // schemes/reports/excel pages (sidebar already required it).
  if (!has(perm)) return <Navigate to="/dashboard" replace />;
  return children;
}

// Fix A-07/A-01: permission guard for both-mode distribution pages
// (books/dead-stock/period-close/urdu-printing/help are designed
// retail-available, so guard by their own permissions — matching
// the API requirePerm lists — not by add-on entitlement) and for
// sensitive shell pages (settings/users/roles/backups). Full
// shellOnly map enforcement is NOT switched on: hub pages aggregate
// many tabs and legacy aliases would lock out legitimate roles;
// API requirePerm remains the data gate everywhere else.
function PermGuard({ children, permAny }) {
  const { loading: permsLoading, has } = usePermissions();
  if (permsLoading) return <PageSkeleton />;
  if (!permAny.some((p) => has(p))) return <Navigate to="/dashboard" replace />;
  return children;
}

function RouteFallback() {
  return <PageSkeleton fullScreen />;
}

export default function AppRoutes() {
  return (
    <Suspense fallback={<RouteFallback />}>
      <Routes>
        {/* Public - Login page (redirects to dashboard if already authenticated) */}
        <Route
          path="/"
          element={
            <AuthGuard requireAuth={false}>
              <Login />
            </AuthGuard>
          }
        />
        <Route
          path="/login"
          element={
            <AuthGuard requireAuth={false}>
              <Login />
            </AuthGuard>
          }
        />

        {/* Public - Forgot Password page */}
        <Route
          path="/forgot-password"
          element={
            <AuthGuard requireAuth={false}>
              <ForgotPassword />
            </AuthGuard>
          }
        />

        {/* Public - Reset Password page */}
        <Route
          path="/reset-password/:token"
          element={
            <AuthGuard requireAuth={false}>
              <ResetPassword />
            </AuthGuard>
          }
        />
        <Route
          path="/reset-password/:token/:email"
          element={
            <AuthGuard requireAuth={false}>
              <ResetPassword />
            </AuthGuard>
          }
        />

        {/* First-Login Genie Setup Wizard (Fullscreen Protected Route) */}
        <Route
          path="/setup"
          element={
            <ProtectedRoute fullScreen shellOnly>
              <SetupWizard />
            </ProtectedRoute>
          }
        />

        {/* Fullscreen Protected Routes (POS Terminal) */}
        <Route
          path="/sale-invoices/pos"
          element={
            <ProtectedRoute fullScreen>
              <BarcodePos />
            </ProtectedRoute>
          }
        />
        <Route
          path="/sale-invoices/barcode-pos"
          element={
            <ProtectedRoute fullScreen>
              <BarcodePos />
            </ProtectedRoute>
          }
        />

        {/* Persistent Dashboard Layout Shell — keeps Sidebar & Topbar mounted across navigations */}
        <Route
          element={
            <ProtectedRoute shellOnly>
              <DashboardLayout />
            </ProtectedRoute>
          }
        >
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/profile" element={<Profile />} />

          {/* Tabbed Hubs */}
          <Route path="/catalog-masters" element={<CatalogMastersHub />} />
          <Route path="/parties" element={<PartiesHub />} />
          <Route path="/batches" element={<BatchesHub />} />
          <Route path="/purchasing" element={<PurchasingHub />} />
          <Route path="/stock-operations" element={<StockOperationsHub />} />
          <Route path="/access-control" element={<PermGuard permAny={["user.view", "user.manage", "role.view", "permission.view"]}><AccessControlHub /></PermGuard>} />
          <Route path="/data-management" element={<PermGuard permAny={["backup.view", "sqlite-import.manage", "setting.view"]}><DataManagementHub /></PermGuard>} />

          {/* Suppliers & Customers */}
          <Route path="/suppliers" element={<LegacyRedirect to="/catalog-masters?tab=suppliers" />} />
          <Route path="/suppliers/create" element={<CreateSupplier />} />
          <Route path="/suppliers/:id/edit" element={<EditSupplier />} />
          <Route path="/customers" element={<LegacyRedirect to="/parties?tab=customers" />} />
          <Route path="/customers/create" element={<CreateCustomer />} />
          <Route path="/customers/:id/edit" element={<EditCustomer />} />
          <Route path="/customers/:id" element={<ShowCustomer />} />

          {/* Catalog Masters */}
          <Route path="/categories" element={<LegacyRedirect to="/catalog-masters?tab=categories" />} />
          <Route path="/brands" element={<LegacyRedirect to="/catalog-masters?tab=brands" />} />
          <Route path="/brands/create" element={<CreateBrand />} />
          <Route path="/brands/:id/edit" element={<EditBrand />} />
          <Route path="/doctors" element={<LegacyRedirect to="/parties?tab=doctors" />} />
          <Route path="/doctors/create" element={<CreateDoctor />} />
          <Route path="/doctors/:id/edit" element={<EditDoctor />} />
          <Route path="/trade-schemes" element={<TradeSchemesIndex />} />
          <Route path="/insurance" element={<InsurancePage />} />
          <Route path="/refills" element={<RefillsPage />} />
          <Route path="/home-use" element={<HomeUsePage />} />
          <Route path="/bookers" element={<BookersIndex />} />
          <Route path="/online-orders" element={<OnlineOrders />} />
          <Route path="/online-orders/:id" element={<CustomerOrderDetail />} />
          <Route path="/whatsapp" element={<WhatsApp />} />
          <Route path="/bookers/routes" element={<LegacyRedirect to="/bookers?tab=routes" />} />
          <Route path="/bookers/order-requests" element={<LegacyRedirect to="/bookers?tab=order-requests" />} />
          <Route path="/bookers/shop-approvals" element={<LegacyRedirect to="/bookers?tab=shop-approvals" />} />
          <Route path="/field-force" element={<LegacyRedirect to="/bookers?tab=field-force" />} />
          <Route path="/field-force/live" element={<LegacyRedirect to="/bookers?tab=field-force&ff_tab=live" />} />
          <Route path="/field-force/territories" element={<LegacyRedirect to="/bookers?tab=field-force&ff_tab=territories" />} />
          <Route path="/field-force/shops" element={<LegacyRedirect to="/bookers?tab=field-force&ff_tab=shops" />} />
          <Route path="/field-force/assignments" element={<LegacyRedirect to="/bookers?tab=field-force&ff_tab=assignments" />} />
          <Route path="/field-force/visits" element={<LegacyRedirect to="/bookers?tab=field-force&ff_tab=visits" />} />
          <Route path="/field-force/settings" element={<LegacyRedirect to="/settings?tab=bookers" />} />
          <Route path="/trade-schemes/create" element={<CreateTradeScheme />} />
          <Route path="/trade-schemes/:id/edit" element={<EditTradeScheme />} />
          <Route path="/products" element={<ProductsIndex />} />
          <Route path="/products/create" element={<CreateProduct />} />
          <Route path="/products/:id/edit" element={<EditProduct />} />
          <Route path="/background-tasks" element={<BackgroundTasksPage />} />
          <Route path="/image-finder" element={<LegacyRedirect to="/products?tab=images" />} />
          <Route path="/user-manual" element={<LegacyRedirect to="/settings?tab=user-manual" />} />
          <Route path="/print-previews" element={<LegacyRedirect to="/settings?tab=printing" />} />
          <Route path="/server-dashboard" element={<LegacyRedirect to="/settings?tab=backup" />} />
          <Route path="/live-billing" element={<LiveBilling />} />
          <Route path="/sqlite-import" element={<LegacyRedirect to="/settings?tab=backup" />} />

          {/* Purchase Invoices */}
          <Route path="/purchase-invoices" element={<PurchaseInvoicesIndex />} />
          <Route path="/purchase-invoices/create" element={<CreatePurchaseInvoice />} />
          <Route path="/purchase-invoices/:id/edit" element={<EditPurchaseInvoice />} />
          <Route path="/purchase-invoices/:id" element={<ShowPurchaseInvoice />} />

          {/* Purchase Returns */}
          <Route path="/purchase-returns" element={<PurchaseReturnsIndex />} />
          <Route path="/purchase-returns/create" element={<CreatePurchaseReturn />} />
          <Route path="/purchase-returns/:id/edit" element={<EditPurchaseReturn />} />
          <Route path="/purchase-returns/:id" element={<PurchaseReturnsIndex />} />

          {/* Sale Invoices */}
          <Route path="/sale-invoices" element={<SalesHub />} />
          <Route
            path="/wholesale-invoices"
            element={
              <SaleSystemGuard requiredSaleSystem="wholesale">
                <LegacyRedirect to="/sale-invoices?tab=wholesale" />
              </SaleSystemGuard>
            }
          />
          <Route
            path="/wholesale-invoices/create"
            element={
              <SaleSystemGuard requiredSaleSystem="wholesale">
                <CreateSaleInvoiceWholesale />
              </SaleSystemGuard>
            }
          />
          <Route path="/sale-invoices/create/retail" element={<SaleSystemGuard requiredSaleSystem="retail"><CreateSaleInvoiceRetail /></SaleSystemGuard>} />
          <Route path="/sale-invoices/create-retail" element={<SaleSystemGuard requiredSaleSystem="retail"><CreateSaleInvoiceRetail /></SaleSystemGuard>} />
          <Route
            path="/sale-invoices/create/wholesale"
            element={
              <SaleSystemGuard requiredSaleSystem="wholesale">
                <CreateSaleInvoiceWholesale />
              </SaleSystemGuard>
            }
          />
          <Route
            path="/sale-invoices/create-wholesale"
            element={
              <SaleSystemGuard requiredSaleSystem="wholesale">
                <CreateSaleInvoiceWholesale />
              </SaleSystemGuard>
            }
          />
          <Route path="/sale-invoices/:id/edit" element={<EditSaleInvoice />} />
          <Route path="/sale-invoices/:id" element={<ShowSaleInvoice />} />
          <Route
            path="/wholesale-invoices/:id"
            element={
              <SaleSystemGuard requiredSaleSystem="wholesale">
                <ShowSaleInvoice defaultSaleType="wholesale" />
              </SaleSystemGuard>
            }
          />

          {/* Sale Returns */}
          <Route path="/sale-returns" element={<IndexSaleReturn />} />
          <Route path="/sale-returns/create" element={<CreateSaleReturn />} />
          <Route path="/sale-returns/:id/edit" element={<EditSaleReturn />} />
          <Route path="/sale-returns/:id" element={<IndexSaleReturn />} />

          {/* Purchase Orders */}
          <Route path="/purchase-orders/forecast" element={<PurchaseOrder />} />
          <Route path="/purchase-orders" element={<LegacyRedirect to="/purchasing?tab=purchase-orders" />} />
          <Route path="/purchase-orders/create" element={<PurchaseOrders />} />
          <Route path="/purchase-orders/:id" element={<PurchaseOrders />} />
          <Route path="/purchase-orders/:id/edit" element={<PurchaseOrders />} />

          {/* User Demands */}
          <Route path="/user-demands" element={<LegacyRedirect to="/purchasing?tab=user-demands" />} />
          <Route path="/user-demands/create" element={<CreateUserDemand />} />

          {/* Reports */}
          <Route path="/reports" element={<LegacyRedirect to="/reports/financial" />} />
          <Route path="/reports/financial" element={<ReportsCenter category="financial" />} />
          <Route path="/reports/sales-purchases" element={<ReportsCenter category="sales-purchases" />} />
          <Route path="/reports/inventory" element={<ReportsCenter category="inventory" />} />
          <Route path="/reports/cost-of-sale" element={<LegacyRedirect to="/reports/sales-purchases?tab=cost-of-sale" />} />
          <Route path="/reports/cost-of-sale-detail" element={<LegacyRedirect to="/reports/sales-purchases?tab=cost-of-sale-detail" />} />
          <Route path="/reports/purchase-detail" element={<LegacyRedirect to="/reports/sales-purchases?tab=purchase-detail" />} />
          <Route path="/reports/sale-detail" element={<LegacyRedirect to="/reports/sales-purchases?tab=sale-detail" />} />
          <Route path="/reports/current-stock" element={<LegacyRedirect to="/reports/inventory?tab=current-stock" />} />
          <Route path="/reports/stock-adjustment" element={<LegacyRedirect to="/reports/inventory?tab=stock-adjustment" />} />
          <Route path="/reports/product-comprehensive" element={<LegacyRedirect to="/reports/inventory?tab=product-comprehensive" />} />
          <Route path="/reports/near-expiry-product" element={<LegacyRedirect to="/reports/inventory?tab=near-expiry-product" />} />
          <Route path="/reports/narcotics" element={<LegacyRedirect to="/reports/inventory?tab=narcotics" />} />
          <Route path="/reports/purchase-returns" element={<LegacyRedirect to="/reports/sales-purchases?tab=purchase-returns" />} />
          <Route path="/reports/sale-returns" element={<LegacyRedirect to="/reports/sales-purchases?tab=sale-returns" />} />
          <Route path="/reports/purchase-summary" element={<LegacyRedirect to="/reports/sales-purchases?tab=purchase-summary" />} />
          <Route path="/reports/outstanding-aging" element={<LegacyRedirect to="/reports/financial?tab=outstanding-aging" />} />
          <Route path="/reports/reorder" element={<LegacyRedirect to="/reports/inventory?tab=reorder" />} />
          <Route path="/reports/net-profit" element={<LegacyRedirect to="/reports/financial?tab=net-profit" />} />
          <Route path="/reports/tax-return" element={<LegacyRedirect to="/reports/financial?tab=tax-return" />} />

          {/* Operating Expenses */}
          <Route path="/finance" element={<FinanceHub />} />
          <Route path="/expenses" element={<LegacyRedirect to="/finance?tab=expenses" />} />
          {/* SQ6-BUG-08: /expenses/:id/edit rendered a totally blank page —
              no such route existed. It renders the index, which deep-links
              the row-edit modal for the given id (see ExpensesIndex). */}
          <Route path="/expenses/:id/edit" element={<ExpensesIndex />} />

          {/* Batch Expiry & Tracking */}
          <Route path="/batch-expiry" element={<LegacyRedirect to="/batches?tab=batch-expiry" />} />
          <Route path="/product-batches" element={<LegacyRedirect to="/batches?tab=product-batches" />} />

          {/* Distribution Module 1 masters */}
          <Route path="/distribution/towns" element={<DistributionGuard><DistributionTowns /></DistributionGuard>} />
          <Route path="/distribution/salesmen" element={<DistributionGuard><DistributionSalesmen /></DistributionGuard>} />
          <Route path="/distribution/companies" element={<DistributionGuard><DistributionCompanies /></DistributionGuard>} />
          <Route path="/distribution/supply" element={<DistributionGuard perm="gatepass.view"><DistributionSupply /></DistributionGuard>} />
          <Route path="/distribution/schemes" element={<DistributionGuard perm="schemes.view"><DistributionSchemes /></DistributionGuard>} />
          <Route path="/distribution/claims" element={<DistributionGuard perm="claims.view"><DistributionClaims /></DistributionGuard>} />
          <Route path="/distribution/company-ledger" element={<DistributionGuard perm="distribution.company_ledger"><DistributionCompanyLedger /></DistributionGuard>} />
          <Route path="/distribution/med-reps" element={<DistributionGuard perm="distribution.medrep.view"><DistributionMedRep /></DistributionGuard>} />
          <Route path="/distribution/recovery" element={<DistributionGuard perm="recovery.view"><DistributionRecovery /></DistributionGuard>} />
          <Route path="/distribution/reports" element={<DistributionGuard perm="distribution.reports.view"><DistributionGroupReports /></DistributionGuard>} />
          <Route path="/distribution/reports/matrix" element={<DistributionGuard perm="reports.matrix"><DistributionSalesMatrix /></DistributionGuard>} />
          <Route path="/distribution/reports/scheme-cost" element={<DistributionGuard perm="reports.scheme_cost"><DistributionSchemeCost /></DistributionGuard>} />
          <Route path="/distribution/reports/compare" element={<DistributionGuard perm="reports.compare"><DistributionPeriodCompare /></DistributionGuard>} />
          <Route path="/distribution/reports/mode-picture" element={<DistributionGuard perm="reports.mode_picture"><DistributionModePicture /></DistributionGuard>} />
          <Route path="/distribution/urdu-reports" element={<DistributionGuard perm="printing.urdu_reports"><DistributionUrduReports /></DistributionGuard>} />
          <Route path="/distribution/excel-formats" element={<DistributionGuard perm="distribution.excel_formats"><DistributionExcelFormats /></DistributionGuard>} />
          <Route path="/distribution/warranty" element={<DistributionGuard perm="sales.warranty"><DistributionWarranty /></DistributionGuard>} />
          <Route path="/distribution/cheques" element={<DistributionGuard perm="money.cheques"><DistributionCheques /></DistributionGuard>} />
          <Route path="/distribution/samples" element={<DistributionGuard perm="distribution.samples"><DistributionSamples /></DistributionGuard>} />
          <Route path="/distribution/shifts" element={<DistributionGuard perm="money.shifts"><DistributionShifts /></DistributionGuard>} />
          <Route path="/distribution/invoice-books" element={<DistributionGuard perm="sales.invoice_books"><DistributionInvoiceBooks /></DistributionGuard>} />
          <Route path="/distribution/books" element={<PermGuard permAny={["books.view", "books.close", "account.view"]}><DistributionBooks /></PermGuard>} />
          <Route path="/distribution/dead-stock" element={<PermGuard permAny={["dead-stock.view", "dead-stock.action", "product.view"]}><DistributionDeadStock /></PermGuard>} />
          <Route path="/distribution/period-close" element={<PermGuard permAny={["period.view", "period.close", "period.unlock", "books.view", "distribution.view"]}><DistributionPeriodClose /></PermGuard>} />
          <Route path="/distribution/excel-pack" element={<DistributionGuard perm="excel_pack.view"><DistributionExcelPack /></DistributionGuard>} />
          <Route path="/distribution/urdu-printing" element={<PermGuard permAny={["urdu_print.view", "sale-invoice.view", "period.view", "setting.view"]}><DistributionUrduPrinting /></PermGuard>} />
          <Route path="/distribution/start-empty" element={<DistributionGuard><DistributionStartEmpty /></DistributionGuard>} />
          <Route path="/distribution/setup" element={<DistributionGuard><DistributionSetup /></DistributionGuard>} />
          <Route path="/distribution/go-live" element={<DistributionGuard><DistributionGoLive /></DistributionGuard>} />
          <Route path="/distribution/help" element={<PermGuard permAny={["sale-invoice.view", "distribution.view", "setting.view"]}><DistributionHelp /></PermGuard>} />

          {/* Phone Upload hub (Tools) */}
          <Route path="/phone-upload" element={<PhoneUploadPage />} />
          <Route path="/phone-upload/inbox" element={<UploadInboxPage />} />

          {/* Settings & Backups */}
          <Route path="/settings" element={<PermGuard permAny={["setting.view", "setting.update"]}><Setting /></PermGuard>} />
          <Route path="/ai-assistant" element={<AiAssistant />} />
          <Route path="/backups" element={<LegacyRedirect to="/data-management?tab=backups" />} />

          {/* Barcode Studio & Label Printing */}
          <Route path="/barcode-labels" element={<BarcodeIndex />} />

          {/* Stock Adjustments */}
          <Route path="/stock-adjustments" element={<LegacyRedirect to="/stock-operations?tab=stock-adjustments" />} />
          <Route path="/stock-adjustments/create" element={<CreateStockAdjustment />} />
          <Route path="/stock-adjustments/:id" element={<ShowStockAdjustment />} />

          {/* Stocktake Sessions */}
          <Route path="/stocktake-sessions" element={<LegacyRedirect to="/stock-operations?tab=stocktake-sessions" />} />
          <Route path="/stocktake-sessions/create" element={<CreateStocktake />} />
          <Route path="/stocktake-sessions/:id" element={<StocktakeSession />} />
          <Route path="/stocktake-sessions/:id/review" element={<StocktakeReview />} />

          {/* Stock Disposals & Quarantine */}
          <Route path="/stock-disposals" element={<LegacyRedirect to="/stock-operations?tab=stock-disposals" />} />
          <Route path="/stock-disposals/create" element={<CreateStockDisposal />} />

          {/* Finance, Accounting, HR & Ledgers */}
          <Route path="/accounts" element={<LegacyRedirect to="/finance?tab=accounts" />} />
          <Route path="/accounting" element={<LegacyRedirect to="/finance?tab=accounting" />} />
          <Route path="/hr-payroll" element={<HrPayrollCenter />} />
          <Route path="/payments" element={<LegacyRedirect to="/finance?tab=payments" />} />
          <Route path="/party-credits" element={<PartyCreditsPage />} />
          <Route path="/cash-drawer" element={<LegacyRedirect to="/finance?tab=cash-drawer" />} />
          <Route path="/supplier-ledger" element={<SupplierLedgerPage />} />
          <Route path="/customer-ledger" element={<CustomerLedgerPage />} />

          {/* Users & Roles */}
          <Route path="/users" element={<LegacyRedirect to="/access-control?tab=users" />} />
          <Route path="/users/create" element={<PermGuard permAny={["user.create", "user.manage"]}><CreateUser /></PermGuard>} />
          <Route path="/users/:id/edit" element={<PermGuard permAny={["user.update", "user.manage"]}><EditUser /></PermGuard>} />
          <Route path="/roles" element={<LegacyRedirect to="/access-control?tab=roles" />} />
          <Route path="/roles/create" element={<PermGuard permAny={["role.create"]}><CreateRole /></PermGuard>} />
          <Route path="/roles/:id/edit" element={<PermGuard permAny={["role.update"]}><EditRole /></PermGuard>} />
        </Route>

        {/* License Activation - requires auth but not license */}
        <Route
          path="/activate"
          element={
            <AuthGuard requireAuth={true}>
              <ActivateLicense />
            </AuthGuard>
          }
        />

        {/* Catch-all (full-page test): an unknown/typo path rendered a
            blank page. Send it to the dashboard instead — the protected
            shell there still bounces a signed-out visitor to login. */}
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>
    </Suspense>
  );
}
