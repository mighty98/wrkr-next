package com.acme.audit;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class AuditConfiguration {
  @Bean
  public AuditLog auditLog() {
    return event -> {
      throw new IllegalStateException("REAL AUDIT WRITE " + event);
    };
  }
}
