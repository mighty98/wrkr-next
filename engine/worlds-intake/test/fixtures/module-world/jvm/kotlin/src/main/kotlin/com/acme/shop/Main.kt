package com.acme.shop

import com.acme.pay.StripeGateway

fun main(args: Array<String>) {
    val checkout = Checkout(StripeGateway())
    println(checkout.place(args.firstOrNull() ?: "order-1", 1200))
}
