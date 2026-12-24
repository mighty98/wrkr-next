package com.acme.shop;

import com.acme.pay.StripeGateway;
import java.util.List;

/** The shop's command line: places the orders it is given, then refunds the first receipt. */
public final class Main {
  public static void main(String[] args) throws Exception {
    Checkout checkout = new Checkout(new StripeGateway());
    System.out.println(checkout.place(args.length > 0 ? args[0] : "order-1", 1200));
    System.out.println(checkout.placeAll(List.of("order-2", "order-3")));
    System.out.println(checkout.refund("rcpt-1").get());
  }
}
