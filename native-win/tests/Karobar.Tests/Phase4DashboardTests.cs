using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Dapper;
using FluentAssertions;
using Karobar.Api;
using Karobar.Api.Middleware;
using Karobar.Data;
using Karobar.Services.Infrastructure;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Data.Sqlite;
using Xunit;

namespace Karobar.Tests;

public class Phase4DashboardTests : IAsyncLifetime
{
    private string _tempDir = "";
    private string _dbPath = "";
    private WebApplication? _app;
    private HttpClient _client = null!;
    private KarobarDb _db = null!;
    private string _adminToken = "";

    public async Task InitializeAsync()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"karobar_phase4_{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
        _dbPath = Path.Combine(_tempDir, "test_phase4.sqlite");

        var factory = new DbConnectionFactory(explicitSqlitePath: _dbPath);
        var bootstrapper = new DatabaseBootstrapper(factory);
        await bootstrapper.EnsureSchemaReadyAsync();

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddKarobarApi(explicitSqlitePath: _dbPath);

        _app = builder.Build();
        _app.UseRouting();
        _app.UseAuthentication();
        _app.UseAuthorization();
        _app.MapControllers();
        await _app.StartAsync();

        _client = new HttpClient { BaseAddress = new Uri(_app.Urls.First()) };
        _db = new KarobarDb(explicitSqlitePath: _dbPath);

        await _db.ExecuteAsync(@"
            INSERT INTO users (id, name, email, password, status) VALUES (1, 'Admin', 'admin@test.local', 'x', 'active');
            INSERT OR IGNORE INTO roles (id, name, guard_name) VALUES (1, 'Admin', 'sanctum');
            INSERT OR IGNORE INTO model_has_roles (role_id, model_type, model_id)
            VALUES ((SELECT id FROM roles WHERE name='Admin' LIMIT 1), 'App\\Models\\User', 1);
            INSERT INTO customers (id, name) VALUES (1, 'WalkIn');
            INSERT INTO suppliers (id, name) VALUES (1, 'SupA');
            INSERT INTO categories (id, name) VALUES (1, 'CatA');
            INSERT INTO brands (id, name) VALUES (1, 'BrandA');
            INSERT INTO products (id, name, product_code, category_id, brand_id, supplier_id, pack_size, quantity, avg_price, unit_purchase_price, unit_sale_price)
            VALUES (1, 'Panadol', 'PRD-0001', 1, 1, 1, 10, 50, 10.0, 10.0, 15.0);

            INSERT INTO sale_invoices (id, customer_id, user_id, posted_number, date, total, sale_type, invoice_type, status) VALUES
              (1, 1, 1, 'SI-1', '2026-10-15', 300.0, 'retail', 'debit', 'posted'),
              (2, 1, 1, 'SI-2', '2026-10-20', 150.0, 'retail', 'credit', 'posted'),
              (3, 1, 1, 'SI-3', '2026-09-15', 200.0, 'retail', 'debit', 'posted');
            INSERT INTO sale_invoice_items (sale_invoice_id, product_id, quantity, price, sub_total) VALUES
              (1, 1, 20, 15.0, 300.0),
              (2, 1, 10, 15.0, 150.0),
              (3, 1, 10, 20.0, 200.0);
        ");

        _adminToken = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(_db, 1, "admin_tok");
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", _adminToken);
    }

