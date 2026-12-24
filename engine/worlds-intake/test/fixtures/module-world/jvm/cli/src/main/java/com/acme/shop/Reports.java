package com.acme.shop;

import com.acme.pay.PaymentGateway;
import java.util.List;

/** Reports the shop never runs in a world: each call here is a discovery limit. */
public class Reports {
  private final PaymentGateway gateway;

  public Reports(PaymentGateway gateway) {
    this.gateway = gateway;
  }

  public long total(List<String> orders) {
    return orders.stream().mapToLong(gateway::quote).sum();
  }

  public Object provider() throws Exception {
    return Class.forName("com.acme.pay.StripeGateway").getDeclaredConstructor().newInstance();
  }

  public long fresh(String order) {
    var other = Gateways.current();
    return other.quote(order);
  }
}
