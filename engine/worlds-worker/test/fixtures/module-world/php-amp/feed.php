<?php
namespace App;

use App\Feed\Client;
use function Amp\async;
use function Amp\Future\await;

/** Fetches every id concurrently in fibers and returns the results in id order. */
function gather(array $ids): array
{
    // await() keeps completion order; the results are returned in id order.
    $results = await(array_map(fn (int $id) => async(fn () => Client::fetch($id)), $ids));
    ksort($results);
    return array_values($results);
}
