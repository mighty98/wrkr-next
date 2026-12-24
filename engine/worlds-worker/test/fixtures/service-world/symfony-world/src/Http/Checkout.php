<?php
namespace App\Http;

use App\Billing\Gateway;

final class Checkout
{
    public static function charge(int $quantity): array
    {
        return Gateway::charge($quantity * 5, currency: 'usd');
    }
}
