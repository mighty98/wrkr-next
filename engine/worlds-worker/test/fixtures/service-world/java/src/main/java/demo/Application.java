// A Spring Boot service: env, wall clock, randomness and an outside API in one route.
package demo;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

@SpringBootApplication
@RestController
public class Application {
  public static void main(String[] args) { SpringApplication.run(Application.class, args); }

  @GetMapping("/quote")
  public Map<String, Object> quote() throws Exception {
    // One client per request: the JDK expires pooled connections on its own real monotonic clock.
    String body = HttpClient.newHttpClient().send(HttpRequest.newBuilder(URI.create("https://api.rates.example.com/v1/rates")).build(), HttpResponse.BodyHandlers.ofString()).body();
    Matcher rate = Pattern.compile("\"rate\"\\s*:\\s*([0-9.]+)").matcher(body);
    double value = rate.find() ? Double.parseDouble(rate.group(1)) : 0;
    String greeting = System.getenv("GREETING");
    return Map.of("greeting", greeting == null ? "" : greeting, "at", Instant.now().toString(), "id", UUID.randomUUID().toString(), "quote", Math.round(100 * value));
  }
}
