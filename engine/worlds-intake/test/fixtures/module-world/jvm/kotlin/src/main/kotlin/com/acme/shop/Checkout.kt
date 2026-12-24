package com.acme.shop

import com.acme.pay.Ledger
import com.acme.pay.PaymentGateway
import com.acme.pay.fee

/** Places orders through the gateway and books them in the ledger. */
class Checkout(private val gateway: PaymentGateway) {
    fun place(orderId: String, cents: Long): String {
        val receipt = gateway.charge(orderId, cents + fee(cents))
        val entry = Ledger.record("${receipt.id}:${receipt.cents}")
        return "${receipt.status} $entry"
    }
}
