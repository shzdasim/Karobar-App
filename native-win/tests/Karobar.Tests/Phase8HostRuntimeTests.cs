using System.Diagnostics;
using System.Text.Json;
using Karobar.Host;
using Microsoft.Data.Sqlite;
using Xunit;
using Xunit.Abstractions;

namespace Karobar.Tests;

public class Phase8HostRuntimeTests
{
    private readonly ITestOutputHelper _output;

    public Phase8HostRuntimeTests(ITestOutputHelper output)
    {
        _output = output;
    }

    [Fact]
    public void StartupDiagnostics_Is_Disabled_By_Default_And_Records_Monotonic_Stages_When_Enabled()
    {
        var diag = new StartupDiagnostics();
        Assert.False(diag.IsEnabled);

        // No-op when disabled
        diag.MarkStage("ignored_stage");
        Assert.Empty(diag.SnapshotStages());

        // Enabled
        diag.SetEnabledForTest(true);
        diag.MarkStage("process_start");
        Thread.Sleep(5);
        diag.MarkStage("kestrel_ready");

        var stages = diag.SnapshotStages();
        Assert.True(stages.ContainsKey("process_start"));
        Assert.True(stages.ContainsKey("kestrel_ready"));
        Assert.True(stages["kestrel_ready"] >= stages["process_start"]);

        var json = diag.BuildSummaryJsonLine();
        using var doc = JsonDocument.Parse(json);
        Assert.True(doc.RootElement.TryGetProperty("working_set_bytes", out var ws) && ws.GetInt64() > 0);
        Assert.True(doc.RootElement.TryGetProperty("managed_heap_bytes", out var mh) && mh.GetInt64() > 0);
        Assert.True(doc.RootElement.TryGetProperty("stages_ms", out _));
    }

    [Fact]
    public void NativeTabWorkspace_Preserves_Singleton_And_Parallel_Transactional_Tabs()
    {
        var ws = new NativeTabWorkspace();
        var (dash1, createdDash1) = ws.OpenTab("/dashboard");
        var (dash2, createdDash2) = ws.OpenTab("/dashboard");
        Assert.True(createdDash1);
        Assert.False(createdDash2);
        Assert.Equal(dash1.TabId, dash2.TabId);

        // Parallel POS / sale invoice tabs are allowed independently
        var (pos1, createdPos1) = ws.OpenTab("/sale-invoices/pos");
        var (pos2, createdPos2) = ws.OpenTab("/sale-invoices/pos");
        Assert.True(createdPos1);
        Assert.True(createdPos2);
        Assert.NotEqual(pos1.TabId, pos2.TabId);
        Assert.Equal(3, ws.Tabs.Count);

        ws.CloseTab(pos2.TabId);
        Assert.Equal(2, ws.Tabs.Count);
        Assert.Single(ws.ClosedTabs);
    }

    [Fact]
    public async Task KestrelHostServer_Starts_Responds_On_Health_Endpoint_And_Disposes_Cleanly()
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"karobar_phase8_{Guid.NewGuid():N}");
        Directory.CreateDirectory(Path.Combine(tempRoot, "database"));
        var tempDb = Path.Combine(tempRoot, "database", "database.sqlite");
        var prevAppRoot = Environment.GetEnvironmentVariable("KAROBAR_APP_ROOT");
        var prevRootPath = Environment.GetEnvironmentVariable("KAROBAR_ROOT_PATH");
        var prevDbPath = Environment.GetEnvironmentVariable("KAROBAR_DB_PATH");
        Environment.SetEnvironmentVariable("KAROBAR_APP_ROOT", tempRoot);
        Environment.SetEnvironmentVariable("KAROBAR_ROOT_PATH", tempRoot);
        Environment.SetEnvironmentVariable("KAROBAR_DB_PATH", tempDb);
        try
        {
            var netCfg = new NetworkConfigManager();
            var winMgr = new WebView2WindowManager(netCfg);
            var server = new KestrelHostServer(netCfg, winMgr);

            var swStart = Stopwatch.StartNew();
            await server.StartAsync(explicitPort: null, CancellationToken.None, forceStart: true);
            swStart.Stop();

            var port = netCfg.ActivePort;
            Assert.True(port > 0, "KestrelHostServer must bind a non-zero local port.");

            using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{port}") };
            var swHealth = Stopwatch.StartNew();
            var resp = await http.GetAsync("/up");
            swHealth.Stop();
            Assert.True(resp.IsSuccessStatusCode);

            var swStop = Stopwatch.StartNew();
            await server.DisposeAsync();
            swStop.Stop();

            _output.WriteLine($"[Phase8 macOS Host Benchmark] KestrelStart={swStart.Elapsed.TotalMilliseconds:F2} ms, /up={swHealth.Elapsed.TotalMilliseconds:F2} ms, Shutdown={swStop.Elapsed.TotalMilliseconds:F2} ms");
        }
        finally
        {
            Environment.SetEnvironmentVariable("KAROBAR_APP_ROOT", prevAppRoot);
            Environment.SetEnvironmentVariable("KAROBAR_ROOT_PATH", prevRootPath);
            Environment.SetEnvironmentVariable("KAROBAR_DB_PATH", prevDbPath);
            try { SqliteConnection.ClearAllPools(); } catch { }
            try { if (Directory.Exists(tempRoot)) Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }
}
