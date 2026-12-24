<?php
// A PHP service: env, wall clock, randomness and an outside API in one route.
header('Content-Type: application/json');
if (parse_url($_SERVER['REQUEST_URI'], PHP_URL_PATH) !== '/quote') { http_response_code(404); exit; }
$rates = json_decode(file_get_contents('https://api.rates.example.com/v1/rates'), true);
echo json_encode(['greeting' => getenv('GREETING') ?: null, 'at' => gmdate('Y-m-d\TH:i:s\Z', time()), 'id' => bin2hex(random_bytes(8)), 'quote' => (int) round(100 * $rates['rate'])]);
