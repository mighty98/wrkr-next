import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Random;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

public class Main {
    // Every value below comes from the JVM's own clock or random sources.
    public static void main(String[] args) {
        long started = System.nanoTime();
        List<Integer> deck = new ArrayList<>(List.of(1, 2, 3, 4, 5, 6, 7, 8));
        Collections.shuffle(deck);
        System.out.println("random=" + new Random().nextInt(1000000));
        System.out.println("math=" + Math.random());
        System.out.println("local=" + ThreadLocalRandom.current().nextInt(1000000));
        System.out.println("shuffle=" + deck);
        System.out.println("uuid=" + UUID.randomUUID());
        System.out.println("monotonic=" + (System.nanoTime() - started));
        System.out.println("now=" + System.currentTimeMillis());
    }
}
