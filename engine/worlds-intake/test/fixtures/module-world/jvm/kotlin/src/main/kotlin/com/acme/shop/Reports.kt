package com.acme.shop

import com.acme.pay.PaymentGateway
import com.acme.pay.chargeTwice

/** Reports the shop never runs in a world: each call here is a discovery limit. */
class Reports(private val gateway: PaymentGateway) {
    fun twice(orderId: String) = gateway.chargeTwice(orderId)

    suspend fun later(orderId: String) = gateway.chargeLater(orderId)

    fun provider(): String = gateway.provider

    fun scoped(orderId: String) = gateway.run { charge(orderId, 3) }

    fun all(orders: List<String>) = orders.map { gateway.charge(it, 4) }.map { it.id }

    fun label(orderId: String) = "receipt ${gateway.charge(orderId, 5).id}"
}
