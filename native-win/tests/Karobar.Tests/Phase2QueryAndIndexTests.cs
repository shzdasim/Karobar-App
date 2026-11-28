using System.Security.Claims;
using System.Text.Json;
using Dapper;
using FluentAssertions;
using Karobar.Api.Controllers;
using Karobar.Data;
using Karobar.Services.Infrastructure;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Xunit;

namespace Karobar.Tests;

public class Phase2QueryAndIndexTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _dbPath;

    public Phase2QueryAndIndexTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"karobar_phase2_{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
        _dbPath = Path.Combine(_tempDir, "test_phase2.sqlite");
    }

    public void Dispose()
    {
        try
        {
            using var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = _dbPath, Pooling = true }.ToString());
            SqliteConnection.ClearPool(conn);
        }
        catch { }
        try
        {
            if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
        }
        catch { }
    }

    private async Task<KarobarDb> InitDbAsync()
    {
        var factory = new DbConnectionFactory(explicitSqlitePath: _dbPath);
        var bootstrapper = new DatabaseBootstrapper(factory);
        await bootstrapper.EnsureSchemaReadyAsync();
        await bootstrapper.EnsureSchemaReadyAsync(); // verify idempotency
        return new KarobarDb(explicitSqlitePath: _dbPath);
    }

    private static void AttachAdminContext(ControllerBase controller, long userId = 1)
    {
        var httpContext = new DefaultHttpContext();
        httpContext.Items["KarobarUserId"] = userId;
        httpContext.Items[Karobar.Api.Middleware.SanctumAuthenticationHandler.UserRolesItemKey] =
            (IReadOnlyList<string>)new[] { "Admin" };
        httpContext.User = new ClaimsPrincipal(new ClaimsIdentity(
            new[] { new Claim(ClaimTypes.NameIdentifier, userId.ToString()) },
            "Test"));
        controller.ControllerContext = new ControllerContext { HttpContext = httpContext };
    }

    [Fact]
    public async Task EnsureSchemaReady_Creates_All_Phase2_Performance_Indexes_Idempotently()
    {
        var db = await InitDbAsync();
        var indexes = await db.QueryListAsync(
            "SELECT name FROM sqlite_master WHERE type='index' AND sql IS NOT NULL;");
        var names = indexes.Select(r => r["name"]?.ToString() ?? "").ToHashSet(StringComparer.OrdinalIgnoreCase);

        names.Should().Contain("IX_sale_invoices_date_status");
        names.Should().Contain("IX_purchase_invoices_posted_date_status");
        names.Should().Contain("IX_products_name_nocase");
        names.Should().Contain("IX_batches_expiry_qty");
        names.Should().Contain("IX_sale_invoices_invoice_type_status");
        names.Should().Contain("IX_sale_invoices_sale_type_id");
        names.Should().Contain("IX_sale_returns_date");
        names.Should().Contain("IX_purchase_returns_date");
    }

    [Fact]
    public async Task Sargable_Date_Ranges_Handle_Timestamps_LeapYears_And_Boundaries()
    {
        var db = await InitDbAsync();

        await db.ExecuteAsync(@"
            INSERT INTO users (id, name, email, password) VALUES (1, 'Admin', 'a@test.local', 'x');
            INSERT INTO customers (id, name) VALUES (1, 'WalkIn');
            INSERT INTO categories (id, name) VALUES (1, 'General');
            INSERT INTO brands (id, name) VALUES (1, 'BrandA');
            INSERT INTO suppliers (id, name) VALUES (1, 'SupplierA');
            INSERT INTO products (id, name, product_code, category_id, brand_id, supplier_id, pack_size, avg_price, unit_purchase_price, unit_sale_price)
            VALUES (1, 'TestProd', 'PRD-0001', 1, 1, 1, 10, 50.0, 50.0, 100.0);

            -- Leap year day (date-only)
            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, gross_amount, total, sale_type, invoice_type, status)
            VALUES (1, 1, 1, 'SI-1', '2024-02-29', 100.0, 100.0, 'retail', 'debit', 'posted');
            INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total) VALUES (1, 1, 1, 100.0, 100.0);

            -- Month boundary with timestamp at 23:59:59 (must be included in Jan)
            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, gross_amount, total, sale_type, invoice_type, status)
            VALUES (2, 1, 1, 'SI-2', '2026-01-31 23:59:59', 200.0, 200.0, 'retail', 'debit', 'posted');
            INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total) VALUES (2, 1, 2, 100.0, 200.0);

            -- Midnight next month (must NOT be included in Jan)
            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, gross_amount, total, sale_type, invoice_type, status)
            VALUES (3, 1, 1, 'SI-3', '2026-02-01 00:00:00', 300.0, 300.0, 'retail', 'debit', 'posted');
            INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total) VALUES (3, 1, 3, 100.0, 300.0);

            -- Reversed invoice in Jan (must NOT be included)
            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, gross_amount, total, sale_type, invoice_type, status)
            VALUES (4, 1, 1, 'SI-4', '2026-01-15', 999.0, 999.0, 'retail', 'debit', 'reversed');
            INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total) VALUES (4, 1, 9, 100.0, 900.0);
        ");

        var reportsCtrl = new ReportsController(db);
        AttachAdminContext(reportsCtrl);
        reportsCtrl.ControllerContext.HttpContext.Request.QueryString =
            new QueryString("?from=2026-01-01&to=2026-01-31");

        var cosRes = await reportsCtrl.CostOfSale() as OkObjectResult;
        cosRes.Should().NotBeNull();
        var json = JsonSerializer.Serialize(cosRes!.Value);
        using var doc = JsonDocument.Parse(json);
        var rows = doc.RootElement.EnumerateArray().ToList();
        rows.Should().HaveCount(1);
        rows[0].GetProperty("sale_date").GetString().Should().Be("2026-01-31");
        rows[0].GetProperty("total_sales").GetDouble().Should().Be(200.0);
        rows[0].GetProperty("cost_of_sales").GetDouble().Should().Be(100.0);

        // Leap year check
        reportsCtrl.ControllerContext.HttpContext.Request.QueryString =
            new QueryString("?from=2024-02-29&to=2024-02-29");
        var leapRes = await reportsCtrl.CostOfSale() as OkObjectResult;
        using var leapDoc = JsonDocument.Parse(JsonSerializer.Serialize(leapRes!.Value));
        leapDoc.RootElement.GetArrayLength().Should().Be(1);
    }

    [Fact]
    public async Task SaleInvoiceController_Sargable_Type_Filters_Preserve_Null_Fallback_Semantics()
    {
        var db = await InitDbAsync();

        await db.ExecuteAsync(@"
            INSERT INTO users (id, name, email, password) VALUES (1, 'Admin', 'a@test.local', 'x');
            INSERT INTO customers (id, name) VALUES (1, 'WalkIn');
            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, total, sale_type, invoice_type, status)
            VALUES
              (1, 1, 1, 'SI-1', '2026-01-01', 100, 'retail', 'debit', 'posted'),
              (2, 1, 1, 'SI-2', '2026-01-02', 200, 'retail', 'debit', 'posted'),
              (3, 1, 1, 'SI-3', '2026-01-03', 300, 'wholesale', 'credit', 'posted');
        ");

        var ctrl = new SaleInvoiceController(db);
        AttachAdminContext(ctrl);

        var retailRes = await ctrl.Index(sale_type: "retail") as OkObjectResult;
        var retailDict = retailRes!.Value as Dictionary<string, object?>;
        Convert.ToInt32(retailDict!["total"]).Should().Be(2); // id 1 + NULL fallback id 2

        var wholesaleRes = await ctrl.Index(sale_type: "wholesale") as OkObjectResult;
        var wholesaleDict = wholesaleRes!.Value as Dictionary<string, object?>;
        Convert.ToInt32(wholesaleDict!["total"]).Should().Be(1); // id 3

        var creditRes = await ctrl.Index(invoice_type: "credit") as OkObjectResult;
        var creditDict = creditRes!.Value as Dictionary<string, object?>;
        Convert.ToInt32(creditDict!["total"]).Should().Be(1); // id 3
    }
}
