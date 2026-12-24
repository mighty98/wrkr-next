package com.acme.pay;

import java.util.concurrent.CompletableFuture;

/** The real provider: it needs the network, which a world never has. */
public class StripeGateway implements PaymentGateway {
  @Override public Receipt charge(String orderId, long cents) {
    throw new IllegalStateException("REAL STRIPE CHARGE for " + orderId);
  }

  @Override public CompletableFuture<Receipt> refund(String receiptId) {
    return CompletableFuture.failedFuture(new IllegalStateException("REAL STRIPE REFUND for " + receiptId));
  }

  @Override public long quote(String orderId) { return 0; }
}
