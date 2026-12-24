package com.acme.pay;

/** The real provider: it says so on stderr and answers for itself. */
public class StripeGateway implements PaymentGateway {
  @Override public String charge(String orderId) {
    System.err.println("REAL STRIPE CHARGE for " + orderId);
    return "real " + orderId;
  }
}
