using System.Diagnostics;
using FluentAssertions;
using Karobar.Data;
using Karobar.Services.Infrastructure;
using Microsoft.Data.Sqlite;
using Dapper;
using Xunit;

namespace Karobar.Tests;

public class Phase1ConnectionPoolingTests : IDisposable
{
    private readonly string _tempDir;
    private readonly string _dbPath;

    public Phase1ConnectionPoolingTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), $"karobar_phase1_{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempDir);
        _dbPath = Path.Combine(_tempDir, "test_phase1.sqlite");
        KarobarDb.FlushSchemaCache();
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
            if (Directory.Exists(_tempDir))
            {
                Directory.Delete(_tempDir, recursive: true);
            }
        }
        catch { }
    }

    [Fact]
    public async Task Pooled_Connections_Reuse_Physical_Handle_And_Skip_Redundant_Pragmas()
    {
        var db = new KarobarDb(explicitSqlitePath: _dbPath);
        KarobarDb.ResetConnectionCounters();

        for (int i = 0; i < 25; i++)
        {
            await using var conn = await db.OpenConnectionAsync();
            var fk = await conn.ExecuteScalarAsync<long>("PRAGMA foreign_keys;");
            var bt = await conn.ExecuteScalarAsync<long>("PRAGMA busy_timeout;");
            var jm = await conn.ExecuteScalarAsync<string>("PRAGMA journal_mode;");
            var sync = await conn.ExecuteScalarAsync<long>("PRAGMA synchronous;");
            var cs = await conn.ExecuteScalarAsync<long>("PRAGMA cache_size;");

            fk.Should().Be(1);
            bt.Should().Be(15000);
            jm.Should().Be("wal");
            sync.Should().Be(1);
            cs.Should().Be(-32000);
        }

        KarobarDb.LogicalOpenCount.Should().Be(25);
        KarobarDb.PhysicalPragmaInitCount.Should().Be(1);
    }

    [Fact]
    public async Task Transactions_Commit_Rollback_And_Foreign_Keys_Work_With_Pooling()
    {
        var db = new KarobarDb(explicitSqlitePath: _dbPath);

        await db.ExecuteAsync(@"
            CREATE TABLE parents (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
            CREATE TABLE children (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER NOT NULL REFERENCES parents(id));
        ");

        // Foreign key violation must throw when enforced
        Func<Task> invalidInsert = () => db.ExecuteAsync("INSERT INTO children (parent_id) VALUES (99999);");
        await invalidInsert.Should().ThrowAsync<SqliteException>();

        // Rollback must not leave uncommitted state in pooled connection
        await using (var conn = await db.OpenConnectionAsync())
        await using (var tx = await KarobarDb.BeginImmediateTransactionAsync(conn))
        {
            await conn.ExecuteAsync("INSERT INTO parents (name) VALUES ('RolledBack');", transaction: tx);
            await tx.RollbackAsync();
        }

        var countAfterRollback = await db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM parents;");
        countAfterRollback.Should().Be(0);

        // Commit must persist
        await using (var conn = await db.OpenConnectionAsync())
        await using (var tx = await KarobarDb.BeginImmediateTransactionAsync(conn))
        {
            await conn.ExecuteAsync("INSERT INTO parents (name) VALUES ('Committed');", transaction: tx);
            await tx.CommitAsync();
        }

        var countAfterCommit = await db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM parents;");
        countAfterCommit.Should().Be(1);
    }

    [Fact]
    public async Task Concurrent_Reads_And_Immediate_Writes_Complete_Without_Lock_Failures()
    {
        var db = new KarobarDb(explicitSqlitePath: _dbPath);
        await db.ExecuteAsync("CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, val INTEGER NOT NULL);");

        var writeTasks = Enumerable.Range(1, 10).Select(async i =>
        {
            await using var conn = await db.OpenConnectionAsync();
            await using var tx = await KarobarDb.BeginImmediateTransactionAsync(conn);
            await conn.ExecuteAsync("INSERT INTO items (val) VALUES (@v);", new { v = i }, tx);
            await tx.CommitAsync();
        });

        var readTasks = Enumerable.Range(1, 20).Select(_ =>
            db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM items;"));

        await Task.WhenAll(writeTasks.Cast<Task>().Concat(readTasks));

        var total = await db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM items;");
        total.Should().Be(10);
    }

    [Fact]
    public async Task Benchmark_Unpooled_With_Pragmas_Vs_Pooled_KarobarDb()
    {
        var db = new KarobarDb(explicitSqlitePath: _dbPath);
        await db.ExecuteAsync("CREATE TABLE bench (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO bench VALUES (1, 'ok');");

        // Warm up once
        _ = await db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM bench;");

        var unpooledConnStr = new SqliteConnectionStringBuilder
        {
            DataSource = _dbPath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Default,
            Pooling = false,
            DefaultTimeout = 20
        }.ToString();

        const int iterations = 100;

        var swUnpooled = Stopwatch.StartNew();
        for (int i = 0; i < iterations; i++)
        {
            await using var conn = new SqliteConnection(unpooledConnStr);
            await conn.OpenAsync();
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "PRAGMA busy_timeout=15000; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000; PRAGMA foreign_keys=ON;";
            await cmd.ExecuteNonQueryAsync();
            _ = await conn.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM bench;");
        }
        swUnpooled.Stop();

        KarobarDb.ResetConnectionCounters();
        var swPooled = Stopwatch.StartNew();
        for (int i = 0; i < iterations; i++)
        {
            _ = await db.ExecuteScalarAsync<long>("SELECT COUNT(1) FROM bench;");
        }
        swPooled.Stop();

        // Pooled should reuse existing physical handle with 0 new PRAGMA initializations
        KarobarDb.LogicalOpenCount.Should().Be(iterations);
        KarobarDb.PhysicalPragmaInitCount.Should().Be(0);
        swPooled.ElapsedMilliseconds.Should().BeLessThanOrEqualTo(swUnpooled.ElapsedMilliseconds);

        Console.WriteLine($"[Phase1 Benchmark] 100 iterations: Unpooled+Pragmas={swUnpooled.Elapsed.TotalMilliseconds:F2}ms, Pooled={swPooled.Elapsed.TotalMilliseconds:F2}ms");
    }
}
