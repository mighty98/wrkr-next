package com.acme.pay

data class Receipt(val id: String, val status: String, val cents: Long)

interface PaymentGateway {
    fun charge(orderId: String, cents: Long): Receipt
    suspend fun chargeLater(orderId: String): Receipt
    val provider: String
}

class StripeGateway : PaymentGateway {
    override fun charge(orderId: String, cents: Long): Receipt = throw IllegalStateException("REAL STRIPE CHARGE for $orderId")
    override suspend fun chargeLater(orderId: String): Receipt = throw IllegalStateException("REAL STRIPE CHARGE for $orderId")
    override val provider: String get() = "stripe"
}

fun PaymentGateway.chargeTwice(orderId: String): List<Receipt> = listOf(charge(orderId, 1), charge(orderId, 2))
