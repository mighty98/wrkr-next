package com.acme.audit;

public interface AuditLog {
  String append(String event);
}
