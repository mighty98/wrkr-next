package com.acme.pay;

import java.util.concurrent.CompletableFuture;

public interface PaymentGateway {
  Charge charge(String orderId, long cents);

  CompletableFuture<Charge> capture(String chargeId);
}
