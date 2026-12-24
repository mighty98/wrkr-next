<?php
namespace App;

use App\Feed\Client;
use React\EventLoop\Loop;
use function React\Promise\all;

/** Fetches every id concurrently through promises and returns the results in id order. */
function gather(array $ids): array
{
    $results = null;
    all(array_map(fn (int $id) => Client::fetch($id), $ids))->then(function (array $values) use (&$results) { $results = $values; });
    Loop::run();
    return $results;
}
