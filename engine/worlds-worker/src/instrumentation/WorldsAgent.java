package worlds.agent;

import java.io.ByteArrayOutputStream;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.invoke.MethodHandles;
import java.lang.invoke.VarHandle;
import java.nio.ByteOrder;
import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Paths;
import java.nio.file.StandardOpenOption;
import java.security.ProtectionDomain;

/**
 * Worlds process control guest for the JVM (a java agent on the boot
 * class path).
 *
 * JVM service threads read the monotonic clock continuously, so a preloaded
 * guest that answers every monotonic read cannot give the program a
 * deterministic sequence. This agent cuts the program's own reads instead:
 * every System.nanoTime call site in a class outside the JDK is redirected
 * to Clock.nanoTime, and java.util.Random's seed read of System.nanoTime is
 * redirected to Seeds.nanoTime, which draws the next eight bytes of the
 * world's random stream. Both answer from the shared state file with the
 * semantics of packages/contracts/src/process-controls.mjs.
 *
 * A redirect only replaces the class of one constant-pool method reference
 * with another class declaring the same static method and descriptor, so no
 * bytecode, stack map or line table changes. Without the world's environment
 * both targets pass through to System.nanoTime and only count.
 */
public final class WorldsAgent {
  private WorldsAgent() {}

  private static final int LOADS_RUNTIME = 96, MONOTONIC_READS = 48, MONOTONIC_SEQUENCE = 88;
  private static final int RANDOM_CALLS = 56, RANDOM_OFFSET = 64, RANDOM_BYTES = 72;
  private static final long ORIGIN = 1_000_000_000L;
  private static final VarHandle LONGS = MethodHandles.byteBufferViewVarHandle(long[].class, ByteOrder.LITTLE_ENDIAN);
  private static MappedByteBuffer state;
  private static boolean monotonic, random;
  private static long step, seed;

  public static void premain(String arguments, Instrumentation instrumentation) throws Exception {
    String path = System.getenv("WORLDS_PROCESS_STATE");
    if (path == null || path.isEmpty()) return;
    MappedByteBuffer mapped;
    try (FileChannel channel = FileChannel.open(Paths.get(path), StandardOpenOption.READ, StandardOpenOption.WRITE)) {
      mapped = channel.map(FileChannel.MapMode.READ_WRITE, 0, 128);
    }
    byte[] magic = new byte[8];
    for (int i = 0; i < 8; i++) magic[i] = mapped.get(i);
    if (!"PWPROC01".equals(new String(magic, StandardCharsets.ISO_8859_1)) || (long) LONGS.getVolatile(mapped, 8) != 1L) return;
    monotonic = "runtime".equals(System.getenv("WORLDS_CLOCK_MONOTONIC"));
    step = number(System.getenv("WORLDS_CLOCK_STEP"), 1L << 47);
    long seedValue = number(System.getenv("WORLDS_RANDOM_SEED"), 4294967295L);
    random = seedValue >= 0;
    seed = Math.max(seedValue, 0);
    if (monotonic && step <= 0) monotonic = false;
    state = mapped;
    instrumentation.addTransformer(new Redirects(), true);
    instrumentation.retransformClasses(java.util.Random.class);
    LONGS.getAndAdd(state, LOADS_RUNTIME, 1L);
  }

