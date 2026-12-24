<?php
// A router script for PHP's built-in server: Symfony HttpFoundation, a checkout class that owns the payment call,
// beside the env, clock, randomness, an outside rates API and a cache.
require __DIR__ . '/vendor/autoload.php';

use App\Http\Checkout;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;

if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) !== '/orders') return false;

// INCR visits on the cache REDIS_URL names, in the cache's own protocol.
function visits(): int
{
    $cache = parse_url(getenv('REDIS_URL'));
    $connection = fsockopen($cache['host'], $cache['port'] ?? 6379, $code, $message, 10);
    fwrite($connection, "*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n");
    $visits = (int) substr(trim(fgets($connection)), 1);
    fclose($connection);
    return $visits;
}

$request = Request::createFromGlobals();
$charge = Checkout::charge((int) $request->query->get('quantity'));
$rates = json_decode(file_get_contents('https://api.rates.example.com/v1/rates'), true);
(new JsonResponse(['sku' => $request->query->get('sku'), 'charge' => $charge['id'], 'greeting' => getenv('GREETING') ?: null, 'at' => gmdate('Y-m-d\TH:i:s\Z', time()),
    'id' => bin2hex(random_bytes(8)), 'quote' => (int) round(100 * $rates['rate']), 'visits' => visits()]))->send();
