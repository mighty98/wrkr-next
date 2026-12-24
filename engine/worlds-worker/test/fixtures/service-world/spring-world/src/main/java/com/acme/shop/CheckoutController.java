package com.acme.shop;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

/** A checkout whose payment and audit calls the module tier replaces, beside the env, clock, randomness, an outside rates API and a cache. */
@RestController
public class CheckoutController {
  private final CheckoutService checkout;

  public CheckoutController(CheckoutService checkout) {
    this.checkout = checkout;
  }

  @GetMapping("/orders/{id}/checkout")
  public String checkout(@PathVariable("id") String id) throws Exception {
    String placed = checkout.place(id, 1200);
    // One client per request: the JDK expires pooled connections on its own monotonic clock.
    String rates = HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI.create("https://api.rates.example.com/v1/rates")).build(), HttpResponse.BodyHandlers.ofString()).body();
    Matcher rate = Pattern.compile("\"rate\"\\s*:\\s*([0-9.]+)").matcher(rates);
    long quote = Math.round(100 * (rate.find() ? Double.parseDouble(rate.group(1)) : 0));
    return placed + " greeting=" + System.getenv("GREETING") + " at=" + Instant.now() + " id=" + UUID.randomUUID() + " quote=" + quote + " visits=" + visits();
  }

  /** INCR visits on the cache REDIS_URL names, in the cache's own protocol. */
  private static long visits() throws Exception {
    URI cache = URI.create(System.getenv("REDIS_URL"));
    try (Socket socket = new Socket(cache.getHost(), cache.getPort() < 0 ? 6379 : cache.getPort())) {
      OutputStream out = socket.getOutputStream();
      out.write("*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n".getBytes(StandardCharsets.US_ASCII));
      out.flush();
      InputStream in = socket.getInputStream();
      StringBuilder reply = new StringBuilder();
      for (int next; (next = in.read()) != '\n' && next >= 0;) reply.append((char) next);
      return Long.parseLong(reply.toString().trim().substring(1));
    }
  }
}
