<?php
namespace App\Http;

use App\Billing\Gateway;

final class Checkout
{
    public static function handle(int $quantity): array
    {
        $charge = Gateway::charge($quantity * 5, currency: 'usd');
        return ['charge' => $charge['id'], 'worker' => getmypid()];
    }
}
