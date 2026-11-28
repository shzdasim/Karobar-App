using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Claims;
using Dapper;
using FluentAssertions;
using Karobar.Api;
using Karobar.Api.Infrastructure;
using Karobar.Api.Middleware;
using Karobar.Data;
using Karobar.Services.Infrastructure;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Karobar.Tests;

public class Phase3AuthPerformanceTests : IAsyncLifetime
{
    private string _tempDir = "";
    private string _dbPath = "";
    private WebApplication? _app;
    private HttpClient _client = null!;
    private KarobarDb _db = null!;
    private string _adminToken = "";
    private string _cashierToken = "";
    private string _inactiveToken = "";

    public async Task InitializeAsync()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"karobar_phase3_{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
        _dbPath = Path.Combine(_tempDir, "test_phase3.sqlite");

        var factory = new DbConnectionFactory(explicitSqlitePath: _dbPath);
        var bootstrapper = new DatabaseBootstrapper(factory);
        await bootstrapper.EnsureSchemaReadyAsync();

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddKarobarApi(explicitSqlitePath: _dbPath);

        _app = builder.Build();
        _app.UseRouting();
        _app.UseKarobarApiPipeline();
        _app.MapControllers();
        await _app.StartAsync();

        var addr = _app.Urls.First();
        _client = new HttpClient { BaseAddress = new Uri(addr) };
        _db = new KarobarDb(explicitSqlitePath: _dbPath);

        // Seed Admin, Cashier (non-admin with product.view), Inactive user, and permissions
        await _db.ExecuteAsync(@"
            INSERT INTO users (id, name, email, password, status) VALUES
              (1, 'Admin User', 'admin@test.local', 'x', 'active'),
              (2, 'Cashier User', 'cashier@test.local', 'x', 'active'),
              (3, 'Inactive User', 'inactive@test.local', 'x', 'inactive');
            INSERT OR IGNORE INTO roles (id, name, guard_name) VALUES
              (1, 'Admin', 'sanctum'),
              (2, 'Cashier', 'sanctum');
            INSERT OR IGNORE INTO model_has_roles (role_id, model_type, model_id) VALUES
              ((SELECT id FROM roles WHERE name='Admin' LIMIT 1), 'App\\Models\\User', 1),
              ((SELECT id FROM roles WHERE name='Cashier' LIMIT 1), 'App\\Models\\User', 2),
              ((SELECT id FROM roles WHERE name='Cashier' LIMIT 1), 'App\\Models\\User', 3);
            INSERT OR IGNORE INTO permissions (name, guard_name) VALUES
              ('product.view', 'sanctum'),
              ('sale-invoice.view', 'sanctum'),
              ('user.view', 'sanctum');
            INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id) VALUES
              ((SELECT id FROM permissions WHERE name='product.view' LIMIT 1), (SELECT id FROM roles WHERE name='Cashier' LIMIT 1)),
              ((SELECT id FROM permissions WHERE name='sale-invoice.view' LIMIT 1), (SELECT id FROM roles WHERE name='Cashier' LIMIT 1));
            INSERT INTO licenses (id, license_key, payload, valid, activated_at, expires_at)
            VALUES (1, 'TEST-KEY', '{}', 1, '2026-01-01', '2099-12-31');
        ");

        _adminToken = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(_db, 1, "admin_tok");
        _cashierToken = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(_db, 2, "cashier_tok");
        _inactiveToken = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(_db, 3, "inactive_tok");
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

    private async Task<(double MedMs, double AvgMs, double P95Ms, long LogicalOpens)> MeasureEndpointAsync(
        string path, string? token, HttpStatusCode expectedStatus, int runs = 25)
    {
        // Warmup 2 calls
        for (int w = 0; w < 2; w++)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, path);
            if (token != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var res = await _client.SendAsync(req);
            res.StatusCode.Should().Be(expectedStatus);
        }

