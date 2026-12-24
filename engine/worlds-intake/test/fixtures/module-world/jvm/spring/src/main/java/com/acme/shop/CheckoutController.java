package com.acme.shop;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class CheckoutController {
  private final CheckoutService checkout;

  public CheckoutController(CheckoutService checkout) {
    this.checkout = checkout;
  }

  @GetMapping("/orders/{id}/checkout")
  public String checkout(@PathVariable("id") String id) throws Exception {
    return checkout.place(id, 1200);
  }
}
