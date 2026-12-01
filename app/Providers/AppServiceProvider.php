<?php

namespace App\Providers;

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\URL;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    /**
     * Register any application services.
     */
    public function register(): void
    {
        foreach (['framework/views', 'framework/cache/data', 'framework/sessions', 'framework/testing', 'fonts'] as $dir) {
            $path = storage_path($dir);
            if (!is_dir($path)) {
                @mkdir($path, 0775, true);
            }
        }

        if (!config('view.compiled')) {
            config(['view.compiled' => realpath(storage_path('framework/views')) ?: storage_path('framework/views')]);
        }
    }

    /**
     * Bootstrap any application services.
     */
    public function boot(): void
    {
        // The localhost.run tunnel terminates TLS but forwards plain HTTP
        // with NO X-Forwarded-Proto header, so Laravel would emit http://
        // asset URLs on an https:// page (mixed content, browser blocks
        // CSS/JS). Force https only when the request arrives via a tunnel
        // domain; local access (127.0.0.1 / localhost) keeps plain http.
        try {
            $host = request()->getHost();
            if (str_ends_with($host, '.app.lhr.life')) {
                URL::forceScheme('https');
            }
        } catch (\Throwable) {
            // Ignore when no request is available (console, etc.)
        }

        try {
            if (DB::getDriverName() === 'sqlite') {
                DB::unprepared(
                    "PRAGMA temp_store = MEMORY;\n"
                    . "PRAGMA cache_size = -65536;\n"
                    . "PRAGMA mmap_size = 268435456;"
                );
            }
        } catch (\Throwable) {
            // Ignore when DB connection is not yet initialized
        }
    }
}
