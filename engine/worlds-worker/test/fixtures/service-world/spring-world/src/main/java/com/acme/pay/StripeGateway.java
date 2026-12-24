package com.acme.pay;

import java.util.concurrent.CompletableFuture;
import org.springframework.stereotype.Component;

/** The real provider; a world never reaches it. */
@Component
public class StripeGateway implements PaymentGateway {
  public StripeGateway() {
    System.out.println("REAL STRIPE CLIENT CREATED");
  }

  @Override public Charge charge(String orderId, long cents) {
    throw new IllegalStateException("REAL STRIPE CHARGE for " + orderId);
  }

  @Override public CompletableFuture<Charge> capture(String chargeId) {
    return CompletableFuture.failedFuture(new IllegalStateException("REAL STRIPE CAPTURE for " + chargeId));
  }
}