        KarobarDb.ResetConnectionCounters();
        var times = new List<double>(runs);
        for (int i = 0; i < runs; i++)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, path);
            if (token != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            var sw = Stopwatch.StartNew();
            using var res = await _client.SendAsync(req);
            sw.Stop();
            res.StatusCode.Should().Be(expectedStatus);
            times.Add(sw.Elapsed.TotalMilliseconds);
        }

        times.Sort();
        var med = times[runs / 2];
        var avg = times.Average();
        var p95 = times[Math.Min(runs - 1, (int)(0.95 * runs))];
        var opensPerReq = KarobarDb.LogicalOpenCount / runs;
        return (med, avg, p95, opensPerReq);
    }

    [Fact]
    public async Task Auth_And_Authz_Benchmark_Scenarios()
    {
        var admin = await MeasureEndpointAsync("/api/me", _adminToken, HttpStatusCode.OK);
        var cashier = await MeasureEndpointAsync("/api/me", _cashierToken, HttpStatusCode.OK);
        var invalidTok = await MeasureEndpointAsync("/api/me", "999|badtokenvalue", HttpStatusCode.Unauthorized);

        // Inactive user: 1st request revokes token with 403, subsequent request gets 401
        using (var inactReq1 = new HttpRequestMessage(HttpMethod.Get, "/api/me"))
        {
            inactReq1.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _inactiveToken);
            using var inactRes1 = await _client.SendAsync(inactReq1);
            inactRes1.StatusCode.Should().Be(HttpStatusCode.Forbidden);
        }
        using (var inactReq2 = new HttpRequestMessage(HttpMethod.Get, "/api/me"))
        {
            inactReq2.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _inactiveToken);
            using var inactRes2 = await _client.SendAsync(inactReq2);
            inactRes2.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }

        Console.WriteLine($"[Phase3 Bench] Admin /api/me OK:   med={admin.MedMs:F2}ms avg={admin.AvgMs:F2}ms p95={admin.P95Ms:F2}ms opens/req={admin.LogicalOpens}");
        Console.WriteLine($"[Phase3 Bench] Cashier /api/me OK: med={cashier.MedMs:F2}ms avg={cashier.AvgMs:F2}ms p95={cashier.P95Ms:F2}ms opens/req={cashier.LogicalOpens}");
        Console.WriteLine($"[Phase3 Bench] Invalid 401:        med={invalidTok.MedMs:F2}ms avg={invalidTok.AvgMs:F2}ms p95={invalidTok.P95Ms:F2}ms opens/req={invalidTok.LogicalOpens}");
    }

    [Fact]
    public async Task Repeated_CanAsync_Within_Single_Request_Reuses_Request_Permissions()
    {
        var httpContext = new DefaultHttpContext();
        httpContext.Items["KarobarUserId"] = 2L;
        httpContext.Items[SanctumAuthenticationHandler.UserRolesItemKey] = (IReadOnlyList<string>)new[] { "Cashier" };

        var probe = new ProbeController(_db)
        {
            ControllerContext = new ControllerContext { HttpContext = httpContext }
        };

        await _db.HasTableAsync("permissions"); // warm schema cache
        KarobarDb.ResetConnectionCounters();
        for (int i = 0; i < 5; i++)
        {
            (await probe.CheckPerm("product.view")).Should().BeTrue();
            (await probe.CheckPerm("user.view")).Should().BeFalse();
        }
        Console.WriteLine($"[Phase3 Bench] 10 CanAsync calls in 1 request: opens={KarobarDb.LogicalOpenCount}");
        KarobarDb.LogicalOpenCount.Should().Be(1);
    }

    [Fact]
    public async Task Expired_And_Revoked_Tokens_Are_Rejected_And_Permission_Changes_Apply_Immediately()
    {
        // Expired token must be rejected with 401
        var expiredTok = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(
            _db, 1, "expired_tok", DateTimeOffset.UtcNow.AddMinutes(-5));
        using (var expReq = new HttpRequestMessage(HttpMethod.Get, "/api/me"))
        {
            expReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", expiredTok);
            using var expRes = await _client.SendAsync(expReq);
            expRes.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }

        // Revoked token (deleted from personal_access_tokens) must be rejected with 401
        var revTok = await SanctumAuthenticationHandler.IssuePersonalAccessTokenAsync(_db, 1, "rev_tok");
        var revId = long.Parse(revTok.Split('|')[0]);
        await _db.ExecuteAsync("DELETE FROM personal_access_tokens WHERE id = @id", new { id = revId });
        using (var revReq = new HttpRequestMessage(HttpMethod.Get, "/api/me"))
        {
            revReq.Headers.Authorization = new AuthenticationHeaderValue("Bearer", revTok);
            using var revRes = await _client.SendAsync(revReq);
            revRes.StatusCode.Should().Be(HttpStatusCode.Unauthorized);
        }

        // Permission change takes effect immediately on the next request (no stale cross-request cache)
        await _db.SyncUserPermissionsAsync(2, new[] { "user.view" });
        var ctxAfterGrant = new DefaultHttpContext();
        ctxAfterGrant.Items["KarobarUserId"] = 2L;
        ctxAfterGrant.Items[SanctumAuthenticationHandler.UserRolesItemKey] = (IReadOnlyList<string>)new[] { "Cashier" };
        var probe1 = new ProbeController(_db) { ControllerContext = new ControllerContext { HttpContext = ctxAfterGrant } };
        (await probe1.CheckPerm("user.view")).Should().BeTrue();

        await _db.SyncUserPermissionsAsync(2, Array.Empty<string>());
        var ctxAfterRevoke = new DefaultHttpContext();
        ctxAfterRevoke.Items["KarobarUserId"] = 2L;
        ctxAfterRevoke.Items[SanctumAuthenticationHandler.UserRolesItemKey] = (IReadOnlyList<string>)new[] { "Cashier" };
        var probe2 = new ProbeController(_db) { ControllerContext = new ControllerContext { HttpContext = ctxAfterRevoke } };
        (await probe2.CheckPerm("user.view")).Should().BeFalse();
    }

    [Fact]
    public async Task Concurrent_Authenticated_Requests_Preserve_User_Isolation()
    {
        var tasks = Enumerable.Range(0, 20).Select(async i =>
        {
            var isAdmin = i % 2 == 0;
            using var req = new HttpRequestMessage(HttpMethod.Get, "/api/me");
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", isAdmin ? _adminToken : _cashierToken);
            using var res = await _client.SendAsync(req);
            res.StatusCode.Should().Be(HttpStatusCode.OK);
            var body = await res.Content.ReadAsStringAsync();
            body.Should().Contain(isAdmin ? "admin@test.local" : "cashier@test.local");
        });
        await Task.WhenAll(tasks);
    }

    private sealed class ProbeController : ApiControllerBase
    {
        public ProbeController(KarobarDb db) : base(db) { }
        public Task<bool> CheckPerm(string perm) => CanAsync(perm);
    }
}
