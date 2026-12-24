package com.acme.shop;

import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

/** With --checkout.order=<id> (and no web server) the application places that order and exits. */
@Component
@ConditionalOnProperty("checkout.order")
public class CheckoutRunner implements CommandLineRunner {
  private final CheckoutService checkout;
  private final org.springframework.core.env.Environment environment;

  public CheckoutRunner(CheckoutService checkout, org.springframework.core.env.Environment environment) {
    this.checkout = checkout;
    this.environment = environment;
  }

  @Override
  public void run(String... args) throws Exception {
    System.out.println(checkout.place(environment.getProperty("checkout.order"), 1200));
  }
}
