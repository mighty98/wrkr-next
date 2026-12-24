<?php

namespace App\Http\Controllers;

use App\Billing\Gateway;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

final class CheckoutController
{
    public function store(Request $request): JsonResponse
    {
        $charge = Gateway::charge((int) $request->query('quantity') * 5, currency: 'usd');
        return response()->json(['charge' => $charge['id'], 'status' => $charge['status']], $charge['status'] === 'succeeded' ? 201 : 402);
    }
}
