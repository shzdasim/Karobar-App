using System.Diagnostics;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Dapper;
using Karobar.Api.Controllers;
using Karobar.Services.Infrastructure;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Xunit;
using Xunit.Abstractions;

namespace Karobar.Tests;

public class Phase9StressAndRegressionTests : IDisposable
{
    private readonly ITestOutputHelper _output;
    private readonly string _tempDbPath;
    private readonly KarobarDb _db;
    private readonly bool _hasRepresentativeDb;

    public Phase9StressAndRegressionTests(ITestOutputHelper output)
    {
        _output = output;
        var repoRoot = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../../.."));
        var sourceDb = Path.Combine(repoRoot, "database", "database.sqlite");
        _tempDbPath = Path.Combine(Path.GetTempPath(), $"karobar_phase9_{Guid.NewGuid():N}.sqlite");

        if (File.Exists(sourceDb))
        {
            File.Copy(sourceDb, _tempDbPath, overwrite: true);
            _hasRepresentativeDb = true;
        }
        else
        {
            _hasRepresentativeDb = false;
            using var conn = new SqliteConnection($"Data Source={_tempDbPath}");
            conn.Open();
            conn.Execute(@"
                CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, status TEXT DEFAULT 'active');
                CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, guard_name TEXT DEFAULT 'sanctum');
                CREATE TABLE model_has_roles (role_id INTEGER, model_type TEXT, model_id INTEGER);
                CREATE TABLE brands (id INTEGER PRIMARY KEY, name TEXT);
                CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT);
                CREATE TABLE products (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, barcode TEXT, product_code TEXT,
                    brand_id INTEGER, category_id INTEGER, pack_size INTEGER DEFAULT 1,
                    quantity INTEGER DEFAULT 0, unit_purchase_price REAL DEFAULT 10, pack_purchase_price REAL DEFAULT 10,
                    unit_sale_price REAL DEFAULT 20, pack_sale_price REAL DEFAULT 20,
                    whole_sale_unit_price REAL DEFAULT 18, whole_sale_pack_price REAL DEFAULT 18
                );
                CREATE TABLE batches (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, product_id INTEGER, batch_number TEXT,
                    expiry_date TEXT, quantity INTEGER DEFAULT 0,
                    unit_sale_price REAL, pack_sale_price REAL, whole_sale_unit_price REAL, whole_sale_pack_price REAL,
                    unit_purchase_price REAL
                );
                INSERT INTO users (id, name, email) VALUES (1, 'Admin', 'admin@test.local');
                INSERT INTO roles (id, name) VALUES (1, 'Admin');
                INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (1, 'App\\Models\\User', 1);
                INSERT INTO brands (id, name) VALUES (1, 'BrandA');
                INSERT INTO categories (id, name) VALUES (1, 'CatA');
                INSERT INTO products (id, name, barcode, product_code, brand_id, category_id, quantity)
                VALUES (1, 'StressMed', '8964000999001', 'PRD-9001', 1, 1, 100);
                INSERT INTO batches (product_id, batch_number, expiry_date, quantity)
                VALUES (1, 'B-STRESS', '2029-12-31', 100);
            ");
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

    private static ControllerContext BuildAdminContext(string jsonBody = "{}")
    {
        var httpContext = new DefaultHttpContext();
        var identity = new ClaimsIdentity(new[]
        {
            new Claim(ClaimTypes.NameIdentifier, "1"),
            new Claim(ClaimTypes.Role, "Admin")
        }, "TestAuth");
        httpContext.User = new ClaimsPrincipal(identity);
        httpContext.Request.Body = new MemoryStream(Encoding.UTF8.GetBytes(jsonBody));
        httpContext.Request.ContentType = "application/json";
        return new ControllerContext { HttpContext = httpContext };
    }

