<?php
namespace App\Ledger;

final class Book
{
    public static function record(string $kind, int $cents): string { throw new \RuntimeException('the real ledger must not answer the importer'); }
}
