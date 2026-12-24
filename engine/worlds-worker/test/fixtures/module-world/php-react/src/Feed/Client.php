<?php
namespace App\Feed;

final class Client
{
    public static function fetch(int $id): string { throw new \RuntimeException('the real feed must not answer the importer'); }
}