    private static double Percentile(List<double> sorted, double p)
    {
        if (sorted.Count == 0) return 0;
        var idx = (int)Math.Ceiling(p * sorted.Count) - 1;
        return sorted[Math.Clamp(idx, 0, sorted.Count - 1)];
    }

    [Fact]
    public async Task Stress_Concurrent_BarcodeScans_And_BatchStock_Under_Pooled_Wal_Contention()
    {
        var prod = await _db.QuerySingleOrDefaultAsync(
            "SELECT id, barcode FROM products WHERE barcode IS NOT NULL AND TRIM(barcode) != '' LIMIT 1");
        Assert.NotNull(prod);
        var barcode = prod!["barcode"]!.ToString()!;

        var ids = (await _db.QueryListAsync("SELECT id FROM products LIMIT 20"))
            .Select(r => Convert.ToInt64(r["id"]))
            .ToList();
        var batchBody = JsonSerializer.Serialize(new { product_ids = ids });

        // Warmup pool
        var warmScan = new BarcodeController(_db) { ControllerContext = BuildAdminContext() };
        await warmScan.ScanProduct(barcode: barcode);

        const int scanIterations = 60;
        const int batchIterations = 40;
        const int writeIterations = 20;

        var scanLatencies = new List<double>(scanIterations);
        var batchLatencies = new List<double>(batchIterations);
        var errors = new System.Collections.Concurrent.ConcurrentBag<Exception>();

        var swTotal = Stopwatch.StartNew();

        var scanTasks = Enumerable.Range(0, scanIterations).Select(async _ =>
        {
            try
            {
                var ctrl = new BarcodeController(_db) { ControllerContext = BuildAdminContext() };
                var sw = Stopwatch.StartNew();
                var res = await ctrl.ScanProduct(barcode: barcode);
                sw.Stop();
                Assert.IsType<OkObjectResult>(res);
                lock (scanLatencies) scanLatencies.Add(sw.Elapsed.TotalMilliseconds);
            }
            catch (Exception ex) { errors.Add(ex); }
        });

        var batchTasks = Enumerable.Range(0, batchIterations).Select(async _ =>
        {
            try
            {
                var ctrl = new ProductController(_db) { ControllerContext = BuildAdminContext(batchBody) };
                var sw = Stopwatch.StartNew();
                var res = await ctrl.BatchStock();
                sw.Stop();
                Assert.IsType<OkObjectResult>(res);
                lock (batchLatencies) batchLatencies.Add(sw.Elapsed.TotalMilliseconds);
            }
            catch (Exception ex) { errors.Add(ex); }
        });

        var writeTask = Task.Run(async () =>
        {
            for (int i = 0; i < writeIterations; i++)
            {
                try
                {
                    await using var conn = await _db.OpenConnectionAsync();
                    await using var tx = await conn.BeginTransactionAsync();
                    await conn.ExecuteScalarAsync<long>("SELECT COUNT(*) FROM products", transaction: tx);
                    await tx.RollbackAsync();
                }
                catch (Exception ex) { errors.Add(ex); }
            }
        });

        await Task.WhenAll(scanTasks.Concat(batchTasks).Append(writeTask));
        swTotal.Stop();

        Assert.Empty(errors);
        scanLatencies.Sort();
        batchLatencies.Sort();

        _output.WriteLine(
            $"[Phase9 Stress ({(_hasRepresentativeDb ? "Representative 62MB DB" : "Synthetic DB")})] Total={swTotal.Elapsed.TotalMilliseconds:F1}ms | " +
            $"Scan(n={scanIterations}): med={Percentile(scanLatencies, 0.5):F2}ms p95={Percentile(scanLatencies, 0.95):F2}ms max={scanLatencies[^1]:F2}ms | " +
            $"BatchStock20(n={batchIterations}): med={Percentile(batchLatencies, 0.5):F2}ms p95={Percentile(batchLatencies, 0.95):F2}ms max={batchLatencies[^1]:F2}ms");
    }
}
