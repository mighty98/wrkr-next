import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SecureRandom;

public class Main {
    public static void main(String[] args) throws Exception {
        // System.getenv("IGNORED") in a comment is not a boundary.
        String name = System.getenv("PW_NAME");
        if (name == null) name = "-";
        String stdin = new String(System.in.readAllBytes()).trim();
        String content;
        try {
            content = Files.readString(Path.of("input.txt")).trim();
        } catch (java.io.IOException missing) {
            content = "-";
        }
        Files.writeString(Path.of("result.txt"), name + ":" + content);
        long now = System.currentTimeMillis();
        byte[] noise = new byte[8];
        SecureRandom.getInstance("NativePRNGNonBlocking").nextBytes(noise);
        StringBuilder hex = new StringBuilder();
        for (byte value : noise) hex.append(String.format("%02x", value));
        System.out.println("args=" + String.join(",", args));
        System.out.println("name=" + name);
        System.out.println("stdin=" + stdin);
        System.out.println("file=" + content);
        System.out.println("now=" + now);
        System.out.println("random=" + hex);
        System.err.println("probe done");
        if (args.length > 0 && args[0].equals("fail")) System.exit(3);
    }
}
