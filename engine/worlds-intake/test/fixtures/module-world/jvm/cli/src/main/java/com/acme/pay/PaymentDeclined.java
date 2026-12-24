package com.acme.pay;

public class PaymentDeclined extends Exception {
  public PaymentDeclined(String message) { super(message); }
}
