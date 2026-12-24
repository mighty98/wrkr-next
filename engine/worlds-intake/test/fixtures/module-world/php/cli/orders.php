<?php
require __DIR__ . '/vendor/autoload.php';

use App\Report\Closer;

// The entry never names the ledger; only src/Report/Closer.php calls it.
echo Closer::close((int) ($argv[1] ?? 1)), "\n";
