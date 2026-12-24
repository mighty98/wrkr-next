package com.acme.pay;

import java.util.concurrent.CompletableFuture;

/** The payment provider the shop charges through. */
public interface PaymentGateway {
  Receipt charge(String orderId, long cents) throws PaymentDeclined;

  CompletableFuture<Receipt> refund(String receiptId);

  long quote(String orderId);
}
