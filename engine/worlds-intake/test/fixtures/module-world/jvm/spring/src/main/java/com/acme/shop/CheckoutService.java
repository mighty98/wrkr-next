package com.acme.shop;

import com.acme.audit.AuditLog;
import com.acme.pay.Charge;
import com.acme.pay.PaymentGateway;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;

/** Charges an order, captures the charge and writes it to the audit log. */
@Service
public class CheckoutService {
  private final PaymentGateway gateway;

  @Autowired
  private AuditLog audit;

  @Autowired
  private ObjectProvider<FraudCheck> fraud;

  public CheckoutService(PaymentGateway gateway) {
    this.gateway = gateway;
  }

  public String place(String orderId, long cents) throws Exception {
    Charge charge = gateway.charge(orderId, cents);
    Charge captured = gateway.capture(charge.id()).get();
    String entry = audit.append(captured.id() + " " + captured.status());
    return captured.status() + " " + captured.cents() + " " + entry;
  }

  public boolean screened(String orderId) {
    return fraud.getIfAvailable() != null;
  }
}
