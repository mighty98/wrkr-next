<?php
namespace App\Http;

use App\Billing\Gateway;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\Request;

final class Checkout
{
    public static function handle(Request $request): JsonResponse
    {
        $charge = Gateway::charge((int) $request->query->get('quantity') * 5, currency: 'usd');
        return new JsonResponse(['charge' => $charge['id'], 'status' => $charge['status']], $charge['status'] === 'succeeded' ? 201 : 402);
    }
}
