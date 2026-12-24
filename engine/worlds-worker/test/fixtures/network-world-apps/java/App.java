// A JVM service using java.net.http and the JVM's own trust store settings.
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;

public class App {
  public static void main(String[] args) throws Exception {
    HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    HttpResponse<String> rates = client.send(HttpRequest.newBuilder(URI.create("https://api.rates.example.com/v1/rates")).build(), HttpResponse.BodyHandlers.ofString());
    System.out.println("RATES " + rates.statusCode() + " " + rates.body());
    try {
      client.send(HttpRequest.newBuilder(URI.create("https://telemetry.vendor.example.io/collect")).build(), HttpResponse.BodyHandlers.ofString());
      System.out.println("ESCAPE-ANSWERED");
      System.exit(1);
    } catch (java.io.IOException refused) {
      System.out.println("ESCAPE-REFUSED");
    }
  }
}
