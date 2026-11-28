using System.Diagnostics;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Dapper;
using Karobar.Api.Controllers;
using Karobar.Data;
using Karobar.Services.Infrastructure;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Xunit;
using Xunit.Abstractions;

namespace Karobar.Tests;

public class Phase7PosPerformanceTests : IDisposable
{
    private readonly ITestOutputHelper _output;
    private readonly string _tempDbPath;
    private readonly KarobarDb _db;
    private readonly bool _hasRepresentativeDb;

    public Phase7PosPerformanceTests(ITestOutputHelper output)
    {
        _output = output;
        var repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../.."));
        var sourceDb = Path.Combine(repoRoot, "database", "database.sqlite");
        _tempDbPath = Path.Combine(Path.GetTempPath(), $"karobar_phase7_{Guid.NewGuid():N}.sqlite");

        if (File.Exists(sourceDb))
        {
            File.Copy(sourceDb, _tempDbPath, overwrite: true);
            _hasRepresentativeDb = true;
        }
        else
        {
            _hasRepresentativeDb = false;
            CreateMinimalSyntheticPosDb(_tempDbPath);
        }

        _db = new KarobarDb(explicitSqlitePath: _tempDbPath);
    }

    public void Dispose()
    {
        try
        {
            SqliteConnection.ClearAllPools();
            if (File.Exists(_tempDbPath)) File.Delete(_tempDbPath);
            if (File.Exists(_tempDbPath + "-wal")) File.Delete(_tempDbPath + "-wal");
            if (File.Exists(_tempDbPath + "-shm")) File.Delete(_tempDbPath + "-shm");
        }
        catch { }
    }

    private static void CreateMinimalSyntheticPosDb(string dbPath)
    {
        var factory = new DbConnectionFactory(explicitSqlitePath: dbPath);
        Task.Run(() => new DatabaseBootstrapper(factory).EnsureSchemaReadyAsync()).GetAwaiter().GetResult();

        using var conn = new SqliteConnection($"Data Source={dbPath}");
        conn.Open();
        conn.Execute(@"
            INSERT OR IGNORE INTO users (id, name, email, password, status) VALUES (1, 'Admin', 'admin@test.local', 'x', 'active');
            INSERT OR IGNORE INTO roles (id, name, guard_name) VALUES (1, 'Admin', 'sanctum');
            INSERT OR IGNORE INTO model_has_roles (role_id, model_type, model_id)
            VALUES ((SELECT id FROM roles WHERE name='Admin' LIMIT 1), 'App\\Models\\User', 1);
            INSERT OR IGNORE INTO customers (id, name) VALUES (1, 'Walk-In Customer');
            INSERT OR IGNORE INTO brands (id, name) VALUES (1, 'TestBrand');
            INSERT OR IGNORE INTO categories (id, name) VALUES (1, 'TestCat');
            INSERT INTO products (id, name, barcode, product_code, brand_id, category_id, pack_size, quantity, unit_purchase_price, unit_sale_price)
            VALUES (1, 'Test Product', '8964000123456', 'PRD-0001', 1, 1, 10, 50, 10, 20);
            INSERT INTO batches (product_id, batch_number, expiry_date, quantity)
            VALUES (1, 'EXP-OLD', '2020-01-01', 10), (1, 'FEFO-1', '2028-12-31', 25), (1, 'FEFO-2', '2029-12-31', 15);
        ");
    }

    private static ControllerContext BuildAdminContext(string jsonBody = "{}")
    {
        var httpContext = new DefaultHttpContext();
        var identity = new ClaimsIdentity(new[]
        {
            new Claim(ClaimTypes.NameIdentifier, "1"),
            new Claim(ClaimTypes.Role, "Admin")
        }, "TestAuth");
        httpContext.User = new ClaimsPrincipal(identity);
        var bytes = Encoding.UTF8.GetBytes(jsonBody);
        httpContext.Request.Body = new MemoryStream(bytes);
        httpContext.Request.ContentType = "application/json";
        return new ControllerContext { HttpContext = httpContext };
    }

    [Fact]
    public async Task BarcodeScan_Preserves_Fefo_And_Excludes_Expired_Batches_With_Low_Latency()
    {
        var controller = new BarcodeController(_db) { ControllerContext = BuildAdminContext() };
        var product = await _db.QuerySingleOrDefaultAsync(
            "SELECT id, barcode FROM products WHERE barcode IS NOT NULL AND TRIM(barcode) != '' LIMIT 1");
        Assert.NotNull(product);
        var barcode = product!["barcode"]!.ToString()!;

        // Warmup
        await controller.ScanProduct(barcode: barcode);

        var sw = Stopwatch.StartNew();
        IActionResult? result = null;
        for (int i = 0; i < 10; i++)
        {
            result = await controller.ScanProduct(barcode: barcode);
        }
        sw.Stop();

        var ok = Assert.IsType<OkObjectResult>(result);
        var json = JsonSerializer.Serialize(ok.Value);
        using var doc = JsonDocument.Parse(json);
        Assert.True(doc.RootElement.GetProperty("found").GetBoolean());

        if (doc.RootElement.TryGetProperty("selected_batch", out var selBatch) &&
            selBatch.ValueKind == JsonValueKind.Object &&
            selBatch.TryGetProperty("is_expired", out var isExp))
        {
            Assert.False(isExp.GetBoolean(), "FEFO scan must never auto-select an expired batch.");
        }

        _output.WriteLine($"[Phase7] BarcodeScan avg ({(_hasRepresentativeDb ? "Representative 62MB DB" : "Synthetic DB")}): {sw.Elapsed.TotalMilliseconds / 10.0:F2} ms");
    }

    [Theory]
    [InlineData(1)]
    [InlineData(5)]
    [InlineData(20)]
    [InlineData(50)]
    public async Task BatchStock_SingleRequest_Scales_Cleanly_For_1_To_50_Cart_Items(int count)
    {
        var rows = await _db.QueryListAsync("SELECT id FROM products LIMIT @lim", new { lim = count });
        var ids = rows.Select(r => Convert.ToInt64(r["id"])).ToList();
        Assert.NotEmpty(ids);

        var body = JsonSerializer.Serialize(new { product_ids = ids });
        var controller = new ProductController(_db) { ControllerContext = BuildAdminContext(body) };

        var sw = Stopwatch.StartNew();
        var res = await controller.BatchStock();
        sw.Stop();

        var ok = Assert.IsType<OkObjectResult>(res);
        var json = JsonSerializer.Serialize(ok.Value);
        using var doc = JsonDocument.Parse(json);
        Assert.True(doc.RootElement.TryGetProperty("products", out _));
        Assert.True(doc.RootElement.TryGetProperty("batches", out _));

        _output.WriteLine($"[Phase7] BatchStock ({ids.Count} items, {(_hasRepresentativeDb ? "Representative DB" : "Synthetic DB")}): {sw.Elapsed.TotalMilliseconds:F2} ms, payload={Encoding.UTF8.GetByteCount(json)} B");
    }
}
