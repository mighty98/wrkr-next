import java.util.Random;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class Main {
    // The JDK's own timed waits keep the real clock; the program's clock and seeds are the world's.
    public static void main(String[] args) throws Exception {
        long started = System.nanoTime();
        ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
        String scheduled = scheduler.schedule(() -> "done", 50, TimeUnit.MILLISECONDS).get(10, TimeUnit.SECONDS);
        scheduler.shutdown();
        Thread.sleep(20);
        Object polled = new LinkedBlockingQueue<String>().poll(30, TimeUnit.MILLISECONDS);
        String timeout = CompletableFuture.supplyAsync(() -> { try { Thread.sleep(5000); } catch (InterruptedException e) { } return "late"; }).completeOnTimeout("on-time", 40, TimeUnit.MILLISECONDS).get();
        System.out.println("scheduled=" + scheduled);
        System.out.println("polled=" + polled);
        System.out.println("timeout=" + timeout);
        System.out.println("random=" + new Random().nextInt(1000000));
        System.out.println("monotonic=" + (System.nanoTime() - started));
        System.out.println("now=" + System.currentTimeMillis());
        System.exit(0);
    }
}
