<?php
// A router script for PHP's built-in server, which runs it for every request (several workers serve them).
require __DIR__ . '/vendor/autoload.php';

use App\Http\Checkout;

if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) !== '/orders') return false;
header('Content-Type: application/json');
echo json_encode(Checkout::handle((int) ($_GET['quantity'] ?? 1)));
