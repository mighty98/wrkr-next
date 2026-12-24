package example.inventory;

import java.math.BigDecimal;
import org.springframework.boot.Banner;
import org.springframework.boot.CommandLineRunner;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.jdbc.core.JdbcTemplate;

/**
 * An inventory CLI: adds one item and prints every item. Its datasource is
 * Spring Boot's (SPRING_DATASOURCE_URL and credentials), which a storage
 * world binds to an owned MySQL migrated by this repository's Flyway scripts.
 */
@SpringBootApplication
public class InventoryApplication implements CommandLineRunner {
  private final JdbcTemplate jdbc;

  public InventoryApplication(JdbcTemplate jdbc) { this.jdbc = jdbc; }

  public static void main(String[] args) {
    SpringApplication application = new SpringApplication(InventoryApplication.class);
    application.setBannerMode(Banner.Mode.OFF);
    application.setLogStartupInfo(false);
    application.run(args);
  }

  @Override
  public void run(String... args) {
    jdbc.update("INSERT INTO items (name, price) VALUES (?, ?)", "widget", new BigDecimal("2.50"));
    jdbc.query("SELECT name, price FROM items ORDER BY id", row -> { System.out.println(row.getString(1) + "=" + row.getBigDecimal(2).toPlainString()); });
  }
}
