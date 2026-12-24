<?php
namespace App\Report;

use App\Ledger\Book;

final class Closer
{
    public static function close(int $quantity): string
    {
        $entry = Book::record('order', $quantity * 5);
        return "closed {$quantity} as {$entry}";
    }
}
