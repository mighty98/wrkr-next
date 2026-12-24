<?php
namespace App\Orders;

use App\Mail\Mailer;
use function App\mail_status;

spl_autoload_register(function (string $class): void {
    $file = __DIR__ . '/src/' . str_replace(['App\\', '\\'], ['', '/'], $class) . '.php';
    if (is_file($file)) require $file;
});
require_once __DIR__ . '/src/report.php';

function place_order(string $sku, int $quantity): array
{
    $sent = Mailer::send('ops@example.com', body: "order {$sku}");
    return ['sku' => $sku, 'total' => $quantity * 5, 'sent' => $sent, 'mail' => mail_status()];
}
