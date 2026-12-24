package com.acme.shop;

import com.acme.ledger.Ledger;
import com.acme.pay.PaymentDeclined;
import com.acme.pay.PaymentGateway;
import com.acme.pay.Receipt;
import java.util.List;
import java.util.concurrent.CompletableFuture;

/** Places orders: charges each one, books it, and refunds on request. */
public class Checkout {
  private final PaymentGateway gateway;

  public Checkout(PaymentGateway gateway) {
    this.gateway = gateway;
  }

  public String place(String orderId, long cents) {
    try {
      Receipt receipt = gateway.charge(orderId, cents);
      String entry = Ledger.record(receipt.id() + ":" + receipt.cents());
      return receipt.status() + " " + entry;
    } catch (PaymentDeclined declined) {
      return "declined: " + declined.getMessage();
    }
  }

  public List<String> placeAll(List<String> orders) {
    return orders.stream().map(order -> place(order, 100)).toList();
  }

  public CompletableFuture<String> refund(String receiptId) {
    return gateway.refund(receiptId).thenApply(receipt -> "refunded " + receipt.id() + " " + receipt.status());
  }
}
