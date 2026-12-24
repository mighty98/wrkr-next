package com.acme.shop;

import com.acme.pay.PaymentGateway;
import java.util.List;
import java.util.stream.Collectors;

/** Charges again, from another class: directly and through a method reference. */
public class Reports {
  private final PaymentGateway gateway;

  public Reports(PaymentGateway gateway) {
    this.gateway = gateway;
  }

  public String recharge(String orderId) {
    return gateway.charge(orderId);
  }

  public List<String> rechargeAll(List<String> orders) {
    return orders.stream().map(gateway::charge).collect(Collectors.toList());
  }
}
