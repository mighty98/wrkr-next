package com.acme.shop;

import com.acme.pay.PaymentGateway;
import com.acme.pay.StripeGateway;

final class Gateways {
  private Gateways() {}

  static PaymentGateway current() { return new StripeGateway(); }
}