    public async Task DisposeAsync()
    {
        _client?.Dispose();
        if (_app != null)
        {
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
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

    [Fact]
    public async Task Benchmark_Legacy_6_Parallel_Dashboard_Requests()
    {
        var urls = new[]
        {
            "/api/dashboard/summary?date_from=2026-10-01&date_to=2026-10-31",
            "/api/dashboard/summary?date_from=2026-09-01&date_to=2026-09-30&totals_only=1",
            "/api/dashboard/kpi-metrics?date_from=2026-10-01&date_to=2026-10-31",
            "/api/dashboard/top-products?date_from=2026-10-01&date_to=2026-10-31&limit=6",
            "/api/dashboard/sales-by-brands?date_from=2026-10-01&date_to=2026-10-31",
            "/api/dashboard/invoice-counts"
        };

        // Warmup
        await Task.WhenAll(urls.Select(u => _client.GetAsync(u)));

        const int runs = 15;
        KarobarDb.ResetConnectionCounters();
        var times = new List<double>(runs);
        long totalBytes = 0;

        for (int i = 0; i < runs; i++)
        {
            var sw = Stopwatch.StartNew();
            var responses = await Task.WhenAll(urls.Select(u => _client.GetAsync(u)));
            sw.Stop();
            times.Add(sw.Elapsed.TotalMilliseconds);
            if (i == 0)
            {
                foreach (var r in responses)
                {
                    r.StatusCode.Should().Be(HttpStatusCode.OK);
                    totalBytes += (await r.Content.ReadAsByteArrayAsync()).Length;
                }
            }
            foreach (var r in responses) r.Dispose();
        }

        times.Sort();
        var med = times[runs / 2];
        var avg = times.Average();
        var p95 = times[Math.Min(runs - 1, (int)(0.95 * runs))];
        var opensPerLoad = KarobarDb.LogicalOpenCount / runs;

        Console.WriteLine($"[Phase4 Baseline 6-Req] med={med:F2}ms avg={avg:F2}ms p95={p95:F2}ms bytes={totalBytes} opens/load={opensPerLoad}");
    }

    [Fact]
    public async Task Benchmark_And_Verify_Overview_Single_Request()
    {
        var overviewUrl = "/api/dashboard/overview?date_from=2026-10-01&date_to=2026-10-31&prev_from=2026-09-01&prev_to=2026-09-30&top_limit=6&include_invoice_counts=1";

        // Warmup
        using (var w = await _client.GetAsync(overviewUrl))
        {
            w.StatusCode.Should().Be(HttpStatusCode.OK);
        }

        const int runs = 15;
        KarobarDb.ResetConnectionCounters();
        var times = new List<double>(runs);
        long totalBytes = 0;

        for (int i = 0; i < runs; i++)
        {
            var sw = Stopwatch.StartNew();
            using var res = await _client.GetAsync(overviewUrl);
            sw.Stop();
            res.StatusCode.Should().Be(HttpStatusCode.OK);
            if (i == 0) totalBytes = (await res.Content.ReadAsByteArrayAsync()).Length;
            times.Add(sw.Elapsed.TotalMilliseconds);
        }

        times.Sort();
        var med = times[runs / 2];
        var avg = times.Average();
        var p95 = times[Math.Min(runs - 1, (int)(0.95 * runs))];
        var opensPerLoad = KarobarDb.LogicalOpenCount / runs;

        Console.WriteLine($"[Phase4 Overview 1-Req] med={med:F2}ms avg={avg:F2}ms p95={p95:F2}ms bytes={totalBytes} opens/load={opensPerLoad}");
        opensPerLoad.Should().BeLessThanOrEqualTo(3);

        // Correctness: compare Overview against legacy endpoints
        var ovJson = await _client.GetStringAsync(overviewUrl);
        using var ovDoc = JsonDocument.Parse(ovJson);
        var root = ovDoc.RootElement;

        var sumJson = await _client.GetStringAsync("/api/dashboard/summary?date_from=2026-10-01&date_to=2026-10-31");
        using var sumDoc = JsonDocument.Parse(sumJson);
        root.GetProperty("summary").GetProperty("totals").GetProperty("sales").GetDouble()
            .Should().Be(sumDoc.RootElement.GetProperty("totals").GetProperty("sales").GetDouble());

        var prevJson = await _client.GetStringAsync("/api/dashboard/summary?date_from=2026-09-01&date_to=2026-09-30&totals_only=1");
        using var prevDoc = JsonDocument.Parse(prevJson);
        root.GetProperty("prev_totals").GetProperty("sales").GetDouble()
            .Should().Be(prevDoc.RootElement.GetProperty("totals").GetProperty("sales").GetDouble());

        root.GetProperty("top_products").GetArrayLength().Should().Be(1);
        root.GetProperty("sales_by_brands").GetArrayLength().Should().Be(1);
        root.GetProperty("invoice_counts").GetProperty("sale_invoices").GetInt32().Should().Be(3);

        // Empty date range + include_invoice_counts=0
        var emptyJson = await _client.GetStringAsync("/api/dashboard/overview?date_from=2024-02-29&date_to=2024-02-29&include_invoice_counts=0");
        using var emptyDoc = JsonDocument.Parse(emptyJson);
        emptyDoc.RootElement.GetProperty("summary").GetProperty("totals").GetProperty("sales").GetDouble().Should().Be(0.0);
        emptyDoc.RootElement.GetProperty("invoice_counts").ValueKind.Should().Be(JsonValueKind.Null);
    }
}
