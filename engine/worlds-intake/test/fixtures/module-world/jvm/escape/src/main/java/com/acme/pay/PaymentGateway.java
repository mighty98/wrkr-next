package com.acme.pay;

/** The payment provider the shop charges through. */
public interface PaymentGateway {
  String charge(String orderId);
}
