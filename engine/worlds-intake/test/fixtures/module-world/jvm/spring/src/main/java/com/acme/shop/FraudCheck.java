package com.acme.shop;

public interface FraudCheck {
  boolean suspicious(String orderId);
}
