using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;

namespace Karobar.Host;

/// <summary>
/// Lightweight, opt-in startup and runtime diagnostics collector for Karobar-Native.
/// Disabled by default in production unless KAROBAR_DIAGNOSTICS=1 or --diagnostics is passed.
/// Never blocks the UI thread and never records sensitive customer or business data.
/// </summary>
public sealed class StartupDiagnostics
{
    public static StartupDiagnostics Current { get; } = new();

    private readonly long _startTimestamp = Stopwatch.GetTimestamp();
    private readonly ConcurrentDictionary<string, double> _stagesMs = new(StringComparer.Ordinal);
    private readonly object _flushLock = new();
    private volatile bool _enabled;
    private volatile bool _firstNavigationRecorded;

    public bool IsEnabled => _enabled;

    public void ConfigureFromEnvironmentAndArgs(string[]? args = null)
    {
        var env = Environment.GetEnvironmentVariable("KAROBAR_DIAGNOSTICS");
        var flag = args != null && args.Any(a =>
            string.Equals(a, "--diagnostics", StringComparison.OrdinalIgnoreCase));
        _enabled = flag || string.Equals(env, "1", StringComparison.OrdinalIgnoreCase) ||
                   string.Equals(env, "true", StringComparison.OrdinalIgnoreCase);
    }

    public void SetEnabledForTest(bool enabled) => _enabled = enabled;

    public void MarkStage(string stageName)
    {
        if (!_enabled || string.IsNullOrWhiteSpace(stageName)) return;
        var elapsedMs = Stopwatch.GetElapsedTime(_startTimestamp).TotalMilliseconds;
        _stagesMs.TryAdd(stageName, Math.Round(elapsedMs, 2));
    }

    public void MarkFirstNavigationOnce()
    {
        if (!_enabled || _firstNavigationRecorded) return;
        _firstNavigationRecorded = true;
        MarkStage("first_navigation_completed");
        FlushAsync();
    }

    public IReadOnlyDictionary<string, double> SnapshotStages()
        => new Dictionary<string, double>(_stagesMs, StringComparer.Ordinal);

    public string BuildSummaryJsonLine()
    {
        using var proc = Process.GetCurrentProcess();
        var payload = new
        {
            timestamp_utc = DateTime.UtcNow.ToString("O"),
            os = Environment.OSVersion.VersionString,
            arch = System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture.ToString(),
            stages_ms = SnapshotStages(),
            working_set_bytes = proc.WorkingSet64,
            private_bytes = proc.PrivateMemorySize64,
            managed_heap_bytes = GC.GetTotalMemory(forceFullCollection: false)
        };
        return JsonSerializer.Serialize(payload);
    }

    public void FlushAsync(string? explicitLogPath = null)
    {
        if (!_enabled) return;
        _ = Task.Run(() =>
        {
            try
            {
                var line = BuildSummaryJsonLine();
                var path = explicitLogPath ?? ResolveDefaultLogPath();
                var dir = Path.GetDirectoryName(path);
                if (!string.IsNullOrWhiteSpace(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                lock (_flushLock)
                {
                    File.AppendAllText(path, line + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch
            {
                // Diagnostics must never fail host startup or shutdown
            }
        });
    }

    private static string ResolveDefaultLogPath()
    {
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        if (!string.IsNullOrWhiteSpace(appData))
        {
            return Path.Combine(appData, NetworkConfigManager.AppDataFolderName, "diagnostics.log");
        }
        return Path.Combine(Path.GetTempPath(), "karobar-native-diagnostics.log");
    }
}
