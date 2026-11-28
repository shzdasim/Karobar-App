using System.Diagnostics;
using System.Reflection;
using Xunit;
using Xunit.Abstractions;
using Xunit.Sdk;

namespace Karobar.Tests;

public static class QaVerificationRunner
{
    private sealed class ConsoleTestOutputHelper : ITestOutputHelper
    {
        public void WriteLine(string message) => Console.WriteLine($"    [output] {message}");
        public void WriteLine(string format, params object[] args) => Console.WriteLine($"    [output] {string.Format(format, args)}");
    }

    private static object CreateTestInstance(Type testClass, ITestOutputHelper output)
    {
        var outputCtor = testClass.GetConstructor(new[] { typeof(ITestOutputHelper) });
        if (outputCtor != null)
        {
            return outputCtor.Invoke(new object[] { output });
        }

        return Activator.CreateInstance(testClass)
            ?? throw new InvalidOperationException($"Could not instantiate test class '{testClass.FullName}'.");
    }

    public static async Task<int> Main(string[] args)
    {
        Console.WriteLine("==========================================================================");
        Console.WriteLine(" Karobar-App ERP v2 Native Windows Migration — 12-Phase QA Suite Runner");
        Console.WriteLine("==========================================================================");

        var testClasses = typeof(QaVerificationRunner).Assembly
            .GetTypes()
            .Where(t => t is { IsClass: true, IsAbstract: false } &&
                        t.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                            .Any(m => m.GetCustomAttribute<FactAttribute>() != null))
            .OrderBy(t => t.Name)
            .ToList();

        var passed = 0;
        var failed = 0;
        var failures = new List<string>();
        var totalSw = Stopwatch.StartNew();
        var outputHelper = new ConsoleTestOutputHelper();

        foreach (var testClass in testClasses)
        {
            Console.WriteLine($"\n[{testClass.Name}]");
            var methods = testClass.GetMethods(BindingFlags.Public | BindingFlags.Instance)
                .Where(m => m.GetCustomAttribute<FactAttribute>() != null)
                .ToList();

            foreach (var method in methods)
            {
                var dataAttributes = method.GetCustomAttributes<DataAttribute>(inherit: true).ToList();
                var invocations = new List<(string Label, object?[]? Args)>();
                if (dataAttributes.Count > 0)
                {
                    foreach (var attr in dataAttributes)
                    {
                        foreach (var data in attr.GetData(method))
                        {
                            var argLabel = data == null || data.Length == 0
                                ? ""
                                : $"({string.Join(", ", data.Select(a => a?.ToString() ?? "null"))})";
                            invocations.Add(($"{method.Name}{argLabel}", data));
                        }
                    }
                }
                else
                {
                    invocations.Add((method.Name, null));
                }

                foreach (var (label, invokeArgs) in invocations)
                {
                    var sw = Stopwatch.StartNew();
                    object? instance = null;
                    try
                    {
                        instance = CreateTestInstance(testClass, outputHelper);
                        if (instance is IAsyncLifetime asyncLifetime)
                        {
                            await asyncLifetime.InitializeAsync();
                        }

                        var result = method.Invoke(instance, invokeArgs);
                        if (result is Task task)
                        {
                            await task;
                        }
                        sw.Stop();
                        passed++;
                        Console.WriteLine($"  PASS  {label} ({sw.ElapsedMilliseconds} ms)");
                    }
                    catch (Exception ex)
                    {
                        sw.Stop();
                        failed++;
                        var inner = ex is TargetInvocationException tie && tie.InnerException != null ? tie.InnerException : ex;
                        var detail = inner.InnerException != null
                            ? $"{inner.GetType().Name}: {inner.Message} --> {inner.InnerException.GetType().Name}: {inner.InnerException.Message}"
                            : $"{inner.GetType().Name}: {inner.Message}";
                        Console.WriteLine($"  FAIL  {label} ({sw.ElapsedMilliseconds} ms)");
                        Console.WriteLine($"        {detail}");
                        failures.Add($"[{testClass.Name}.{label}] {detail}");
                    }
                    finally
                    {
                        if (instance is IAsyncLifetime asyncLifetimeDispose)
                        {
                            try { await asyncLifetimeDispose.DisposeAsync(); } catch { }
                        }
                        if (instance is IDisposable disposable)
                        {
                            try { disposable.Dispose(); } catch { }
                        }
                    }
                }
            }
        }

        totalSw.Stop();
        Console.WriteLine("\n==========================================================================");
        if (failures.Count > 0)
        {
            Console.WriteLine(" Failed Tests Summary:");
            foreach (var f in failures)
            {
                Console.WriteLine($"  - {f}");
            }
            Console.WriteLine("--------------------------------------------------------------------------");
        }
        Console.WriteLine($" QA Results: {passed} Passed, {failed} Failed (Total Time: {totalSw.ElapsedMilliseconds} ms)");
        Console.WriteLine("==========================================================================");

        return failed == 0 ? 0 : 1;
    }
}
