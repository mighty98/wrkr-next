package com.acme.shop;

import com.acme.pay.PaymentGateway;
import com.acme.pay.StripeGateway;
import java.util.List;

/** Places one order through the cut call site; every other charge crosses the cut uncontrolled. */
public final class Main {
  public static void main(String[] args) {
    PaymentGateway gateway = new StripeGateway();
    Checkout checkout = new Checkout(gateway);
    System.out.println(checkout.place("order-1"));
    System.out.println(checkout.placeFresh("order-2"));
    Reports reports = new Reports(gateway);
    System.out.println(reports.recharge("order-3"));
    System.out.println(reports.rechargeAll(List.of("order-4", "order-5")));
  }
}
