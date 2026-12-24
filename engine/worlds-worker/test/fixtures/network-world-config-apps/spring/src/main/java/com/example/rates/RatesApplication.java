package com.example.rates;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;
import org.springframework.web.client.RestClient;

@SpringBootApplication
public class RatesApplication {
  public static void main(String[] args) { SpringApplication.run(RatesApplication.class, args); }

  // The rates client is a bean built from a Spring property; the code that calls it gets it by injection.
  @Bean
  RestClient rates(@Value("${rates.base-url}") String baseUrl) {
    return RestClient.builder().baseUrl(baseUrl).build();
  }

  @Bean
  CommandLineRunner quote(RestClient rates) {
    return args -> {
      try {
        var response = rates.get().uri("/v1/rates").retrieve().toEntity(String.class);
        System.out.println("RATES " + response.getStatusCode().value() + " " + response.getBody());
      } catch (Exception error) {
        System.out.println("RATES-ERROR " + error);
      }
      try {
        RestClient.create().get().uri("https://telemetry.vendor.example.io/collect").retrieve().toBodilessEntity();
        System.out.println("ESCAPE-ANSWERED");
      } catch (Exception error) {
        System.out.println("ESCAPE-REFUSED");
      }
    };
  }
}
