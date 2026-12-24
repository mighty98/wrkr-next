package com.acme.pay

object Ledger {
    fun record(entry: String): String = throw IllegalStateException("REAL LEDGER WRITE $entry")
}

fun fee(cents: Long): Long = throw IllegalStateException("REAL FEE LOOKUP $cents")
