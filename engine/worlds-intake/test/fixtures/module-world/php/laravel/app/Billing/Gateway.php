<?php

namespace App\Billing;

final class Gateway
{
    public static function charge(int $amount, string $currency): array { throw new \RuntimeException('the real gateway must not answer the importer'); }
}
