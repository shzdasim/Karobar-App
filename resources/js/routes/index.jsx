import React, { Suspense, lazy } from "react";
import { Routes, Route, Navigate } from "react-router-dom";

import DashboardLayout from "../layouts/DashboardLayout.jsx";
import ProtectedRoute from "../components/ProtectedRoute.jsx";
import AuthGuard from "../components/AuthGuard.jsx";
import SaleSystemGuard from "../components/SaleSystemGuard.jsx";
import PageSkeleton from "../components/PageSkeleton.jsx";

const ROUTE_PRELOADERS = new Map();
const preloadedPaths = new Set();

function registerLazy(factory, paths = []) {
  const Comp = lazy(factory);
  for (const p of paths) {
    ROUTE_PRELOADERS.set(p, factory);
  }
  return Comp;
}

export function preloadRoute(path) {
  if (!path || typeof path !== "string") return;
  const clean = path.split("?")[0].split("#")[0].replace(/\/+$/, "") || "/";
  if (preloadedPaths.has(clean)) return;
  const loader = ROUTE_PRELOADERS.get(clean);
  if (loader) {
    preloadedPaths.add(clean);
    Promise.resolve(loader()).catch(() => {
      preloadedPaths.delete(clean);
    });
  }
}

const Login = registerLazy(() => import("../pages/Login.jsx"), ["/"]);
const ForgotPassword = registerLazy(() => import("../pages/ForgotPassword.jsx"), ["/forgot-password"]);
const ResetPassword = registerLazy(() => import("../pages/ResetPassword.jsx"));
const Profile = registerLazy(() => import("../pages/Profile.jsx"), ["/profile"]);
const Suppliers = registerLazy(() => import("../pages/Suppliers/index.jsx"), ["/suppliers"]);
const CreateSupplier = registerLazy(() => import("../pages/Suppliers/Create.jsx"), ["/suppliers/create"]);
const EditSupplier = registerLazy(() => import("../pages/Suppliers/Edit.jsx"));
const Customers = registerLazy(() => import("../pages/Customers/index.jsx"), ["/customers"]);
const CreateCustomer = registerLazy(() => import("../pages/Customers/Create.jsx"), ["/customers/create"]);
const EditCustomer = registerLazy(() => import("../pages/Customers/Edit.jsx"));
const ShowCustomer = registerLazy(() => import("../pages/Customers/Show.jsx"));
const Categories = registerLazy(() => import("../pages/Categories.jsx"), ["/categories"]);
const Brands = registerLazy(() => import("../pages/Brands/index.jsx"), ["/brands"]);
const CreateBrand = registerLazy(() => import("../pages/Brands/Create.jsx"), ["/brands/create"]);
const EditBrand = registerLazy(() => import("../pages/Brands/Edit.jsx"));
const Doctors = registerLazy(() => import("../pages/Doctors/index.jsx"), ["/doctors"]);
const CreateDoctor = registerLazy(() => import("../pages/Doctors/Create.jsx"), ["/doctors/create"]);
const EditDoctor = registerLazy(() => import("../pages/Doctors/Edit.jsx"));
const TradeSchemesIndex = registerLazy(() => import("../pages/TradeSchemes/index.jsx"), ["/trade-schemes"]);
const BookersIndex = registerLazy(() => import("../pages/Bookers/index.jsx"), ["/bookers"]);
const BookerOrderRequests = registerLazy(() => import("../pages/Bookers/OrderRequests.jsx"), ["/bookers/order-requests"]);
const BookerShopApprovals = registerLazy(() => import("../pages/Bookers/ShopApprovals.jsx"), ["/bookers/shop-approvals"]);
const CreateTradeScheme = registerLazy(() => import("../pages/TradeSchemes/Create.jsx"), ["/trade-schemes/create"]);
const EditTradeScheme = registerLazy(() => import("../pages/TradeSchemes/Edit.jsx"));
const PartyCreditsPage = registerLazy(() => import("../pages/Payments/PartyCredits.jsx"), ["/party-credits"]);
const ProductsIndex = registerLazy(() => import("../pages/Products/index.jsx"), ["/products"]);
const CreateProduct = registerLazy(() => import("../pages/Products/Create.jsx"), ["/products/create"]);
const EditProduct = registerLazy(() => import("../pages/Products/Edit.jsx"));
const PurchaseInvoicesIndex = registerLazy(() => import("../pages/PurchaseInvoice/index.jsx"), ["/purchase-invoices"]);
const CreatePurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Create.jsx"), ["/purchase-invoices/create"]);
const EditPurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Edit.jsx"));
const ShowPurchaseInvoice = registerLazy(() => import("../pages/PurchaseInvoice/Show.jsx"));
const PurchaseReturnsIndex = registerLazy(() => import("../pages/PurchaseReturn/index.jsx"), ["/purchase-returns"]);
const CreatePurchaseReturn = registerLazy(() => import("../pages/PurchaseReturn/Create.jsx"), ["/purchase-returns/create"]);
const EditPurchaseReturn = registerLazy(() => import("../pages/PurchaseReturn/Edit.jsx"));
const IndexSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Index.jsx"), ["/sale-invoices", "/wholesale-invoices"]);
const CreateSaleInvoiceRetail = registerLazy(() => import("../pages/SaleInvoice/CreateRetail.jsx"), ["/sale-invoices/create/retail", "/sale-invoices/create-retail"]);
const CreateSaleInvoiceWholesale = registerLazy(() => import("../pages/SaleInvoice/CreateWholesale.jsx"), ["/wholesale-invoices/create", "/sale-invoices/create/wholesale", "/sale-invoices/create-wholesale"]);
const BarcodePos = registerLazy(() => import("../pages/SaleInvoice/BarcodePos.jsx"), ["/sale-invoices/pos", "/sale-invoices/barcode-pos"]);
const EditSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Edit.jsx"));
const ShowSaleInvoice = registerLazy(() => import("../pages/SaleInvoice/Show.jsx"));
const IndexSaleReturn = registerLazy(() => import("../pages/SaleReturn/Index.jsx"), ["/sale-returns"]);
const CreateSaleReturn = registerLazy(() => import("../pages/SaleReturn/Create.jsx"), ["/sale-returns/create"]);
const EditSaleReturn = registerLazy(() => import("../pages/SaleReturn/Edit.jsx"));
const PurchaseOrders = registerLazy(() => import("../pages/PurchaseOrders.jsx"), ["/purchase-orders", "/purchase-orders/create"]);
const PurchaseOrder = registerLazy(() => import("../pages/PurchaseOrder.jsx"), ["/purchase-orders/forecast"]);
const UserDemandsIndex = registerLazy(() => import("../pages/UserDemand/index.jsx"), ["/user-demands"]);
const CreateUserDemand = registerLazy(() => import("../pages/UserDemand/Create.jsx"), ["/user-demands/create"]);
const Dashboard = registerLazy(() => import("../pages/Dashboard.jsx"), ["/dashboard"]);
const ReportsCenter = registerLazy(() => import("../pages/Reports/index.jsx"), ["/reports"]);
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
const BackupsIndex = registerLazy(() => import("../pages/Backups/Index.jsx"), ["/backups"]);
const BarcodeIndex = registerLazy(() => import("../pages/Barcodes/Index.jsx"), ["/barcode-labels"]);
const StockAdjustmentsIndex = registerLazy(() => import("../pages/stock-adjustments/index.jsx"), ["/stock-adjustments"]);
const CreateStockAdjustment = registerLazy(() => import("../pages/stock-adjustments/Create.jsx"), ["/stock-adjustments/create"]);
const ShowStockAdjustment = registerLazy(() => import("../pages/stock-adjustments/Show.jsx"));
// Stocktake Sessions
const StocktakeIndex = registerLazy(() => import("../pages/stocktake/index.jsx"), ["/stocktake-sessions"]);
const CreateStocktake = registerLazy(() => import("../pages/stocktake/Create.jsx"), ["/stocktake-sessions/create"]);
const StocktakeSession = registerLazy(() => import("../pages/stocktake/Session.jsx"));
const StocktakeReview = registerLazy(() => import("../pages/stocktake/Review.jsx"));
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
const EditUser = registerLazy(() => import("../pages/users/Edit.jsx"));
const RolesIndex = registerLazy(() => import("../pages/roles/index.jsx"), ["/roles"]);
const CreateRole = registerLazy(() => import("../pages/roles/Create.jsx"), ["/roles/create"]);
const EditRole = registerLazy(() => import("../pages/roles/Edit.jsx"));
const ActivateLicense = registerLazy(() => import("../pages/ActivateLicenseReal.jsx"), ["/activate"]);
const UserManual = registerLazy(() => import("../pages/UserManual.jsx"), ["/user-manual"]);
const PrintPreviews = registerLazy(() => import("../pages/PrintPreviews.jsx"), ["/print-previews"]);
const ServerDashboard = registerLazy(() => import("../pages/ServerDashboard.jsx"), ["/server-dashboard"]);
const SqliteImportPage = registerLazy(() => import("../pages/SqliteImportPage.jsx"), ["/sqlite-import"]);
const SetupWizard = registerLazy(() => import("../pages/SetupWizard.jsx"), ["/setup"]);
const BackgroundTasksPage = registerLazy(() => import("../pages/BackgroundTasks/Index.jsx"), ["/background-tasks"]);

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
          <Route path="/access-control" element={<AccessControlHub />} />
          <Route path="/data-management" element={<DataManagementHub />} />

          {/* Suppliers & Customers */}
          <Route path="/suppliers" element={<Navigate to="/catalog-masters?tab=suppliers" replace />} />
          <Route path="/suppliers/create" element={<CreateSupplier />} />
          <Route path="/suppliers/:id/edit" element={<EditSupplier />} />
          <Route path="/customers" element={<Navigate to="/parties?tab=customers" replace />} />
          <Route path="/customers/create" element={<CreateCustomer />} />
          <Route path="/customers/:id/edit" element={<EditCustomer />} />
          <Route path="/customers/:id" element={<ShowCustomer />} />

          {/* Catalog Masters */}
          <Route path="/categories" element={<Navigate to="/catalog-masters?tab=categories" replace />} />
          <Route path="/brands" element={<Navigate to="/catalog-masters?tab=brands" replace />} />
          <Route path="/brands/create" element={<CreateBrand />} />
          <Route path="/brands/:id/edit" element={<EditBrand />} />
          <Route path="/doctors" element={<Navigate to="/parties?tab=doctors" replace />} />
          <Route path="/doctors/create" element={<CreateDoctor />} />
          <Route path="/doctors/:id/edit" element={<EditDoctor />} />
          <Route path="/trade-schemes" element={<TradeSchemesIndex />} />
          <Route path="/bookers" element={<BookersIndex />} />
          <Route path="/bookers/routes" element={<Navigate to="/bookers?tab=routes" replace />} />
          <Route path="/bookers/order-requests" element={<Navigate to="/bookers?tab=order-requests" replace />} />
          <Route path="/bookers/shop-approvals" element={<Navigate to="/bookers?tab=shop-approvals" replace />} />
          <Route path="/field-force" element={<Navigate to="/bookers?tab=field-force" replace />} />
          <Route path="/field-force/live" element={<Navigate to="/bookers?tab=field-force&ff_tab=live" replace />} />
          <Route path="/field-force/territories" element={<Navigate to="/bookers?tab=field-force&ff_tab=territories" replace />} />
          <Route path="/field-force/shops" element={<Navigate to="/bookers?tab=field-force&ff_tab=shops" replace />} />
          <Route path="/field-force/assignments" element={<Navigate to="/bookers?tab=field-force&ff_tab=assignments" replace />} />
          <Route path="/field-force/visits" element={<Navigate to="/bookers?tab=field-force&ff_tab=visits" replace />} />
          <Route path="/field-force/settings" element={<Navigate to="/bookers?tab=field-force&ff_tab=settings" replace />} />
          <Route path="/trade-schemes/create" element={<CreateTradeScheme />} />
          <Route path="/trade-schemes/:id/edit" element={<EditTradeScheme />} />
          <Route path="/products" element={<ProductsIndex />} />
          <Route path="/products/create" element={<CreateProduct />} />
          <Route path="/products/:id/edit" element={<EditProduct />} />
          <Route path="/background-tasks" element={<BackgroundTasksPage />} />
          <Route path="/user-manual" element={<Navigate to="/settings#user-manual" replace />} />
          <Route path="/print-previews" element={<Navigate to="/settings#printer" replace />} />
          <Route path="/server-dashboard" element={<Navigate to="/settings#server-dashboard" replace />} />
          <Route path="/sqlite-import" element={<Navigate to="/data-management?tab=sqlite-import" replace />} />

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
                <Navigate to="/sale-invoices?tab=wholesale" replace />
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
          <Route path="/sale-invoices/create/retail" element={<CreateSaleInvoiceRetail />} />
          <Route path="/sale-invoices/create-retail" element={<CreateSaleInvoiceRetail />} />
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
          <Route path="/purchase-orders" element={<Navigate to="/purchasing?tab=purchase-orders" replace />} />
          <Route path="/purchase-orders/create" element={<PurchaseOrders />} />
          <Route path="/purchase-orders/:id" element={<PurchaseOrders />} />
          <Route path="/purchase-orders/:id/edit" element={<PurchaseOrders />} />

          {/* User Demands */}
          <Route path="/user-demands" element={<Navigate to="/purchasing?tab=user-demands" replace />} />
          <Route path="/user-demands/create" element={<CreateUserDemand />} />

          {/* Reports */}
          <Route path="/reports" element={<Navigate to="/reports/financial" replace />} />
          <Route path="/reports/financial" element={<ReportsCenter category="financial" />} />
          <Route path="/reports/sales-purchases" element={<ReportsCenter category="sales-purchases" />} />
          <Route path="/reports/inventory" element={<ReportsCenter category="inventory" />} />
          <Route path="/reports/cost-of-sale" element={<Navigate to="/reports/sales-purchases?tab=cost-of-sale" replace />} />
          <Route path="/reports/cost-of-sale-detail" element={<Navigate to="/reports/sales-purchases?tab=cost-of-sale-detail" replace />} />
          <Route path="/reports/purchase-detail" element={<Navigate to="/reports/sales-purchases?tab=purchase-detail" replace />} />
          <Route path="/reports/sale-detail" element={<Navigate to="/reports/sales-purchases?tab=sale-detail" replace />} />
          <Route path="/reports/current-stock" element={<Navigate to="/reports/inventory?tab=current-stock" replace />} />
          <Route path="/reports/stock-adjustment" element={<Navigate to="/reports/inventory?tab=stock-adjustment" replace />} />
          <Route path="/reports/product-comprehensive" element={<Navigate to="/reports/inventory?tab=product-comprehensive" replace />} />
          <Route path="/reports/near-expiry-product" element={<Navigate to="/reports/inventory?tab=near-expiry-product" replace />} />
          <Route path="/reports/narcotics" element={<Navigate to="/reports/inventory?tab=narcotics" replace />} />
          <Route path="/reports/purchase-returns" element={<Navigate to="/reports/sales-purchases?tab=purchase-returns" replace />} />
          <Route path="/reports/sale-returns" element={<Navigate to="/reports/sales-purchases?tab=sale-returns" replace />} />
          <Route path="/reports/purchase-summary" element={<Navigate to="/reports/sales-purchases?tab=purchase-summary" replace />} />
          <Route path="/reports/outstanding-aging" element={<Navigate to="/reports/financial?tab=outstanding-aging" replace />} />
          <Route path="/reports/reorder" element={<Navigate to="/reports/inventory?tab=reorder" replace />} />
          <Route path="/reports/net-profit" element={<Navigate to="/reports/financial?tab=net-profit" replace />} />
          <Route path="/reports/tax-return" element={<Navigate to="/reports/financial?tab=tax-return" replace />} />

          {/* Operating Expenses */}
          <Route path="/finance" element={<FinanceHub />} />
          <Route path="/expenses" element={<Navigate to="/finance?tab=expenses" replace />} />
          {/* SQ6-BUG-08: /expenses/:id/edit rendered a totally blank page —
              no such route existed. It renders the index, which deep-links
              the row-edit modal for the given id (see ExpensesIndex). */}
          <Route path="/expenses/:id/edit" element={<ExpensesIndex />} />

          {/* Batch Expiry & Tracking */}
          <Route path="/batch-expiry" element={<Navigate to="/batches?tab=batch-expiry" replace />} />
          <Route path="/product-batches" element={<Navigate to="/batches?tab=product-batches" replace />} />

          {/* Settings & Backups */}
          <Route path="/settings" element={<Setting />} />
          <Route path="/backups" element={<Navigate to="/data-management?tab=backups" replace />} />

          {/* Barcode Studio & Label Printing */}
          <Route path="/barcode-labels" element={<BarcodeIndex />} />

          {/* Stock Adjustments */}
          <Route path="/stock-adjustments" element={<Navigate to="/stock-operations?tab=stock-adjustments" replace />} />
          <Route path="/stock-adjustments/create" element={<CreateStockAdjustment />} />
          <Route path="/stock-adjustments/:id" element={<ShowStockAdjustment />} />

          {/* Stocktake Sessions */}
          <Route path="/stocktake-sessions" element={<Navigate to="/stock-operations?tab=stocktake-sessions" replace />} />
          <Route path="/stocktake-sessions/create" element={<CreateStocktake />} />
          <Route path="/stocktake-sessions/:id" element={<StocktakeSession />} />
          <Route path="/stocktake-sessions/:id/review" element={<StocktakeReview />} />

          {/* Stock Disposals & Quarantine */}
          <Route path="/stock-disposals" element={<Navigate to="/stock-operations?tab=stock-disposals" replace />} />
          <Route path="/stock-disposals/create" element={<CreateStockDisposal />} />

          {/* Finance, Accounting, HR & Ledgers */}
          <Route path="/accounts" element={<Navigate to="/finance?tab=accounts" replace />} />
          <Route path="/accounting" element={<Navigate to="/finance?tab=accounting" replace />} />
          <Route path="/hr-payroll" element={<HrPayrollCenter />} />
          <Route path="/payments" element={<Navigate to="/finance?tab=payments" replace />} />
          <Route path="/party-credits" element={<PartyCreditsPage />} />
          <Route path="/cash-drawer" element={<Navigate to="/finance?tab=cash-drawer" replace />} />
          <Route path="/supplier-ledger" element={<SupplierLedgerPage />} />
          <Route path="/customer-ledger" element={<CustomerLedgerPage />} />

          {/* Users & Roles */}
          <Route path="/users" element={<Navigate to="/access-control?tab=users" replace />} />
          <Route path="/users/create" element={<CreateUser />} />
          <Route path="/users/:id/edit" element={<EditUser />} />
          <Route path="/roles" element={<Navigate to="/access-control?tab=roles" replace />} />
          <Route path="/roles/create" element={<CreateRole />} />
          <Route path="/roles/:id/edit" element={<EditRole />} />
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
      </Routes>
    </Suspense>
  );
}
