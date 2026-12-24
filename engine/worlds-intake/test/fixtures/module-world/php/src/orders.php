<?php
declare(strict_types=1);

namespace App\Orders;

use App\Mail\Mailer;
use App\Billing\{Gateway, Ledger as Book};
use App\Cache\Store;
use App\Clock\SystemClock;
use App\Types\Order;
use App\Events\Bus;
use App\Flags\Flags;
use function App\Support\send_sms;
use function App\Support\{audit, trace};
use const App\Support\LEVEL;

/* Mailer::drop() in a comment is not a call */
// Gateway::drop() neither

function place_order(string $sku, int $quantity = 1): array
{
    $text = 'Mailer::drop() in a string is not a call';
    $sent = Mailer::send(to: 'ops@example.com', subject: "order {$sku}");
    $charge = Gateway::charge($quantity * 5);
    $client = new Gateway('key');
    Book::record($charge);
    Store::put($sku, $charge);
    $ttl = Store::TTL;
    send_sms('+100', "placed");
    audit('placed', $sku);
    $callable = trace(...);
    $now = SystemClock::now();
    $handler = [Bus::class, 'publish'];
    $label = "{$sku}: " . Flags::enabled('x');
    return ['sent' => $sent, 'charge' => $charge, 'client' => $client, 'now' => $now, 'level' => LEVEL, 'ttl' => $ttl];
}

function describe(Order $order): string
{
    return \App\Mail\Mailer::preview($order);
}

$html = <<<HTML
  <p>{$sku}</p> Gateway::drop()
HTML;
?>
<div><?= Flags::enabled('banner') ? 'on' : 'off' ?></div>