  private static long number(String text, long maximum) {
    if (text == null || text.isEmpty() || text.length() > 19) return -1;
    long value = 0;
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      if (c < '0' || c > '9') return -1;
      value = value * 10 + (c - '0');
    }
    return value <= maximum ? value : -1;
  }

  /** The program's monotonic clock. */
  public static final class Clock {
    private Clock() {}
    public static long nanoTime() {
      MappedByteBuffer s = state;
      if (s == null || !monotonic) return System.nanoTime();
      long n = (long) LONGS.getAndAdd(s, MONOTONIC_SEQUENCE, 1L);
      return ORIGIN + n * step;
    }
  }

  /** The seed java.util.Random's no-argument constructor mixes in. */
  public static final class Seeds {
    private Seeds() {}
    public static long nanoTime() {
      MappedByteBuffer s = state;
      if (s == null) return System.nanoTime();
      LONGS.getAndAdd(s, RANDOM_CALLS, 1L);
      if (!random) return System.nanoTime();
      long offset = (long) LONGS.getAndAdd(s, RANDOM_OFFSET, 8L);
      long value = 0;
      for (int i = 0; i < 8; i++) {
        long at = offset + i;
        value |= ((splitmix(at >>> 3) >>> ((at & 7) * 8)) & 0xffL) << (i * 8);
      }
      LONGS.getAndAdd(s, RANDOM_BYTES, 8L);
      return value;
    }
    private static long splitmix(long index) {
      long z = seed + (index + 1) * 0x9e3779b97f4a7c15L;
      z = (z ^ (z >>> 30)) * 0xbf58476d1ce4e5b9L;
      z = (z ^ (z >>> 27)) * 0x94d049bb133111ebL;
      return z ^ (z >>> 31);
    }
  }

  private static final class Redirects implements ClassFileTransformer {
    @Override
    public byte[] transform(ClassLoader loader, String name, Class<?> redefining, ProtectionDomain domain, byte[] bytes) {
      try {
        if ("java/util/Random".equals(name)) return redirect(bytes, "worlds/agent/WorldsAgent$Seeds");
        // Program classes only: the JDK keeps the real clock for its own scheduling.
        if (loader == null || loader == ClassLoader.getPlatformClassLoader() || name == null || name.startsWith("worlds/agent/")) return null;
        return redirect(bytes, "worlds/agent/WorldsAgent$Clock");
      } catch (RuntimeException error) {
        return null;
      }
    }
  }

  /**
   * Points every constant-pool reference to System.nanoTime()J at `target`
   * by appending one Utf8 and one Class entry; null when the class has none.
   */
  static byte[] redirect(byte[] bytes, String target) {
    int count = u2(bytes, 8), at = 10;
    int[] offsets = new int[count];
    int[] tags = new int[count];
    for (int index = 1; index < count; index++) {
      offsets[index] = at;
      int tag = bytes[at] & 0xff;
      tags[index] = tag;
      switch (tag) {
        case 1: at += 3 + u2(bytes, at + 1); break;
        case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: at += 5; break;
        case 5: case 6: at += 9; index++; break;
        case 7: case 8: case 16: case 19: case 20: at += 3; break;
        case 15: at += 4; break;
        default: return null;
      }
    }
    int end = at, system = -1;
    for (int index = 1; index < count; index++) {
      if (tags[index] == 7 && "java/lang/System".equals(utf8(bytes, offsets, u2(bytes, offsets[index] + 1)))) { system = index; break; }
    }
    if (system < 0 || count + 2 > 0xffff) return null;
    byte[] out = bytes.clone();
    boolean changed = false;
    for (int index = 1; index < count; index++) {
      if (tags[index] != 10 || u2(bytes, offsets[index] + 1) != system) continue;
      int nameAndType = offsets[u2(bytes, offsets[index] + 3)];
      if (!"nanoTime".equals(utf8(bytes, offsets, u2(bytes, nameAndType + 1))) || !"()J".equals(utf8(bytes, offsets, u2(bytes, nameAndType + 3)))) continue;
      out[offsets[index] + 1] = (byte) ((count + 1) >> 8);
      out[offsets[index] + 2] = (byte) (count + 1);
      changed = true;
    }
    if (!changed) return null;
    byte[] targetName = target.getBytes(StandardCharsets.UTF_8);
    ByteArrayOutputStream result = new ByteArrayOutputStream(bytes.length + targetName.length + 8);
    result.write(out, 0, 8);
    result.write((count + 2) >> 8);
    result.write(count + 2);
    result.write(out, 10, end - 10);
    result.write(1);
    result.write(targetName.length >> 8);
    result.write(targetName.length);
    result.write(targetName, 0, targetName.length);
    result.write(7);
    result.write(count >> 8);
    result.write(count);
    result.write(out, end, out.length - end);
    return result.toByteArray();
  }

  private static int u2(byte[] bytes, int at) { return ((bytes[at] & 0xff) << 8) | (bytes[at + 1] & 0xff); }
  private static String utf8(byte[] bytes, int[] offsets, int index) {
    int at = offsets[index];
    if ((bytes[at] & 0xff) != 1) return null;
    return new String(bytes, at + 3, u2(bytes, at + 1), StandardCharsets.UTF_8);
  }
}
