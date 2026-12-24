package com.acme.shop;

import com.acme.pay.PaymentGateway;
import com.acme.pay.StripeGateway;

/** Charges orders through its gateway, and once through a fresh provider discovery does not see. */
public class Checkout {
  private final PaymentGateway gateway;

  public Checkout(PaymentGateway gateway) {
    this.gateway = gateway;
  }

  public String place(String orderId) {
    return gateway.charge(orderId);
  }

  public String placeFresh(String orderId) {
    return provider().charge(orderId);
  }

  private static PaymentGateway provider() {
    return new StripeGateway();
  }
}
