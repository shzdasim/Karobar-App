<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        if (!Schema::hasColumn('theme_settings', 'theme_key')) {
            Schema::table('theme_settings', function (Blueprint $table) {
                $table->string('theme_key', 64)->default('apothecary-slate')->after('name');
            });
            DB::table('theme_settings')->whereNull('theme_key')->update(['theme_key' => 'apothecary-slate']);
        }
    }

    public function down(): void
    {
        if (Schema::hasColumn('theme_settings', 'theme_key')) {
            Schema::table('theme_settings', function (Blueprint $table) {
                $table->dropColumn('theme_key');
            });
        }
    }
};
