<?php
namespace App;

use App\Billing\Gateway;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;

function charge_order(int $amount): array
{
    $request = Request::create('/orders', 'POST', ['amount' => $amount]);
    $charge = Gateway::charge((int) $request->request->get('amount') * 5, currency: 'usd');
    $response = new JsonResponse(['charge' => $charge['id']], $charge['status'] === 'succeeded' ? 201 : 402);
    return ['status' => $response->getStatusCode(), 'body' => json_decode((string) $response->getContent(), true)];
}
