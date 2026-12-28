import java.io.*;
import java.lang.reflect.*;
import java.lang.reflect.Proxy;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.*;
import java.net.http.*;
import java.nio.ByteBuffer;
import java.nio.channels.*;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.Supplier;
import java.util.stream.BaseStream;

/**
 * The Java guest of the call protocol (guests.js says what it is asked and what it answers). The project's classes are
 * compiled beside it (guest-java.js) and loaded by a loader of its own.
 *
 * Java knows the type of every argument, so there is nothing to watch: a shape is read from the types. An interface gets
 * a recorded implementation, a function type a recorded function.
 *
 * What a class of the project or of its libraries asks of the outside goes through Held instead: while a class is
 * loaded, its calls of the clock and of chance are pointed there. The clock moves on each time it is read,
 * chance is seeded. Guard holds the rest: files are written only in a folder of its own, a connection goes only to where
 * this program itself listens, and no program starts.
 */
public final class Guest {
  private Guest() {}

  static final PrintStream OUT = System.out;
  static final long NOW = 1736942400000L; // 2025-01-15 12:00 UTC
  static Path work, temp, root;
  static final List<Object> asked = Collections.synchronizedList(new ArrayList<>());
  static final Map<String, Object> handed = new LinkedHashMap<>();
  static final Said said = new Said();
  static final Set<String> lacking = Collections.synchronizedSet(new LinkedHashSet<>()); // what the next answer cannot have here, in words
  static final Set<String> without = Collections.synchronizedSet(new LinkedHashSet<>()); // the same, for every answer: refused while a class was made ready, which is done once

  static final class Said extends ByteArrayOutputStream {
    boolean full;

    @Override public synchronized void write(int b) { if (!reading && !(full |= count > mostLetters)) super.write(b); }
    @Override public synchronized void write(byte[] b, int from, int n) { if (!reading && !(full |= count > mostLetters)) super.write(b, from, n); }
    @Override public synchronized void reset() { super.reset(); full = false; }
  }

  // ---- JSON ----

  static final class Json {
    final String s;
    int at;

    Json(String s) { this.s = s; }

    static Object read(String s) { return new Json(s).value(); }

    char next() { while (s.charAt(at) <= ' ') at++; return s.charAt(at); }

    Object value() {
      char c = next();
      if (c == '{') {
        Map<String, Object> m = new LinkedHashMap<>();
        at++;
        while (next() != '}') {
          String k = text();
          next();
          at++;
          m.put(k, value());
          if (next() == ',') at++;
        }
        at++;
        return m;
      }
      if (c == '[') {
        List<Object> l = new ArrayList<>();
        at++;
        while (next() != ']') {
          l.add(value());
          if (next() == ',') at++;
        }
        at++;
        return l;
      }
      if (c == '"') return text();
      int from = at;
      while (at < s.length() && ",]} \n\r\t".indexOf(s.charAt(at)) < 0) at++;
      String w = s.substring(from, at);
      return w.equals("true") ? (Object) true : w.equals("false") ? (Object) false : w.equals("null") ? null : (Object) Double.parseDouble(w);
    }

    String text() {
      next();
      StringBuilder b = new StringBuilder();
      for (at++; s.charAt(at) != '"'; at++) {
        char c = s.charAt(at);
        if (c != '\\') { b.append(c); continue; }
        c = s.charAt(++at);
        if (c == 'u') { b.append((char) Integer.parseInt(s.substring(at + 1, at + 5), 16)); at += 4; } else b.append(c == 'n' ? '\n' : c == 't' ? '\t' : c == 'r' ? '\r' : c == 'b' ? '\b' : c == 'f' ? '\f' : c);
      }
      at++;
      return b.toString();
    }

    static void write(StringBuilder b, Object v) {
      if (v == null || v instanceof Boolean) b.append(v);
      else if (v instanceof Number) {
        double d = ((Number) v).doubleValue();
        if (v instanceof Double && d == Math.rint(d) && Math.abs(d) < 1e15) b.append((long) d); else b.append(v);
      } else if (v instanceof Map) {
        b.append('{');
        String sep = "";
        for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) { b.append(sep); write(b, String.valueOf(e.getKey())); b.append(':'); write(b, e.getValue()); sep = ","; }
        b.append('}');
      } else if (v instanceof Collection) {
        b.append('[');
        String sep = "";
        for (Object x : (Collection<?>) v) { b.append(sep); write(b, x); sep = ","; }
        b.append(']');
      } else {
        b.append('"');
        for (char c : String.valueOf(v).toCharArray()) if (c == '"' || c == '\\') b.append('\\').append(c); else if (c < ' ' || c > '~') b.append(String.format("\\u%04x", (int) c)); else b.append(c);
        b.append('"');
      }
    }
  }

  static Map<String, Object> map(Object... kv) {
    Map<String, Object> m = new LinkedHashMap<>();
    for (int i = 0; i < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
    return m;
  }

  /** What an answer begins with, on a line of its own. The code that is called does not get it. */
  private static String key;

  static void write(Map<String, Object> row) {
    if ((row.containsKey("input") || row.containsKey("loaded")) && !wrkr.Ran.passed.isEmpty()) row.put("ran", new ArrayList<>(wrkr.Ran.passed));
    wrkr.Ran.passed.clear();
    Set<String> lacks = new LinkedHashSet<>(without);
    lacks.addAll(lacking);
    if (row.containsKey("input") && !lacks.isEmpty()) { List<Object> l = new ArrayList<>(); for (String x : lacks) l.add(cut(x)); row.put("lacks", l); }
    if (row.containsKey("input") || row.containsKey("loaded")) lacking.clear();
    tell(row);
  }

  static void tell(Map<String, Object> row) {
    StringBuilder b = new StringBuilder("\n").append(key).append(' ');
    Json.write(b, row);
    synchronized (OUT) { OUT.print(b.append('\n')); OUT.flush(); }
  }

  @SuppressWarnings("unchecked")
  static Map<String, Object> obj(Object x) { return x instanceof Map ? (Map<String, Object>) x : null; }

  @SuppressWarnings("unchecked")
  static List<Object> list(Object x) { return x instanceof List ? (List<Object>) x : new ArrayList<>(); }

  static final int MOST_ASKED = 5000;

  static void note(String name, Object... with) {
    if (reading || asked.size() > MOST_ASKED) return;
    List<Object> l = new ArrayList<>();
    for (Object x : with) l.add(ser(x));
    asked.add(asked.size() < MOST_ASKED ? map("call", name, "with", l) : cut("what it asked after the first " + MOST_ASKED + " questions"));
  }

  /** Something is refused: what comes after that, no answer can have (in words). Said where it happens among what was asked. */
  static void kept(String from) { if (reading) return; asked.add(map("refused", from)); if (StackWalker.getInstance().walk(all -> all.anyMatch(f -> f.getMethodName().equals("<clinit>")))) without.add(from); if (lacking.add(from)) tell(map("refused", from)); }

  // ---- what came back ----
  //
  // A value is written whole, as a list of its parts, each once (value.js says how it reads).

  static double mostParts, mostLetters;
  static volatile boolean reading; // while a value is read, what its methods ask or print is not the code's doing

  /** What takes the place of something that is not told whole: never the same as anything. */
  static Map<String, Object> cut(String why) { return map("$", "more", "why", why, "unread", true); }

  static final class TooLarge extends RuntimeException {}

  static Object ser(Object v) { return ser(v, false); }

  /** `whole`: private fields among the others; else they stand aside: what is not the same there is no difference, and is not the same. */
  static Object ser(Object v, boolean whole) {
    Parts parts = new Parts(whole);
    Object first = parts.part(v);
    if (obj(first) == null) return first;
    if (!obj(first).containsKey("$n")) return map("$all", List.of(first));
    boolean was = reading;
    reading = true;
    try {
      List<Object> out = new ArrayList<>();
      for (int i = 0; i < parts.things.size(); i++) {
        if (parts.things.size() > mostParts || parts.letters > mostLetters) throw new TooLarge();
        Object x = parts.things.get(i);
        parts.now = i;
        try { out.add(parts.written(x)); } catch (TooLarge e) { throw e; } catch (ReflectiveOperationException | RuntimeException | StackOverflowError e) { out.add(map("$", x.getClass().getSimpleName(), "unread", true)); }
      }
      return parts.aside.isEmpty() ? map("$all", out) : map("$all", out, "aside", map("private", ser(parts.aside, true)));
    } catch (TooLarge e) {
      return map("$all", List.of(cut("a value too large to be written down")));
    } finally { reading = was; }
  }

  static final class Parts {
    final List<Object> things = new ArrayList<>();
    final IdentityHashMap<Object, Integer> at = new IdentityHashMap<>();
    final List<Object> aside = new ArrayList<>(); // [the thing's number, the name of its private field, what it holds]
    final boolean whole;
    int now;
    long letters;

    Parts(boolean whole) { this.whole = whole; }

    String text(String s) { letters += s.length(); return s; }

    Object part(Object v) {
      if (v == null || v instanceof Boolean || v instanceof Integer || v instanceof Short || v instanceof Byte) return v;
      if (v instanceof Long) return Math.abs((Long) v) <= 1L << 53 ? v : map("$", "bigint", "v", v.toString());
      if (v instanceof Double || v instanceof Float) { double x = ((Number) v).doubleValue(); return Double.isNaN(x) || Double.isInfinite(x) || x == 0 && 1 / x < 0 ? map("$", String.valueOf(x)) : x == Math.rint(x) && Math.abs(x) <= 1L << 53 ? map("$", "float", "v", x) : (Object) x; }
      if (v instanceof CharSequence || v instanceof Character) return text(v.toString());
      if (v instanceof Enum) return map("$", ((Enum<?>) v).getDeclaringClass().getSimpleName(), "v", ((Enum<?>) v).name());
      if (v instanceof Class) return map("$", "class", "name", ((Class<?>) v).getName());
      Integer n = at.putIfAbsent(v, things.size());
      if (n == null) { n = things.size(); things.add(v); }
      return map("$n", n);
    }

    List<Object> each(Iterator<?> i) { List<Object> l = new ArrayList<>(); while (i.hasNext()) { if (l.size() > mostParts) throw new TooLarge(); l.add(part(i.next())); } return l; }

    /** By their names; in pairs when a name is none, or looks like a mark of this protocol. */
    Object named(List<Object[]> pairs) {
      boolean plain = true;
      for (Object[] p : pairs) plain &= p[0] instanceof String && !((String) p[0]).startsWith("$");
      Map<String, Object> m = new LinkedHashMap<>();
      List<Object> l = new ArrayList<>();
      for (Object[] p : pairs) if (plain) m.put(text((String) p[0]), part(p[1])); else l.add(Arrays.asList(part(p[0]), part(p[1])));
      return plain ? m : l;
    }

    /** What has no order, always in the same one: by what it is. */
    <T> List<T> sorted(Collection<T> all, java.util.function.Function<T, Object> by) {
      // (A set in a set in a set: from there on as they come, or one that holds itself would never end.)
      if (sorting > 2) return new ArrayList<>(all);
      sorting++;
      try {
        Map<T, String> text = new IdentityHashMap<>();
        for (T x : all) { StringBuilder b = new StringBuilder(); Json.write(b, ser(by.apply(x))); text.put(x, b.toString()); }
        List<T> l = new ArrayList<>(all);
        l.sort(Comparator.comparing(text::get));
        return l;
      } finally { sorting--; }
    }

    Object written(Object v) throws ReflectiveOperationException {
      Class<?> c = v.getClass();
      String name = c.getSimpleName();
      if (v instanceof Throwable) { Map<String, Object> e = map("$", "Error", "name", name, "message", String.valueOf(((Throwable) v).getMessage())); Object more = named(errorFields((Throwable) v)); if (more instanceof List || !((Map<?, ?>) more).isEmpty()) e.put("with", more); return e; }
      if (v instanceof byte[]) return map("$", "bytes", "v", text(Base64.getEncoder().encodeToString((byte[]) v)));
      if (c.isArray()) { List<Object> l = new ArrayList<>(); int n = Array.getLength(v); if (n > mostParts) throw new TooLarge(); for (int i = 0; i < n; i++) l.add(part(Array.get(v, i))); return l; }
      if (v instanceof Optional) return map("$", "Optional", "v", part(((Optional<?>) v).orElse(null)));
      if (v instanceof Yielded) { Yielded y = (Yielded) v; Map<String, Object> m = map("$", "iterator", "v", each(y.all.iterator())); if (!y.ended) m.put("rest", cut("what an iterator gives after the first " + y.all.size())); return m; }
      if (v instanceof BaseStream || v instanceof Iterator) return map("$", "iterator", "unread", true);
      if (v instanceof Collection) {
        Collection<?> all = (Collection<?>) v;
        if (all.size() > mostParts) throw new TooLarge();
        if (!(v instanceof Set) || v instanceof SortedSet || v instanceof LinkedHashSet) return each(all.iterator());
        return map("$", "Set", "v", each(sorted(all, x -> x).iterator()));
      }
      if (v instanceof Map) {
        Collection<? extends Map.Entry<?, ?>> all = ((Map<?, ?>) v).entrySet();
        if (all.size() > mostParts) throw new TooLarge();
        List<Object[]> pairs = new ArrayList<>();
        for (Map.Entry<?, ?> e : v instanceof SortedMap || v instanceof LinkedHashMap ? all : sorted(all, e -> e.getKey())) pairs.add(new Object[] {e.getKey(), e.getValue()});
        Object fields = named(pairs);
        return fields instanceof List ? map("$", "Map", "v", fields) : fields;
      }
      if (v instanceof Given) return written(((Given) v).fields);
      if (Proxy.isProxyClass(c)) return Proxy.getInvocationHandler(v) instanceof Given ? map("$", "function", "name", "") : map("$", "function", "name", "", "unread", true);
      if (c.isSynthetic() || c.getName().contains("$$Lambda")) {
        // (What a function holds of the one it was made in is its own affair.)
        Map<String, Object> f = map("$", "function", "name", "", "unread", true);
        List<Object[]> held = c.getClassLoader() instanceof Loader ? fieldsOf(v, Object.class) : List.of();
        if (whole && !held.isEmpty()) f.put("v", named(held));
        if (!whole) for (Object[] x : held) aside.add(Arrays.asList(now, x[0], x[1]));
        return f;
      }
      // (An object of a library says what it is itself, or nobody can say it.)
      if (!ours(c)) return says(c) ? map("$", name, "v", text(v.toString())) : map("$", name, "unread", true);
      List<Object[]> shown = new ArrayList<>(), held = new ArrayList<>();
      for (Object[] f : fieldsOf(v, Object.class)) (whole || (Boolean) f[2] ? shown : held).add(f);
      for (Object[] f : held) aside.add(Arrays.asList(now, f[0], f[1]));
      return shown.isEmpty() && says(c) ? map("$", name, "v", text(v.toString())) : map("$", name, "v", named(shown));
    }
  }

  static int sorting;

  static boolean says(Class<?> c) { try { return c.getMethod("toString").getDeclaringClass() != Object.class; } catch (NoSuchMethodException e) { return false; } }

  /** Can others see this field: is it public, or does a public method give it out? */
  static boolean shown(Class<?> c, Field f) {
    String up = Character.toUpperCase(f.getName().charAt(0)) + f.getName().substring(1);
    boolean seen = Modifier.isPublic(f.getModifiers());
    for (String g : new String[] {"get" + up, "is" + up, f.getName()}) try { seen |= Modifier.isPublic(c.getMethod(g).getModifiers()); } catch (NoSuchMethodException e) { /* not shown so */ }
    return seen;
  }

  /** The fields of an object: [name, what it holds, does it show it? (a public one, or one it has a getter for)]. */
  static List<Object[]> fieldsOf(Object v, Class<?> upTo) throws ReflectiveOperationException {
    Class<?> c = v.getClass();
    Map<String, Object[]> all = new TreeMap<>();
    for (Class<?> k = c; k != null && k != upTo; k = k.getSuperclass()) for (Field f : k.getDeclaredFields()) {
      if (Modifier.isStatic(f.getModifiers()) || f.isSynthetic() && !f.getName().startsWith("val$") || all.containsKey(f.getName())) continue;   // (val$: what a class inside a method holds of that)
      f.setAccessible(true);
      all.put(f.getName(), new Object[] {f.getName(), f.get(v), shown(c, f)});
    }
    return new ArrayList<>(all.values());
  }

  /** What an error carries beside its message: the fields the project gave it, and what it says was the cause. */
  static List<Object[]> errorFields(Throwable e) {
    List<Object[]> l = new ArrayList<>();
    if (ours(e.getClass())) try { Class<?> up = e.getClass(); while (ours(up)) up = up.getSuperclass(); l.addAll(fieldsOf(e, up)); } catch (ReflectiveOperationException none) { /* its message says it all */ }
    if (e.getCause() != null && e.getCause() != e) l.add(new Object[] {"cause", e.getCause()});
    return l;
  }

  static boolean ours(Class<?> c) { return c.getClassLoader() instanceof Loader && ((Loader) c.getClassLoader()).own(c.getName()); }

  static Map<String, Object> fault(Throwable e) {
    Map<String, Object> m = map("name", e.getClass().getSimpleName(), "message", String.valueOf(e.getMessage())), more = new LinkedHashMap<>();
    for (Object[] f : errorFields(e)) more.put((String) f[0], f[1]);
    if (!more.isEmpty()) m.put("with", ser(more));
    return m;
  }

  /** What an iterator or a stream gave when it was gone through; `ended`: all of it. */
  static final class Yielded { final List<Object> all = new ArrayList<>(); boolean ended; }

  static final int YIELDS = 300;

  static Object gone(Object v) {
    if (!(v instanceof BaseStream || v instanceof Iterator)) return v;
    Yielded y = new Yielded();
    Iterator<?> i = v instanceof BaseStream ? ((BaseStream<?, ?>) v).iterator() : (Iterator<?>) v;
    while (y.all.size() < YIELDS && i.hasNext()) y.all.add(i.next());
    y.ended = y.all.size() < YIELDS || !i.hasNext();
    return y;
  }

  // ---- what the code is given ----

  /** A recorded implementation of an interface: every call is noted, and answered as its input says. */
  static final class Given implements InvocationHandler {
    final Map<String, Object> fields;
    final String only; // the name of a function; null for an object with several
    final Map<String, Integer> used = new HashMap<>();

    Given(Map<String, Object> fields, String only) { this.fields = fields; this.only = only; }

    @Override
    public Object invoke(Object self, Method m, Object[] args) throws Throwable {
      if (args == null) args = new Object[0];
      if (m.getDeclaringClass() == Object.class) return m.getName().equals("equals") ? self == args[0] : m.getName().equals("hashCode") ? (Object) 1 : "given";
      if (m.isDefault() && (only != null || !fields.containsKey(m.getName()))) {
        Class<?> face = m.getDeclaringClass();
        return java.lang.invoke.MethodHandles.privateLookupIn(face, java.lang.invoke.MethodHandles.lookup()).unreflectSpecial(m, face).bindTo(self).invokeWithArguments(args);
      }
      String name = only != null ? only : m.getName();
      note(name, args);
      for (int i = 0; i < args.length; i++) if (args[i] != null && isFunction(m.getParameterTypes()[i]) && !(Proxy.isProxyClass(args[i].getClass()))) {
        String key = name + "#" + (i + 1);
        for (int n = 2; handed.containsKey(key); n++) key = name + "#" + (i + 1) + "." + n;
        handed.put(key, new Object[] {args[i], m.getParameterTypes()[i]});
      }
      Map<String, Object> spec = only != null ? fields : obj(fields.get(name));
      List<Object> answers = spec == null ? new ArrayList<>() : list(spec.get("a"));
      int n = used.merge(name, 1, Integer::sum);
      if (n > 1000) throw new IllegalStateException(name + " was called more than 1000 times");
      Object x = answers.isEmpty() ? null : answers.get(Math.min(n, answers.size()) - 1);
      if (obj(x) != null && obj(x).containsKey("$later")) x = obj(x).get("$later");
      if (obj(x) != null && obj(x).containsKey("$throw")) {
        // (What it says it throws, when it says so and that can be made.)
        for (Class<?> e : m.getExceptionTypes()) try { throw (Throwable) e.getConstructor(String.class).newInstance(name + " failed"); } catch (ReflectiveOperationException | ClassCastException none) { /* the next */ }
        throw new RuntimeException(name + " failed");
      }
      if (Boolean.FALSE.equals(x) && raw(m.getGenericReturnType()) != Boolean.class && m.getReturnType() != boolean.class) x = null;   // it says no: nothing
      return m.getReturnType() == void.class ? null : make(m.getGenericReturnType(), x);
    }
  }

  static Method onlyMethod(Class<?> c) {
    if (!c.isInterface()) return null;
    Method one = null;
    for (Method m : c.getMethods()) {
      if (!Modifier.isAbstract(m.getModifiers())) continue;
      try { Object.class.getMethod(m.getName(), m.getParameterTypes()); continue; } catch (NoSuchMethodException e) { /* its own */ }
      if (one != null) return null;
      one = m;
    }
    return one;
  }

  static boolean isFunction(Class<?> c) { return !ours(c) && onlyMethod(c) != null && !Iterable.class.isAssignableFrom(c) && !Map.class.isAssignableFrom(c) && !CharSequence.class.isAssignableFrom(c) && !Comparable.class.isAssignableFrom(c) && !AutoCloseable.class.isAssignableFrom(c); }

  static class Cannot extends RuntimeException {
    Cannot(Object x, Object t) { super("cannot give " + x + " as " + t); }
  }

  static Class<?> raw(Type t) {
    if (t instanceof Class) return (Class<?>) t;
    if (t instanceof ParameterizedType) return raw(((ParameterizedType) t).getRawType());
    if (t instanceof GenericArrayType) return Array.newInstance(raw(((GenericArrayType) t).getGenericComponentType()), 0).getClass();
    if (t instanceof WildcardType) return raw(((WildcardType) t).getUpperBounds()[0]);
    if (t instanceof TypeVariable) return raw(((TypeVariable<?>) t).getBounds()[0]);
    return Object.class;
  }

  static Type arg(Type t, int i) { return t instanceof ParameterizedType && ((ParameterizedType) t).getActualTypeArguments().length > i ? ((ParameterizedType) t).getActualTypeArguments()[i] : Object.class; }

  /** Types of the platform, made from a text or a number. */
  static Object example(Class<?> c, Object x) {
    String s = x instanceof Double && (Double) x == Math.rint((Double) x) ? String.valueOf(((Double) x).longValue()) : String.valueOf(x);
    double n = x instanceof Double ? (Double) x : 1;
    Instant at = Instant.ofEpochMilli(NOW).plus(Duration.ofHours((long) n - 1));
    if (c == Instant.class) return at;
    if (c == LocalDate.class) return at.plus(Duration.ofDays((long) n - 1)).atZone(ZoneOffset.UTC).toLocalDate();
    if (c == LocalDateTime.class) return LocalDateTime.ofInstant(at, ZoneOffset.UTC);
    if (c == LocalTime.class) return LocalTime.ofInstant(at, ZoneOffset.UTC);
    if (c == ZonedDateTime.class) return at.atZone(ZoneOffset.UTC);
    if (c == OffsetDateTime.class) return at.atOffset(ZoneOffset.UTC);
    if (c == Duration.class) return Duration.ofSeconds((long) n);
    if (c == Date.class) return Date.from(at);
    if (c == Clock.class) return new Held.Moving(ZoneOffset.UTC);
    if (c == ZoneId.class) return ZoneOffset.UTC;
    if (c == Locale.class) return Locale.ROOT;
    if (c == BigDecimal.class) return new BigDecimal(s);
    if (c == BigInteger.class) return new BigInteger(s);
    if (c == UUID.class) return new UUID(0, (long) n);
    if (c == Path.class) return Paths.get(s);
    if (c == File.class) return new File(s);
    if (c == URI.class) return URI.create(s);
    if (c == InputStream.class) return new ByteArrayInputStream(s.getBytes(StandardCharsets.UTF_8));
    if (c == Reader.class) return new StringReader(s);
    if (c == OutputStream.class) return new ByteArrayOutputStream();
    if (c == Writer.class) return new StringWriter();
    if (c == Executor.class || c == ExecutorService.class) return ForkJoinPool.commonPool();
    if (c == java.nio.charset.Charset.class) return StandardCharsets.UTF_8;
    return null;
  }

  static final Set<Class<?>> TIMES = Set.of(Instant.class, LocalDate.class, LocalDateTime.class, LocalTime.class, ZonedDateTime.class, OffsetDateTime.class, Duration.class, Date.class, BigDecimal.class, BigInteger.class, UUID.class);

  static boolean isExample(Class<?> c) { return TIMES.contains(c) || example(c, "x") != null; }

  @SuppressWarnings({"unchecked", "rawtypes"})
  static Object make(Type t, Object x) throws Exception {
    Class<?> c = raw(t);
    Map<String, Object> m = obj(x);
    if (m != null && (m.containsKey("$u"))) x = null;
    if (m != null && m.containsKey("$t")) x = m.get("$t");
    if (m != null && m.containsKey("$name")) { if (!c.isEnum()) return fail(x, c); x = m.get("$name"); }
    if (x == null) return !c.isPrimitive() ? null : c == boolean.class ? (Object) false : c == char.class ? (Object) '\0' : c == int.class ? (Object) 0 : c == long.class ? (Object) 0L : c == double.class ? (Object) 0.0 : c == float.class ? (Object) 0f : c == short.class ? (Object) (short) 0 : (Object) (byte) 0;
    if (c == Object.class) return x instanceof Double && (Double) x == Math.rint((Double) x) ? (Object) ((Double) x).intValue() : m != null && m.containsKey("$f") ? null : x;
    if (c == String.class || c == CharSequence.class) return x instanceof Double ? String.valueOf(((Double) x).longValue()) : x instanceof String ? x : fail(x, c);
    if (c == boolean.class || c == Boolean.class) return x instanceof Boolean ? x : (Object) !(x.equals(0.0) || x.equals(""));
    if (c == char.class || c == Character.class) return x instanceof String && ((String) x).length() > 0 ? (Object) ((String) x).charAt(0) : x instanceof Double ? (Object) (char) ((Double) x).intValue() : fail(x, c);
    if (c.isPrimitive() || Number.class == c || Number.class.isAssignableFrom(c) && c.getName().startsWith("java.lang.")) {
      if (!(x instanceof Double)) return fail(x, c);
      double n = (Double) x;
      boolean whole = n == Math.rint(n);
      if (c == double.class || c == Double.class || c == Number.class) return n;
      if (c == float.class || c == Float.class) return (float) n;
      if (!whole) return fail(x, c);
      return c == int.class || c == Integer.class ? (Object) (int) n : c == long.class || c == Long.class ? (Object) (long) n : c == short.class || c == Short.class ? (Object) (short) n : (Object) (byte) n;
    }
    if (c.isEnum()) { for (Object e : c.getEnumConstants()) if (((Enum<?>) e).name().equals(x)) return e; return fail(x, c); }
    if (isExample(c)) { Object made = example(c, x); return made == null ? fail(x, c) : made; }
    if (c == Optional.class) return Optional.ofNullable(make(arg(t, 0), x));
    if (c == CompletableFuture.class || c == CompletionStage.class || c == Future.class) return CompletableFuture.completedFuture(make(arg(t, 0), x));
    if (c.isArray()) {
      if (c == byte[].class && x instanceof String) return ((String) x).getBytes(StandardCharsets.UTF_8);
      if (!(x instanceof List)) return fail(x, c);
      Type e = t instanceof GenericArrayType ? ((GenericArrayType) t).getGenericComponentType() : c.getComponentType();
      List<Object> l = list(x);
      Object a = Array.newInstance(c.getComponentType(), l.size());
      for (int i = 0; i < l.size(); i++) Array.set(a, i, make(e, l.get(i)));
      return a;
    }
    if (Iterable.class.isAssignableFrom(c) && !ours(c) || c == Iterator.class || c == java.util.stream.Stream.class) {
      if (!(x instanceof List)) return fail(x, c);
      List<Object> l = new ArrayList<>();
      for (Object e : list(x)) l.add(make(arg(t, 0), e));
      if (c == Iterator.class) return l.iterator();
      if (c == java.util.stream.Stream.class) return l.stream();
      if (c.isInstance(l)) return l;
      Collection into = c.isInterface() ? c.isAssignableFrom(LinkedHashSet.class) ? new LinkedHashSet<>() : c.isAssignableFrom(TreeSet.class) ? new TreeSet<>() : new ArrayDeque<>() : (Collection) c.getDeclaredConstructor().newInstance();
      into.addAll(l);
      return into;
    }
    if (Map.class.isAssignableFrom(c) && !ours(c)) {
      if (m == null) return fail(x, c);
      Map into = c.isAssignableFrom(LinkedHashMap.class) ? new LinkedHashMap<>() : c.isInterface() ? c.isAssignableFrom(TreeMap.class) ? new TreeMap<>() : new ConcurrentHashMap<>() : (Map) c.getDeclaredConstructor().newInstance();
      for (Map.Entry<String, Object> e : fieldsOf(m).entrySet()) into.put(make(arg(t, 0), number(raw(arg(t, 0)), e.getKey())), make(arg(t, 1), e.getValue()));
      return into;
    }
    if (c.isInterface()) {
      if (m == null) return fail(x, c);
      boolean one = m.containsKey("$f");
      return Proxy.newProxyInstance(c.getClassLoader() == null ? Guest.class.getClassLoader() : c.getClassLoader(), new Class<?>[] {c}, new Given(one ? m : fieldsOf(m), one ? String.valueOf(m.get("$f")) : null));
    }
    if (Modifier.isAbstract(c.getModifiers())) return null;
    if (m == null) return fail(x, c);
    return build(c, fieldsOf(m));
  }

  static Object number(Class<?> c, String s) { try { return Number.class.isAssignableFrom(c) ? (Object) Double.parseDouble(s) : s; } catch (NumberFormatException e) { return s; } }

  static Object fail(Object x, Object t) { throw new Cannot(x, t); }

  static Map<String, Object> fieldsOf(Map<String, Object> m) { return obj(m.get("$o")) != null ? obj(m.get("$o")) : m; }

  static Constructor<?> maker(Class<?> c, int args) {
    Constructor<?>[] all = c.getDeclaredConstructors();
    Arrays.sort(all, Comparator.comparing((Constructor<?> k) -> !Modifier.isPublic(k.getModifiers())).thenComparing(k -> k.getParameterCount()).thenComparing(Constructor::toGenericString));
    for (Constructor<?> k : all) if (k.getParameterCount() == args && !k.isSynthetic()) return k;
    for (Constructor<?> k : all) if (!k.isSynthetic()) return k;
    return null;
  }

  /** An object of a class with these fields: through its constructor as far as that asks for them, then its setters. */
  static Object build(Class<?> c, Map<String, Object> fields) throws Exception {
    Constructor<?> k = maker(c, -1);
    if (k == null) return null;
    k.setAccessible(true);
    Parameter[] ps = k.getParameters();
    Type[] ts = k.getGenericParameterTypes();
    Object[] args = new Object[ps.length];
    Set<String> done = new HashSet<>();
    for (int i = 0; i < ps.length; i++) { args[i] = make(ts.length == ps.length ? ts[i] : ps[i].getType(), fields.get(ps[i].getName())); done.add(ps[i].getName()); }
    Object made = k.newInstance(args);
    for (Map.Entry<String, Object> e : fields.entrySet()) if (!done.contains(e.getKey())) for (Class<?> up = c; up != null && up != Object.class; up = up.getSuperclass()) try {
      Field f = up.getDeclaredField(e.getKey());
      if (Modifier.isStatic(f.getModifiers())) continue;
      f.setAccessible(true);
      f.set(made, make(f.getGenericType(), e.getValue()));
      break;
    } catch (NoSuchFieldException none) { /* further up */ }
    return made;
  }

  // ---- what a type says about an argument ----

  static Map<String, Object> marks(String... kinds) { Map<String, Object> t = new LinkedHashMap<>(); for (String k : kinds) t.put(k, 1); return map("t", t); }

  static Map<String, Object> shape(Type t, int d) {
    Class<?> c = raw(t);
    if (c == String.class || c == CharSequence.class || c == Character.class || c == byte[].class) return marks("string");
    if (c == char.class) return marks("string", "sure");
    if (c == boolean.class) return marks("boolean", "sure");
    if (c == Boolean.class) return marks("boolean");
    if (c.isPrimitive()) return marks("number", "sure");
    if (Number.class.isAssignableFrom(c) || TIMES.contains(c)) return marks("number");
    if (c.isEnum()) { Map<String, Object> s = marks("string"); List<Object> names = new ArrayList<>(); for (Object e : c.getEnumConstants()) names.add(((Enum<?>) e).name()); s.put("v", names); return s; }
    if (isExample(c)) return marks("string", "sure");
    if (c == Object.class) return marks("any");
    if (d > 4) return map("t", map("none", 1), "c", List.of(Arrays.asList("none", null, true)));
    if (c == Optional.class || c == CompletableFuture.class || c == CompletionStage.class || c == Future.class) { Map<String, Object> s = shape(arg(t, 0), d + 1); if (c == Optional.class) return s; obj(s.get("t")).put("sure", 1); return s; }
    if (c.isArray() || Iterable.class.isAssignableFrom(c) && !ours(c) || c == Iterator.class || c == java.util.stream.Stream.class) {
      Map<String, Object> s = marks("array");
      s.put("e", shape(c.isArray() ? t instanceof GenericArrayType ? ((GenericArrayType) t).getGenericComponentType() : c.getComponentType() : arg(t, 0), d + 1));
      return s;
    }
    if (Map.class.isAssignableFrom(c) && !ours(c)) return marks("object");
    if (isFunction(c)) { Map<String, Object> s = marks("function"); s.put("r", result(onlyMethod(c), t, d)); return s; }
    Map<String, Object> k = new LinkedHashMap<>(), s = marks("fields");
    if (c.isInterface()) {
      for (Method m : c.getMethods()) if (Modifier.isAbstract(m.getModifiers()) && !k.containsKey(m.getName())) { Map<String, Object> f = marks("function"); f.put("r", result(m, t, d)); k.put(m.getName(), f); }
      obj(s.get("t")).put("sure", 1);
    } else {
      if (!ours(c) || Modifier.isAbstract(c.getModifiers())) return marks("any");
      Constructor<?> maker = maker(c, -1);
      if (maker != null) { Type[] ts = maker.getGenericParameterTypes(); for (int i = 0; i < maker.getParameterCount(); i++) k.put(maker.getParameters()[i].getName(), shape(ts.length == maker.getParameterCount() ? ts[i] : maker.getParameterTypes()[i], d + 1)); }
      for (Class<?> up = c; up != null && up != Object.class; up = up.getSuperclass()) for (Field f : up.getDeclaredFields()) if (!Modifier.isStatic(f.getModifiers()) && !Modifier.isFinal(f.getModifiers()) && !f.isSynthetic() && !k.containsKey(f.getName())) k.put(f.getName(), shape(f.getGenericType(), d + 1));
    }
    s.put("k", k);
    return s;
  }

  static Map<String, Object> result(Method m, Type of, int d) {
    Type r = m.getGenericReturnType();
    // `Function<A, B>`: what stands for the answer's type is the type's own argument.
    if (r instanceof TypeVariable && of instanceof ParameterizedType) { TypeVariable<?>[] vs = raw(of).getTypeParameters(); for (int i = 0; i < vs.length; i++) if (vs[i].getName().equals(((TypeVariable<?>) r).getName())) r = arg(of, i); }
    return r == void.class ? new LinkedHashMap<>() : shape(r, d + 1);
  }

  // ---- one call ----

  interface Run { Object go() throws Throwable; }

  // What a call leaves for later on a thread it does not wait for is part of what it does. It gets this long; then it is
  // said to go on. (A virtual thread is not seen here.)
  static final long LATER = 250;
  static final ThreadGroup threads = Thread.currentThread().getThreadGroup();
  static final Thread self = Thread.currentThread();
  static final Set<Thread> left = Collections.newSetFromMap(new WeakHashMap<>());   // those that were waited for long enough
  static final List<Object> fails = Collections.synchronizedList(new ArrayList<>());   // what ended a thread, with nobody to catch it
  static Object answer;

  /** A thread of a pool or a timer that has nothing to do: it waits there for as long as the program runs. */
  static boolean rests(Thread t) {
    if (t instanceof ForkJoinWorkerThread) return ((ForkJoinWorkerThread) t).getPool().isQuiescent();
    boolean ready = false, timed = false;
    for (StackTraceElement e : t.getStackTrace()) {
      // (The thread of an HTTP client watches its connections, also when no request is on its way.)
      if (e.getClassName().equals("jdk.internal.net.http.HttpClientImpl$SelectorManager")) return Held.sent.get() == 0;
      ready |= e.getClassName().equals("java.util.concurrent.ThreadPoolExecutor") && e.getMethodName().equals("getTask") || e.getClassName().equals("java.util.TimerThread") && e.getMethodName().equals("mainLoop");
      timed |= e.getClassName().endsWith("DelayedWorkQueue") || e.getClassName().equals("java.util.TimerThread");
    }
    return ready && (t.getState() == Thread.State.WAITING || !timed && t.getState() == Thread.State.TIMED_WAITING);
  }

  static List<Thread> busy() {
    Thread[] all = new Thread[threads.activeCount() + 16];
    List<Thread> l = new ArrayList<>();
    for (int i = threads.enumerate(all) - 1; i >= 0; i--) if (all[i] != self && !left.contains(all[i]) && !rests(all[i])) l.add(all[i]);
    return l;
  }

  /** All that a call left is done; false when something still goes on. */
  static boolean afterwards() {
    long end = System.nanoTime() + LATER * 1_000_000;
    boolean done = ForkJoinPool.commonPool().awaitQuiescence(LATER, TimeUnit.MILLISECONDS);
    List<Thread> l = busy();
    for (; !l.isEmpty() && System.nanoTime() < end; l = busy()) try { l.get(0).join(1); } catch (InterruptedException e) { break; }
    left.addAll(l);
    return done && l.isEmpty();
  }

  static Map<String, Object> guard(Run run, long ms) {
    fails.clear();
    left.addAll(busy());
    answer = null;
    Map<String, Object> row = new ConcurrentHashMap<>();
    Object[] got = new Object[1];
    Thread t = new Thread(null, () -> {
      try {
        Object v = run.go();
        if (v instanceof CompletionStage) v = ((CompletionStage<?>) v).toCompletableFuture().get(ms, TimeUnit.MILLISECONDS);
        got[0] = gone(v);
        answer = got[0];
        row.put("ok", true);
      } catch (Throwable e) {
        while ((e instanceof InvocationTargetException || e instanceof UndeclaredThrowableException || e instanceof ExecutionException) && e.getCause() != null) e = e.getCause();
        row.put("error", fault(e));
        row.put("ok", false);
      }
    }, "main", 16 << 20);
    t.setDaemon(true);
    t.setContextClassLoader(loader);
    t.start();
    try { t.join(ms); } catch (InterruptedException e) { /* as if it were over */ }
    if (!row.containsKey("ok")) return map("timeout", true);
    Map<String, Object> out = map("ok", row.get("ok"));
    if (row.containsKey("error")) out.put("error", row.get("error")); else out.put("value", ser(got[0]));
    return out;
  }

  static List<Object> sers(Object[] args) { List<Object> l = new ArrayList<>(); for (Object a : args) l.add(ser(a)); return l; }

  static int quiet; // how many calls gave nothing back and did nothing that is seen

  /** `none`: a method that gives nothing back. Its object (`self`) is where it shows what it did. */
  static Map<String, Object> once(Run run, Object[] args, long ms, boolean none, Object self) throws IOException {
    again();
    noting = watches;
    Map<String, Object> row = guard(run, ms);
    if (!row.containsKey("timeout")) {
      boolean done = afterwards();
      Map<String, Object> effects = map("args", sers(args)), files = new TreeMap<>();
      long size = 0;
      if (!done) effects.put("goesOn", "time");
      if (!fails.isEmpty()) effects.put("fails", new ArrayList<>(fails));
      if (row.containsKey("value")) { Object now = ser(answer); if (!Objects.equals(now, row.get("value"))) effects.put("after", now); }
      if (!asked.isEmpty()) effects.put("calls", new ArrayList<>(asked));
      try (java.util.stream.Stream<Path> all = Files.walk(work)) {
        for (Path p : (Iterable<Path>) all.sorted()::iterator) if (!p.equals(work)) {
          String name = work.relativize(p).toString().replace('\\', '/');
          if (Files.isDirectory(p)) { files.put(name + "/", "folder"); continue; }
          if ((size += Files.size(p)) > mostLetters) { files.put(name, cut("files too large to be compared")); continue; }
          files.put(name, asText(Files.readAllBytes(p)));
        }
      }
      if (!files.isEmpty()) effects.put("files", files);
      boolean nothing = none && row.containsKey("value") && effects.size() == 1 && said.size() == 0;
      if (none && self != null) effects.put("self", ser(self));
      changedWorld(effects);
      if (nothing && obj(effects.get("world")).isEmpty() && obj(obj(effects.get("beside")).get("aside")).isEmpty()) quiet++;
      row.put("effects", effects);
    }
    String s = said.toString(StandardCharsets.UTF_8);
    if (said.full) row.put("rest", cut("what it printed is too long to be compared"));
    said.reset();
    if (!s.isEmpty()) row.put("printed", s);
    noting = false;
    if (watches) synchronized (outward) { row.put("outward", new ArrayList<>(outward)); outward.clear(); }
    return row;
  }

  // ---- what the project's code hands to code that is not the project's ----
  //
  // A setting of a library, a line for its log: what comes of that nobody here can see, and the answer may be the same all the same. So
  // where a guest is asked for it (`watches`) each call of such code is noted, by its name and with what it was given, and each value that
  // is set on a field of somebody else (Turned). What Java itself does with values that are read whole anyway is left out.

  static final int MOST_NOTED = 5000;
  static boolean watches;
  static volatile boolean noting;
  static final List<Object> outward = new ArrayList<>();

  /** Is an object of this class of Java's own told whole by Parts, or a way through such ones? */
  static boolean isRead(Class<?> c) {
    for (Class<?> k : new Class<?>[] {CharSequence.class, Class.class, Enum.class, Optional.class, Collection.class, Map.class, Throwable.class, BaseStream.class, Iterator.class}) if (k.isAssignableFrom(c)) return true;
    return c.isArray() || says(c);
  }

  /** Is what runs there the project's own? (A class of it may have the method from one above.) */
  static boolean isOwn(Class<?> c, String name, int given) {
    for (Class<?> k = c; k != null; k = k.getSuperclass()) for (Method m : k.getDeclaredMethods()) if (m.getName().equals(name) && m.getParameterCount() == given && !Modifier.isAbstract(m.getModifiers())) return ours(k);
    return ours(c);
  }

  /** Called before the call itself: `with` begins with the object that is asked, unless the method is `still`; `java`: it is one of Java's own. */
  static void out(Object[] with, String owner, String name, boolean still, boolean java, boolean free) {
    if (!noting || reading) return;
    try {
      Object on = still ? null : with[0];
      if (!still && (on == null || on == System.out || on == System.err || on instanceof Given)) return;
      if (!still && !name.startsWith(".") && (on.getClass().isSynthetic() || Proxy.isProxyClass(on.getClass()) || isOwn(on.getClass(), name, with.length - 1) || java && isRead(on.getClass()))) return;
      List<Object> l = new ArrayList<>();
      for (int i = still ? 0 : 1; i < with.length; i++) l.add(ser(with[i]));
      Map<String, Object> note = map("what", (still ? owner : on.getClass().getSimpleName()) + (name.startsWith(".") ? name : "." + name), "with", l);
      if (free) note.put("free", true);
      synchronized (outward) { if (outward.size() < MOST_NOTED) outward.add(note); else if (outward.size() == MOST_NOTED) outward.add(map("what", "", "with", List.of(), "cut", true)); }
    } catch (RuntimeException | LinkageError e) { synchronized (outward) { outward.add(map("what", owner + "." + name, "with", List.of(), "cut", true)); } }
  }

  /** Bytes as the text they are; else as a mark that says so. */
  static Object asText(byte[] b) {
    String text = new String(b, StandardCharsets.UTF_8);
    return text.indexOf(0) < 0 && Arrays.equals(b, text.getBytes(StandardCharsets.UTF_8)) ? text : map("$", "bytes", "size", b.length, "v", Base64.getEncoder().encodeToString(b));
  }

  // ---- what a call leaves in the world: the static fields of the project's classes, and what the whole program shares ----

  static final double MANY_PARTS = 50_000, MANY_LETTERS = 1_000_000; // as much of one thing as is looked at after each call
  static Loader alone; // where a class is loaded by itself: what it holds then is no doing of the one that used it
  static final Set<Class<?>> known = new HashSet<>();
  static Map<String, Object[]> world = new HashMap<>(); // name -> { as others see it written, the thing itself where that says little, what it keeps to itself }
  static final Properties properties = (Properties) System.getProperties().clone();

  /** Of what cannot be read, whether it is still the same one. */
  static Object[] asHeld(String name, Object v) {
    double parts = mostParts, letters = mostLetters;
    mostParts = MANY_PARTS;
    mostLetters = MANY_LETTERS;
    try {
      Object told = ser(v);
      StringBuilder seen = new StringBuilder(), aside = new StringBuilder();
      Json.write(seen, obj(told) == null ? told : obj(told).get("$all"));
      Json.write(aside, obj(told) == null ? null : obj(told).get("aside"));
      Map<String, Object> first = obj(told) == null ? null : obj(list(obj(told).get("$all")).get(0));
      if (first != null && first.containsKey("why")) lacking.add("what " + name + " holds, which is too much to be looked at after each call");
      return new Object[] {seen.toString(), first != null && (first.containsKey("unread") || "function".equals(first.get("$"))) ? v : null, aside.toString()};
    } finally { mostParts = parts; mostLetters = letters; }
  }

  /** name -> { what a static field of the class holds, is it the class's own affair? } */
  static Map<String, Object[]> heldBy(Class<?> c) throws ReflectiveOperationException {
    Map<String, Object[]> all = new LinkedHashMap<>();
    for (Field f : c.getDeclaredFields()) if (Modifier.isStatic(f.getModifiers()) && !f.isSynthetic() && !f.isEnumConstant()) {
      f.setAccessible(true);
      all.put(c.getName().replace('$', '.') + "." + f.getName(), new Object[] {f.get(null), Modifier.isPrivate(f.getModifiers()) && !shown(c, f)});
    }
    return all;
  }

  /** What is not as it was when this was last asked: `world`, by name, and marks of what is not for others to see. */
  static void changedWorld(Map<String, Object> effects) {
    Map<String, Object[]> now = new TreeMap<>();
    Map<String, Object> open = new TreeMap<>(), kept = new TreeMap<>(), aside = new TreeMap<>();
    Set<Integer> ran = new HashSet<>(wrkr.Ran.passed);
    Properties shared = (Properties) System.getProperties().clone();
    long waited = Held.waited.get();
    reading = true;
    try {
      for (Class<?> c : new ArrayList<>(loader.made)) try {
        if (known.add(c)) for (Map.Entry<String, Object[]> e : heldBy(Class.forName(c.getName(), true, alone)).entrySet()) { Object[] is = asHeld(e.getKey(), e.getValue()[0]); is[1] = null; world.put(e.getKey(), is); }
        for (Map.Entry<String, Object[]> e : heldBy(c).entrySet()) {
          Object v = e.getValue()[0];
          Object[] is = asHeld(e.getKey(), v), was = world.get(e.getKey());
          now.put(e.getKey(), is);
          boolean seen = was == null || !is[0].equals(was[0]) || was[1] != null && was[1] != is[1];
          // (The same function, that holds something else now.)
          if (!seen && is[1] != null && !is[2].equals(was[2])) { Map<String, Object> in = new LinkedHashMap<>(); for (Object[] x : fieldsOf(v, Object.class)) in.put((String) x[0], x[1]); v = in; }
          if (seen || !is[2].equals(was[2])) (!seen || (Boolean) e.getValue()[1] ? kept : open).put(e.getKey(), v);
        }
      } catch (ReflectiveOperationException | LinkageError | RuntimeException e) { lacking.add("what " + c.getSimpleName() + " holds"); }
      Set<Object> names = new HashSet<>(shared.keySet());
      names.addAll(properties.keySet());
      for (Object n : names) if (!Objects.equals(shared.get(n), properties.get(n))) {
        String name = "the system property " + n;
        now.put(name, asHeld(name, shared.get(n)));
        if (world.get(name) == null || !world.get(name)[0].equals(now.get(name)[0])) open.put(name, shared.get(n));
      }
      for (String name : world.keySet()) if (name.startsWith("the system property ") && !now.containsKey(name)) open.put(name, null);
      for (Map.Entry<String, Object> e : open.entrySet()) e.setValue(ser(e.getValue()));
      if (!kept.isEmpty()) aside.put("kept", ser(kept, true));
    } finally { reading = false; }
    if (waited > 0) aside.put("waited", String.valueOf(waited));
    // (What the classes did when they were loaded once more is none of the call's.)
    System.setProperties(shared);
    wrkr.Ran.passed.retainAll(ran);
    world = now;
    effects.put("world", open);
    effects.put("beside", map("$all", List.of(""), "aside", aside));
  }

  static void again() { Guard.told.clear(); Held.waited.set(0); asked.clear(); Held.dice = new Random(seed); Held.ids = 0; Held.passed.set(0); }

  static long seed;

  static void clear() throws IOException {
    try (java.util.stream.Stream<Path> all = Files.walk(work)) { for (Path p : (Iterable<Path>) all.sorted(Comparator.reverseOrder())::iterator) if (!p.equals(work)) { p.toFile().setWritable(true); Files.deleteIfExists(p); } }   // (what nobody may write to stays, on Windows)
  }

  static Object[] make(Type[] ts, List<Object> given) throws Exception {
    Object[] out = new Object[ts.length];
    for (int i = 0; i < ts.length; i++) out[i] = make(ts[i], i < given.size() ? given.get(i) : null);
    return out;
  }

  static Object instance(Class<?> c, List<Object> ctor) throws Exception {
    Constructor<?> k = maker(c, ctor.size());
    if (k == null) throw new InstantiationException(c.getName());
    k.setAccessible(true);
    return k.newInstance(make(k.getGenericParameterTypes(), ctor));
  }

  /** A method by its name, with the types of its parameters where there are several: `add(String,int)`. */
  static Method method(Class<?> c, String name, boolean isStatic) {
    int open = name.indexOf('(');
    String plain = open < 0 ? name : name.substring(0, open);
    Method found = null;
    for (Class<?> up = c; up != null; up = up.getSuperclass()) for (Method m : up.getDeclaredMethods()) {
      if (!m.getName().equals(plain) || m.isSynthetic() || Modifier.isStatic(m.getModifiers()) != isStatic) continue;
      StringJoiner types = new StringJoiner(",", "(", ")");
      for (Class<?> p : m.getParameterTypes()) types.add(p.getSimpleName());
      if (open < 0 ? found == null || m.toGenericString().compareTo(found.toGenericString()) < 0 && found.getDeclaringClass() == up : types.toString().equals(name.substring(open))) { found = m; if (open >= 0) break; }
    }
    if (found != null) found.setAccessible(true);
    return found;
  }

  // ---- what is asked of it ----

  static Loader loader;
  static String pkg = "";
  static java.util.function.Function<String, Object[]> uses;
  static Supplier<Object> state;

  static Class<?> type(List<Object> path, int upTo) throws ClassNotFoundException {
    StringBuilder b = new StringBuilder(pkg);
    for (int i = 0; i < upTo; i++) b.append(i > 0 ? "$" : "").append(path.get(i));
    return Class.forName(b.toString(), true, loader);
  }

  static Object parsed(Object x) { return x instanceof String ? Json.read((String) x) : x; }

  /** What gives functions out: a static method called with `make`. { name: { function, its interface } } */
  static Object[] handout(List<Object> path, List<Object> given) throws Exception {
    handed.clear();
    Method f = method(type(path, path.size() - 1), String.valueOf(path.get(path.size() - 1)), true);
    Object[] args = make(f.getGenericParameterTypes(), given);
    Object answer = f.invoke(null, args);
    if (answer != null && isFunction(f.getReturnType())) handed.put("()", new Object[] {answer, f.getReturnType()});
    return new Object[] {answer, args};
  }

  static void reply(int n, Map<String, Object> op, long ms) throws Exception {
    List<Object> path = list(op.get("path"));
    if (op.containsKey("fresh")) {
      again();
      try {
        List<Object> given = list(parsed(op.get("make")));
        if (op.get("fresh").equals("instance")) {
          Object made = instance(type(path, path.size()), given);
          uses = name -> new Object[] {made, method(made.getClass(), name, false)};
          state = () -> ser(made);
        } else if (op.get("fresh").equals("answer")) {
          Object[] got = handout(path, given);
          Map<String, Object> all = new HashMap<>(handed);
          uses = name -> { Object[] f = (Object[]) all.get(name); return new Object[] {f[0], onlyMethod((Class<?>) f[1])}; };
          Object[] args = (Object[]) got[1];
          state = () -> Arrays.asList(ser(got[0]), sers(args));
        } else throw new IllegalArgumentException("a class cannot be loaded anew");
        write(map("call", n, "input", 0, "state", state.get()));
      } catch (Exception | LinkageError e) { write(map("call", n, "input", 0, "error", fault(e))); }
      return;
    }
    if (op.containsKey("step")) {
      again();
      String name = String.valueOf(op.get("step"));
      Map<String, Object> step = map("call", name);
      try {
        Object[] f = uses.apply(name);
        Method m = (Method) f[1];
        m.setAccessible(true);
        Object[] args = make(m.getGenericParameterTypes(), list(parsed(op.get("args"))));
        step.put("given", sers(args));
        step.putAll(guard(() -> m.invoke(f[0], args), 1000));
        if (!step.containsKey("timeout") && !afterwards()) step.put("goesOn", "time");
        if (!fails.isEmpty()) step.put("fails", new ArrayList<>(fails));
      } catch (Exception e) { step.putIfAbsent("given", new ArrayList<>()); step.put("error", fault(e)); }
      step.put("asked", new ArrayList<>(asked));
      step.put("state", state.get());
      write(map("call", n, "input", 0, "step", step));
      return;
    }
    String name = (String) op.get("method");
    Class<?> c;
    Method m = null;
    Constructor<?> k = null;
    try {
      if (name != null) { c = type(path, path.size()); m = method(c, name, false); }
      else {
        // The last name is a static method, or a class to make an object of.
        c = path.size() > 1 ? type(path, path.size() - 1) : null;
        m = c == null ? null : method(c, String.valueOf(path.get(path.size() - 1)), true);
        if (m == null) { c = type(path, path.size()); k = maker(c, -1); }
      }
    } catch (ClassNotFoundException e) { c = null; }
    if (m == null && k == null) { write(map("call", n, "missing", true)); return; }
    Executable target = m != null ? m : k;
    target.setAccessible(true);
    if (op.containsKey("shape")) {
      Map<String, Object> shapes = new LinkedHashMap<>();
      Type[] ts = target.getGenericParameterTypes();
      if (op.containsKey("inner")) {
        ts = new Type[0];
        try { handout(path, list(parsed(op.get("make")))); ts = onlyMethod((Class<?>) ((Object[]) handed.get(op.get("inner")))[1]).getGenericParameterTypes(); } catch (Exception e) { /* it gives nothing out */ }
      }
      for (int i = 0; i < ts.length; i++) shapes.put(String.valueOf(i), shape(ts[i], 0));
      if (name != null) { Constructor<?> maker = maker(c, -1); if (maker != null) { Type[] cs = maker.getGenericParameterTypes(); for (int i = 0; i < cs.length; i++) shapes.put("c" + i, shape(cs[i], 0)); } }
      write(map("call", n, "input", 0, "shape", map("k", shapes), "typed", true, "arity", ts.length));
      return;
    }
    List<Object> inputs = list(op.get("inputs"));
    for (int i = 0; i < inputs.size(); i++) {
      clear();
      Map<String, Object> row;
      try {
        Object given = parsed(inputs.get(i));
        List<Object> l = list(name != null ? obj(given).get("args") : given);
        Class<?> of = c;
        Method f = m;
        Executable to = k != null ? maker(c, l.size()) : target;
        Callable<Object[][]> make = () -> {
          Object[] self = new Object[1], args = make(to.getGenericParameterTypes(), l);
          if (name == null) return new Object[][] {self, args};
          again();
          Object ctor = obj(given).get("ctor");
          Throwable[] why = new Throwable[1];
          guard(() -> { try { self[0] = instance(of, list(ctor)); } catch (Throwable e) { why[0] = e; } return null; }, ms);
          if (self[0] == null) throw why[0] instanceof Exception ? (Exception) why[0] : new InstantiationException(String.valueOf(why[0]));
          return new Object[][] {self, args};
        };
        Object[][] made = make.call();
        Object[] self = made[0], args = made[1];
        boolean none = f != null && f.getReturnType() == void.class;
        quiet = 0;
        if (k != null) to.setAccessible(true);
        Run run = f != null ? () -> f.invoke(self[0], args) : () -> ((Constructor<?>) to).newInstance(args);
        row = once(run, args, ms, none, self[0]);
        // The same call on the same objects once more: what the first one left in them shows only now.
        if (!row.containsKey("timeout")) row.put("again", once(run, args, ms, none, self[0]));
        if (quiet == 2) {
          Object[][] fresh = make.call();
          Map<String, Object> left = obj(obj(row.get("again")).get("effects"));
          if (left.get("args").equals(sers(fresh[1])) && (self[0] == null || left.get("self").equals(ser(fresh[0][0])))) row.put("still", true);
          changedWorld(map());
        }
      } catch (InvocationTargetException e) { row = map("ok", false, "error", fault(e.getCause())); } catch (Exception | LinkageError e) { row = map("ok", false, "error", fault(e)); }
      row.put("call", n);
      row.put("input", i);
      write(row);
    }
  }

  /** What the project says itself comes before what a library of it says under the same name: which is meant, only its build knows. */
  static List<Object> twice(String[] places) throws IOException {
    List<Object> twice = new ArrayList<>();
    Path own = Paths.get(places[0]);
    for (int i = 1; i < places.length; i++) try (java.util.zip.ZipFile jar = new java.util.zip.ZipFile(places[i]); java.util.stream.Stream<Path> all = Files.walk(own)) {
      for (Path p : (Iterable<Path>) all.sorted()::iterator) {
        String name = own.relativize(p).toString().replace(File.separatorChar, '/');
        if (name.endsWith(".class") && jar.getEntry(name) != null) twice.add(name.substring(0, name.length() - 6).replace('/', '.') + " stands in the project and in its library " + Paths.get(places[i]).getFileName() + ", and the one of the project was used");
      }
    } catch (java.util.zip.ZipException e) { /* a library that cannot be read has nothing for the project either */ }
    return twice;
  }

  @SuppressWarnings("removal")
  public static void main(String[] argv) throws Exception {
    // (Asked for nothing: does this Java take one that it asks?)
    if (argv.length == 0) { System.setSecurityManager(new Guard()); Guard.over = true; System.exit(0); }
    BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    System.setIn(new ByteArrayInputStream(new byte[0]));
    Map<String, Object> job = obj(Json.read(in.readLine()));
    key = String.valueOf(job.remove("key"));
    seed = ((Number) job.get("seed")).longValue();
    Held.start = Instant.ofEpochMilli(((Number) obj(job.get("clock")).get("at")).longValue());
    Held.step = ((Number) obj(job.get("clock")).get("step")).longValue() * 1000;
    // (Which number an object gets for its place in memory goes on from the last one: others in each try.)
    for (long n = (seed & 0xffff) + 1; n > 0; n--) System.identityHashCode(new Object());
    mostParts = ((Number) obj(job.get("most")).get("parts")).doubleValue();
    mostLetters = ((Number) obj(job.get("most")).get("letters")).doubleValue();
    root = Paths.get(String.valueOf(job.get("root"))).toRealPath();
    work = Paths.get(String.valueOf(job.get("work"))).toRealPath();
    temp = work.getParent();
    PrintStream kept = new PrintStream(said, true, "UTF-8");
    System.setOut(kept);
    System.setErr(kept);
    Thread.setDefaultUncaughtExceptionHandler((t, e) -> fails.add(fault(e)));
    TimeZone.setDefault(TimeZone.getTimeZone("UTC"));
    Locale.setDefault(Locale.ROOT);
    // argv: where the project's classes are, then every library.
    URL[] places = new URL[argv.length];
    for (int i = 0; i < argv.length; i++) places[i] = Paths.get(argv[i]).toUri().toURL();
    watches = Boolean.TRUE.equals(job.get("watches"));
    loader = new Loader(places, Paths.get(argv[0]));
    alone = new Loader(places, Paths.get(argv[0]));
    java.util.regex.Matcher p = java.util.regex.Pattern.compile("(?m)^\\s*package\\s+([\\w.]+)\\s*;").matcher(new String(Files.readAllBytes(root.resolve(String.valueOf(job.get("file")))), StandardCharsets.UTF_8));
    pkg = p.find() ? p.group(1) + "." : "";
    List<Object> twice = twice(argv);
    System.setSecurityManager(new Guard());
    write(watches ? map("loaded", true, "notes", twice, "outward", List.of()) : map("loaded", true, "notes", twice));
    long ms = job.get("timeoutMs") instanceof Double ? ((Double) job.get("timeoutMs")).longValue() : 3000;
    int n = 0;
    for (String line = in.readLine(); line != null; line = in.readLine(), n++) {
      try { reply(n, obj(Json.read(line)), ms); } catch (Exception | LinkageError e) { write(map("call", n, "input", 0, "ok", false, "error", fault(e))); }
      write(map("done", n));
    }
    Guard.over = true;
    Runtime.getRuntime().halt(0);
  }

  // ---- what the code may not do, and what stands still ----

  /** Loads the project and its libraries, each class with its calls of the outside pointed at Held. */
  static final class Loader extends URLClassLoader {
    final Path classes;
    final List<Class<?>> made = Collections.synchronizedList(new ArrayList<>()); // the project's own, in the order they came

    Loader(URL[] places, Path classes) { super(places, Guest.class.getClassLoader()); this.classes = classes; }

    boolean own(String name) { return Files.exists(classes.resolve(name.replace('.', '/') + ".class")); }

    @Override
    protected Class<?> findClass(String name) throws ClassNotFoundException {
      try (InputStream s = getResourceAsStream(name.replace('.', '/') + ".class")) {
        if (s == null) throw new ClassNotFoundException(name);
        byte[] b = s.readAllBytes();
        try { b = new Turned(b, watches && own(name) ? this : null).bytes(); } catch (RuntimeException e) { /* a class file this does not know: as it is */ }
        String in = name.contains(".") ? name.substring(0, name.lastIndexOf('.')) : "";
        if (getDefinedPackage(in) == null) try { definePackage(in, null, null, null, null, null, null, null); } catch (IllegalArgumentException e) { /* there by now */ }
        Class<?> c = defineClass(name, b, 0, b.length);
        if (own(name)) made.add(c);
        return c;
      } catch (IOException e) { throw new ClassNotFoundException(name, e); }
    }
  }

  /**
   * A class file with some of its calls turned to static methods of Held (the object they are called on becomes the first
   * argument), and some of its `new` to classes of Held. Constants are added at the end, no instruction changes length.
   */
  static final class Turned {
    static final Map<String, String[]> CALLS = new HashMap<>(); // owner.name+descriptor -> { name in Held, descriptor }
    static final Map<String, String> MADE = Map.of("java/util/Random", "Guest$Held$Dice", "java/util/Date", "Guest$Held$Today", "java/net/ServerSocket", "Guest$Held$Listens", "java/net/DatagramSocket", "Guest$Held$Packets");

    static {
      Map<Class<?>, String> own = Map.of(int.class, "I", long.class, "J", boolean.class, "Z", void.class, "V", double.class, "D", byte.class, "B", char.class, "C", float.class, "F", short.class, "S");
      java.util.function.Function<Class<?>, String> d = c -> own.containsKey(c) ? own.get(c) : c.isArray() ? c.getName().replace('.', '/') : "L" + c.getName().replace('.', '/') + ";";
      for (Method m : Held.class.getDeclaredMethods()) {
        Held.For at = m.getAnnotation(Held.For.class);
        if (at == null) continue;
        StringBuilder all = new StringBuilder("("), rest = new StringBuilder("(");
        for (int i = 0; i < m.getParameterCount(); i++) { String t = d.apply(m.getParameterTypes()[i]); all.append(t); if (i > 0 || !at.on()) rest.append(t); }
        String r = ")" + d.apply(m.getReturnType());
        CALLS.put(at.value().getName().replace('.', '/') + "." + (at.name().isEmpty() ? m.getName() : at.name()) + rest + r, new String[] {m.getName(), all + r});
      }
    }

    final byte[] b;
    final int[] offsets;
    final ByteArrayOutputStream more = new ByteArrayOutputStream();
    final Map<Integer, Integer> turned = new HashMap<>();
    int constants;
    final int end;
    final Loader watching; // of the project's code, where it is watched for what it hands to others
    final ByteArrayOutputStream ways = new ByteArrayOutputStream(); // the methods that are added for that
    int added;

    Turned(byte[] b, Loader watching) {
      this.b = b;
      this.watching = watching;
      constants = u2(8);
      offsets = new int[constants];
      int at = 10;
      for (int i = 1; i < offsets.length; i++) {
        offsets[i] = at;
        int tag = b[at] & 255;
        at += tag == 1 ? 3 + u2(at + 1) : tag == 5 || tag == 6 ? 9 : tag == 15 ? 4 : tag == 7 || tag == 8 || tag == 16 || tag == 19 || tag == 20 ? 3 : 5;
        if (tag == 5 || tag == 6) i++;
      }
      end = at;
    }

    int u2(int at) { return (b[at] & 255) << 8 | b[at + 1] & 255; }

    int u4(int at) { return u2(at) << 16 | u2(at + 2); }

    void put(int at, int v) { b[at] = (byte) (v >> 8); b[at + 1] = (byte) v; }

    String text(int i) { try { return new DataInputStream(new ByteArrayInputStream(b, offsets[i] + 1, b.length)).readUTF(); } catch (IOException e) { throw new IllegalStateException(e); } }

    String name(int i) { return text(u2(offsets[i] + 1)); }

    int add(int tag, Object... parts) {
      try {
        DataOutputStream o = new DataOutputStream(more);
        o.writeByte(tag);
        for (Object p : parts) if (p instanceof String) o.writeUTF((String) p); else o.writeShort((Integer) p);
      } catch (IOException e) { throw new IllegalStateException(e); }
      return constants++;
    }

    int method(String owner, String name, String descriptor) { return add(10, add(7, add(1, owner)), add(12, add(1, name), add(1, descriptor))); }

    /** What Held has in place of a method, also when it is asked of a class of Java's own that has it from one above. */
    static String[] held(String owner, String method) {
      String[] to = CALLS.get(owner + method);
      if (to != null || CALLS.keySet().stream().noneMatch(k -> k.endsWith(method))) return to;
      try { for (Class<?> c = Class.forName(owner.replace('/', '.'), false, ClassLoader.getPlatformClassLoader()).getSuperclass(); c != null && to == null; c = c.getSuperclass()) to = CALLS.get(c.getName().replace('.', '/') + method); } catch (ClassNotFoundException | LinkageError e) { /* the project's own */ }
      return to;
    }

    /** The constant to use in place of the method `i`, or 0. */
    int call(int i) {
      return turned.computeIfAbsent(i, k -> {
        int at = offsets[i], nt = offsets[u2(at + 3)];
        String[] to = held(name(u2(at + 1)), "." + text(u2(nt + 1)) + text(u2(nt + 3)));
        return to == null ? 0 : method("Guest$Held", to[0], to[1]);
      });
    }

    byte[] bytes() {
      int at = end + 4, up = u2(at), methods = 0;
      String above = up == 0 ? "" : name(up);
      at += 4 + 2 * u2(at + 2);
      for (int kind = 0; kind < 2; kind++) {
        int members = u2(at);
        methods = at;
        at += 2;
        for (int m = 0; m < members; m++) {
          int attributes = u2(at + 6);
          at += 8;
          for (int a = 0; a < attributes; a++) { if (kind == 1 && text(u2(at)).equals("Code")) code(at + 14, u4(at + 10), above); at += 6 + u4(at + 2); }
        }
      }
      if (constants == offsets.length) return b;
      put(8, constants);
      put(methods, u2(methods) + added);
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      out.write(b, 0, end);
      out.writeBytes(more.toByteArray());
      out.write(b, end, at - end);
      out.writeBytes(ways.toByteArray());
      out.write(b, at, b.length - at);
      return out.toByteArray();
    }

    /**
     * A static method of this class that notes what it is given (Guest.out) and then does what the instruction `op` with the constant `i` does:
     * its constant, or 0 where that is no affair of others. (With the class itself around it, it may do whatever that may.)
     */
    int way(int op, int i, boolean free) {
      boolean face = (u2(end) & 0x200) != 0, field = op == 179 || op == 181, still = op == 179 || op == 184;
      String owner = name(u2(offsets[i] + 1));
      if (watching == null || owner.startsWith("[") || owner.equals("wrkr/Ran") || face && u2(6) < 52) return 0;
      boolean own = watching.own(owner);
      if (own && (field || still)) return 0;
      Class<?> jdk = null;
      if (!own) try { jdk = Class.forName(owner.replace('/', '.'), false, ClassLoader.getPlatformClassLoader()); } catch (ClassNotFoundException | LinkageError e) { /* one of a library */ }
      if (jdk != null && (still || Modifier.isFinal(jdk.getModifiers()) && isRead(jdk))) return 0;
      boolean ofJava = jdk != null;
      return turned.computeIfAbsent((free ? 2 : 1) << 28 | op << 16 | i, k -> {
        int nt = offsets[u2(offsets[i] + 3)];
        String name = text(u2(nt + 1)), descriptor = text(u2(nt + 3)), given = field ? descriptor : descriptor.substring(1, descriptor.indexOf(')')), back = field ? "V" : descriptor.substring(descriptor.indexOf(')') + 1);
        List<String> all = new ArrayList<>();
        if (!still) all.add("L" + owner + ";");
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("\\[*(?:L[^;]+;|[A-Z])").matcher(given);
        while (m.find()) all.add(m.group());
        ByteArrayOutputStream code = new ByteArrayOutputStream(), loads = new ByteArrayOutputStream();
        code.writeBytes(new byte[] {17, (byte) (all.size() >> 8), (byte) all.size(), (byte) 189});
        two(code, add(7, add(1, "java/lang/Object")));
        int place = 0;
        for (int n = 0; n < all.size(); n++) {
          String t = all.get(n);
          int load = "I".equals(t) || "Z".equals(t) || "B".equals(t) || "C".equals(t) || "S".equals(t) ? 21 : "J".equals(t) ? 22 : "F".equals(t) ? 23 : "D".equals(t) ? 24 : 25;
          code.writeBytes(new byte[] {89, 17, (byte) (n >> 8), (byte) n, (byte) load, (byte) place});
          loads.writeBytes(new byte[] {(byte) load, (byte) place});
          String box = Map.of("I", "Integer", "Z", "Boolean", "B", "Byte", "C", "Character", "S", "Short", "J", "Long", "F", "Float", "D", "Double").get(t);
          if (box != null) { code.write(184); two(code, method("java/lang/" + box, "valueOf", "(" + t + ")Ljava/lang/" + box + ";")); }
          code.write(83);
          place += load == 22 || load == 24 ? 2 : 1;
        }
        for (String s : new String[] {owner.substring(Math.max(owner.lastIndexOf('/'), owner.lastIndexOf('$')) + 1), field ? "." + name : name}) { code.write(19); two(code, add(8, add(1, s))); }
        code.writeBytes(new byte[] {(byte) (still ? 4 : 3), (byte) (ofJava ? 4 : 3), (byte) (free ? 4 : 3), (byte) 184});
        two(code, method("Guest$Held", "out", "([Ljava/lang/Object;Ljava/lang/String;Ljava/lang/String;ZZZ)V"));
        code.writeBytes(loads.toByteArray());
        code.write(op);
        two(code, i);
        if (op == 185) code.writeBytes(new byte[] {(byte) place, 0});
        code.write("V".equals(back) ? 177 : "IZBCS".contains(back) ? 172 : "J".equals(back) ? 173 : "F".equals(back) ? 174 : "D".equals(back) ? 175 : 176);
        String its = "wrkr$" + added++, takes = "(" + String.join("", all) + ")" + back;
        two(ways, face ? 0x1009 : 0x100a); two(ways, add(1, its)); two(ways, add(1, takes)); two(ways, 1);
        two(ways, add(1, "Code")); two(ways, 0); two(ways, 12 + code.size()); two(ways, Math.max(8, place + 2)); two(ways, place); two(ways, 0); two(ways, code.size()); ways.writeBytes(code.toByteArray()); two(ways, 0); two(ways, 0);
        return add(face ? 11 : 10, u2(end + 2), add(12, add(1, its), add(1, takes)));
      });
    }

    static void two(ByteArrayOutputStream to, int v) { to.write(v >> 8); to.write(v); }

    void code(int from, int length, String above) {
      Deque<String> made = new ArrayDeque<>();
      for (int at = from; at < from + length;) {
        int op = b[at] & 255;
        if (op == 182 || op == 184) { int to = call(u2(at + 1)); if (to != 0) { b[at] = (byte) 184; put(at + 1, to); at += 3; continue; } }
        if (op == 179 || op == 181 || op == 182 || op == 184 || op == 185) {
          int next = at + (op == 185 ? 5 : 3), way = way(op, u2(at + 1), op < 182 || (b[next] & 255) == 87 || (b[next] & 255) == 88 || text(u2(offsets[u2(offsets[u2(at + 1)] + 3)] + 3)).endsWith(")V"));
          if (way != 0) { b[at] = (byte) 184; put(at + 1, way); if (op == 185) put(at + 3, 0); at = next; continue; }
        }
        if (op == 187) { String c = name(u2(at + 1)), to = MADE.get(c); made.push(c); if (to != null) put(at + 1, turned.computeIfAbsent(-u2(at + 1), k -> add(7, add(1, to)))); }
        if (op == 183) {
          int i = u2(at + 1), nt = offsets[u2(offsets[i] + 3)];
          String c = name(u2(offsets[i] + 1));
          if (text(u2(nt + 1)).equals("<init>") && c.equals(made.peek())) {
            made.pop();
            if (MADE.containsKey(c)) put(at + 1, turned.computeIfAbsent(1 << 20 | i, k -> method(MADE.get(c), "<init>", text(u2(nt + 3)))));
          }
        }
        at += size(op, at, from);
      }
    }

    int size(int op, int at, int from) {
      if (op == 170 || op == 171) { int p = at + 1 + (3 - (at - from) % 4), n = op == 170 ? u4(p + 8) - u4(p + 4) + 1 : u4(p + 4); return p + (op == 170 ? 12 + 4 * n : 8 + 8 * n) - at; }
      if (op == 196) return (b[at + 1] & 255) == 132 ? 6 : 4;
      if (op == 16 || op == 18 || op >= 21 && op <= 25 || op >= 54 && op <= 58 || op == 169 || op == 188) return 2;
      if (op == 17 || op == 19 || op == 20 || op == 132 || op >= 153 && op <= 168 || op >= 178 && op <= 184 || op == 187 || op == 189 || op == 192 || op == 193 || op == 198 || op == 199) return 3;
      return op == 185 || op == 186 || op == 200 || op == 201 ? 5 : op == 197 ? 4 : 1;
    }
  }

  /**
   * Java asks this one before it writes, deletes, connects, starts a program or loads machine code, whichever way the code took
   * to it and whoever wrote that code. Of the other things it asks for, those are let through that are known to change nothing
   * outside of the program. (Java 24 and later ask nobody: there no code is called, see `held` in guest-java.js.)
   */
  @SuppressWarnings("removal")
  static final class Guard extends SecurityManager {
    static final Set<String> HARMLESS = Set.of("PropertyPermission", "ReflectPermission", "SecurityPermission", "NetPermission", "URLPermission", "SerializablePermission", "LoggingPermission", "SQLPermission", "AuthPermission", "PrivateCredentialPermission", "SSLPermission", "MBeanServerPermission", "MBeanTrustPermission");
    static final Set<String> OWN = Set.of("getClassLoader", "modifyThread", "modifyThreadGroup", "loggerFinder", "accessDeclaredMembers", "createClassLoader", "setContextClassLoader", "getContextClassLoader", "enableContextClassLoaderOverride", "liveStackFrames", "getStackWalkerWithClassReference", "accessSystemModules", "inetAddressResolverProvider", "setFactory", "shutdownHooks", "setIO", "getFileSystemAttributes", "getFileStoreAttributes", "getenv.*", "getStackTrace", "defineClass", "accessUserInformation", "lookupUserInformation", "accessUserDefinedAttributes", "reflectionFactoryAccess", "getProtectionDomain", "readFileDescriptor", "writeFileDescriptor", "localeServiceProvider", "setDefaultUncaughtExceptionHandler", "closeClassLoader", "asynchronousChannelProvider", "selectorProvider", "charsetProvider", "fileSystemProvider", "fileTypeDetector", "httpServerProvider", "jdk.internal.perf.Perf.getPerf");
    /** The guest itself is at its end. */
    static volatile boolean over;
    /** Ports that were sent something that is noted: of any other, what was sent nobody knows. */
    static final Set<Integer> told = ConcurrentHashMap.newKeySet();
    private static final ThreadLocal<Boolean> asking = ThreadLocal.withInitial(() -> false);

    static String to(String host) { return "what comes after a connection to " + host + ", which is refused here"; }

    /** (Java asks no server for a name here, see `hosts` in guest-java.js: it knows those of this machine, and no other.) */
    static boolean isLocal(String host) {
      if (host == null) return true;
      asking.set(true);
      try { InetAddress a = InetAddress.getByName(host); return a.isAnyLocalAddress() || Set.of("127.0.0.1", "0:0:0:0:0:0:0:1").contains(a.getHostAddress()); } catch (UnknownHostException e) { return false; } finally { asking.set(false); }
    }

    static boolean outside(String path) {
      Path at = Paths.get(path).toAbsolutePath().normalize(), up = at;
      while (up != null && !Files.exists(up)) up = up.getParent();
      try { return !(up == null ? at : up.toRealPath().resolve(up.relativize(at))).startsWith(temp); } catch (IOException e) { return true; }
    }

    private static SecurityException no(String from) { kept(from); return new SecurityException("the wrkr keeps called code from this: " + from); }

    /** The error that a disk or a network gives, which the code is written for, also where a method does not name it. */
    @SuppressWarnings("unchecked")
    private static <T extends Throwable> SecurityException as(IOException e) throws T { throw (T) e; }
    private static SecurityException refused(String from) { throw Guard.<RuntimeException>as(new IOException(no(from).getMessage())); }
    private static SecurityException far(String host, int port) { throw Guard.<RuntimeException>as(new ConnectException(no(to(named(host, port))).getMessage())); }
    static String named(String host, int port) { return port >= 0 && isLocal(host) ? host + ":" + port : host; }

    /** Does this program itself listen there? (At any other place on this computer a proxy can lead out, and a database would be given invented values.) */
    static boolean isOwn(String host, int port) {
      if (!isLocal(host)) return false;
      boolean was = asking.get();
      asking.set(true);
      try { for (Callable<Integer> its : Held.listens) try { if (its.call() == port) return true; } catch (Exception e) { /* it is closed */ } return false; } finally { asking.set(was); }
    }

    private static void change(String path) { if (outside(path)) { note("change a file", path); throw refused("what was to be written outside the temp folder"); } }

    @Override public void checkWrite(String path) { change(path); }
    @Override public void checkDelete(String path) { change(path); }
    @Override public void checkExec(String program) { note("start a program", program); throw refused("what comes after a program, which is not started here"); }
    /** On Windows Java makes a pipe, which each selector and web client has, of a socket: one end talks to the other at a place nobody can choose. */
    private boolean ownPipe() { for (Class<?> c : getClassContext()) if (c.getClassLoader() == null && c.getName().startsWith("sun.nio.ch.PipeImpl")) return true; return false; }

    @Override public void checkConnect(String host, int port) {
      if (asking.get() || ownPipe()) return;
      if (port < 0) { if (!isLocal(host)) { note("look up", host); kept(to(host)); } return; }   // (a name: it finds none)
      if (isOwn(host, port)) return;
      if (!told.contains(port)) lacking.add("what was to be sent to " + host + ":" + port);
      note("connect", host, port);
      throw far(host, port);
    }
    @Override public void checkConnect(String host, int port, Object context) { checkConnect(host, port); }
    @Override public void checkMulticast(InetAddress to) { throw far(to.getHostAddress(), -1); }
    @Override public void checkExit(int status) { if (!over) throw new IllegalStateException("exit " + status); }
    /** (Java loads its own: the one who asks is the first who is not Java's way to a library.) */
    @Override public void checkLink(String library) {
      for (Class<?> c : getClassContext()) if (c != Guard.class && c != System.class && c != Runtime.class) { if (c.getClassLoader() instanceof Loader) throw no(library + ", a library in machine code, which is not loaded here"); return; }
    }
    @Override public void checkPermission(java.security.Permission p) {
      String kind = p.getClass().getSimpleName(), name = p.getName(), does = p.getActions();
      // (An address that is a path: who listens at it makes a file, and which one it does not say.)
      if (name.equals("accessUnixDomainSocket") && ownPipe()) return;
      if (name.equals("accessUnixDomainSocket")) throw no("what comes after a connection that goes by a file");
      if (HARMLESS.contains(kind) || kind.equals("RuntimePermission") && (OWN.contains(name) || name.startsWith("getenv.")) || kind.equals("ManagementPermission") && name.equals("monitor") || kind.equals("MBeanPermission") && !does.contains("invoke") || kind.equals("FilePermission") && Set.of("read", "readlink").contains(does)) return;
      if (kind.equals("FilePermission") && does.contains("execute")) checkExec(name);
      if (kind.equals("FilePermission") || kind.equals("LinkPermission")) { note("change a file", name); throw refused("what was to be written outside the temp folder"); }
      throw no("what comes after " + name + ", which is not known to be harmless");
    }
    @Override public void checkPermission(java.security.Permission p, Object context) { checkPermission(p); }
    /** It reads what lies on this computer. (In Windows a name can also lead to another one, `\\\\name\\share`, or to another program that listens at it, `\\\\.\\pipe\\name`.) */
    @Override public void checkRead(String path) {
      if (File.separatorChar != '\\') return;
      String at = path.replace('/', '\\');
      if (at.startsWith("\\\\") && !at.matches("(?s)\\\\\\\\\\?\\\\\\w:.*") && !at.startsWith(root.toString())) { note("connect", path); throw far(path, -1); }
    }
    @Override public void checkRead(String path, Object context) { checkRead(path); }
    @Override public void checkListen(int port) { /* nobody elsewhere is asked */ }
    @Override public void checkAccept(String host, int port) { /* the same */ }
    @Override public void checkPackageAccess(String name) { /* Java's modules say that */ }
    @Override public void checkPackageDefinition(String name) { /* the same */ }
  }

  /** What the outside answers. */
  public static final class Held {
    private Held() {}

    public static void out(Object[] with, String owner, String name, boolean still, boolean java, boolean free) { Guest.out(with, owner, name, still, java, free); }

    @java.lang.annotation.Retention(java.lang.annotation.RetentionPolicy.RUNTIME)
    @interface For { Class<?> value(); String name() default ""; boolean on() default false; }

    static Random dice = new Random(seed);
    static long ids;
    /** The clock: when it began, by how much it moves on each time it is read, and how far it is (in nanoseconds). */
    static Instant start = Instant.ofEpochMilli(NOW);
    static long step;
    static final java.util.concurrent.atomic.AtomicLong passed = new java.util.concurrent.atomic.AtomicLong(), waited = new java.util.concurrent.atomic.AtomicLong();
    /** What this program itself listens with, each as the port it has. (What is made by a name in a text is not among them, and is refused.) */
    static final List<Callable<Integer>> listens = new CopyOnWriteArrayList<>();
    /** Requests that are on their way, and nobody waits for. */
    static final java.util.concurrent.atomic.AtomicInteger sent = new java.util.concurrent.atomic.AtomicInteger();

    /** (Java asks here before it opens a connection, whichever way the code took to it.) */
    static void goes(String host, int port) throws IOException {
      if (Guard.isOwn(host, port)) return;
      note("connect", host, port);
      kept(Guard.to(Guard.named(host, port)));
      throw new ConnectException("Connection refused (no network while the wrkr calls code)");
    }

    @For(System.class) public static long currentTimeMillis() { return instant().toEpochMilli(); }
    @For(System.class) public static long nanoTime() { return 1_000_000_000_000L + passed.addAndGet(step); }
    @For(Thread.class) public static void sleep(long ms) { waited.addAndGet(ms); passed.addAndGet(ms * 1_000_000); }
    @For(Math.class) public static double random() { return dice.nextDouble(); }
    @For(UUID.class) public static UUID randomUUID() { return new UUID(dice.nextLong() & ~0xf000L | 0x4000L, dice.nextLong() & ~(3L << 62) | 1L << 63); }
    static final class Moving extends Clock {
      private final ZoneId zone;
      Moving(ZoneId zone) { this.zone = zone; }
      @Override public ZoneId getZone() { return zone; }
      @Override public Clock withZone(ZoneId z) { return new Moving(z); }
      @Override public Instant instant() { return Held.instant(); }
    }
    static Clock clock() { return new Moving(ZoneOffset.UTC); }
    @For(value = Instant.class, name = "now") public static Instant instant() { return start.plusNanos(passed.addAndGet(step)); }
    @For(value = LocalDate.class, name = "now") public static LocalDate date() { return LocalDate.now(clock()); }
    @For(value = LocalTime.class, name = "now") public static LocalTime time() { return LocalTime.now(clock()); }
    @For(value = LocalDateTime.class, name = "now") public static LocalDateTime dateTime() { return LocalDateTime.now(clock()); }
    @For(value = LocalDate.class, name = "now") public static LocalDate dateIn(ZoneId z) { return LocalDate.now(clock().withZone(z)); }
    @For(value = LocalDateTime.class, name = "now") public static LocalDateTime dateTimeIn(ZoneId z) { return LocalDateTime.now(clock().withZone(z)); }
    @For(value = ZonedDateTime.class, name = "now") public static ZonedDateTime zoned() { return ZonedDateTime.now(clock()); }
    @For(value = ZonedDateTime.class, name = "now") public static ZonedDateTime zonedIn(ZoneId z) { return ZonedDateTime.now(clock().withZone(z)); }
    @For(value = OffsetDateTime.class, name = "now") public static OffsetDateTime offset() { return OffsetDateTime.now(clock()); }
    @For(Clock.class) public static Clock systemUTC() { return clock(); }
    @For(Clock.class) public static Clock systemDefaultZone() { return clock(); }

    // What is held is held by Guard. Here is only noted what it does not get to know: the text of a file, a whole command line, a message.
    static void text(Path p, Object... with) { if (Guard.outside(p.toString())) { List<Object> all = new ArrayList<>(List.of(p.toString())); all.addAll(Arrays.asList(with)); note("write a file", all.toArray()); } }
    @For(Files.class) public static Path write(Path p, byte[] bytes, OpenOption... o) throws IOException { text(p, asText(bytes), o); return Files.write(p, bytes, o); }
    @For(Files.class) public static Path write(Path p, Iterable<? extends CharSequence> lines, OpenOption... o) throws IOException { text(p, String.join(System.lineSeparator(), lines) + System.lineSeparator(), o); return Files.write(p, lines, o); }
    @For(Files.class) public static Path writeString(Path p, CharSequence s, OpenOption... o) throws IOException { text(p, s, o); return Files.writeString(p, s, o); }
    @For(value = ProcessBuilder.class, on = true) public static Process start(ProcessBuilder p) throws IOException { note("start a program", p.command()); return p.start(); }
    @For(value = Runtime.class, on = true) public static Process exec(Runtime r, String c) throws IOException { note("start a program", c); return r.exec(c); }
    @For(value = Runtime.class, on = true) public static Process exec(Runtime r, String[] c) throws IOException { note("start a program", (Object) c); return r.exec(c); }
    @For(value = Runtime.class, on = true) public static Process exec(Runtime r, String[] c, String[] e) throws IOException { note("start a program", (Object) c); return r.exec(c, e); }
    @For(value = Runtime.class, on = true) public static Process exec(Runtime r, String[] c, String[] e, File d) throws IOException { note("start a program", (Object) c); return r.exec(c, e, d); }
    static int portOf(SocketAddress at) { return ((InetSocketAddress) at).getPort(); }
    @For(ServerSocketChannel.class) public static ServerSocketChannel open() throws IOException { ServerSocketChannel c = ServerSocketChannel.open(); listens.add(() -> portOf(c.getLocalAddress())); return c; }
    @For(value = AsynchronousServerSocketChannel.class, name = "open") public static AsynchronousServerSocketChannel openLater() throws IOException { AsynchronousServerSocketChannel c = AsynchronousServerSocketChannel.open(); listens.add(() -> portOf(c.getLocalAddress())); return c; }
    @For(value = DatagramChannel.class, name = "open") public static DatagramChannel openPackets() throws IOException { DatagramChannel c = DatagramChannel.open(); listens.add(() -> portOf(c.getLocalAddress())); return c; }
    @For(value = com.sun.net.httpserver.HttpServer.class) public static com.sun.net.httpserver.HttpServer create(InetSocketAddress at, int waiting) throws IOException { com.sun.net.httpserver.HttpServer s = com.sun.net.httpserver.HttpServer.create(at, waiting); listens.add(() -> s.getAddress().getPort()); return s; }
    @For(value = com.sun.net.httpserver.HttpServer.class) public static com.sun.net.httpserver.HttpServer create() throws IOException { com.sun.net.httpserver.HttpServer s = com.sun.net.httpserver.HttpServer.create(); listens.add(() -> s.getAddress().getPort()); return s; }
    public static class Listens extends ServerSocket {
      public Listens() throws IOException { listens.add(this::getLocalPort); }
      public Listens(int port) throws IOException { super(port); listens.add(this::getLocalPort); }
      public Listens(int port, int waiting) throws IOException { super(port, waiting); listens.add(this::getLocalPort); }
      public Listens(int port, int waiting, InetAddress at) throws IOException { super(port, waiting, at); listens.add(this::getLocalPort); }
    }
    public static class Packets extends DatagramSocket {
      public Packets() throws SocketException { listens.add(this::getLocalPort); }
      public Packets(int port) throws SocketException { super(port); listens.add(this::getLocalPort); }
      public Packets(int port, InetAddress at) throws SocketException { super(port, at); listens.add(this::getLocalPort); }
      public Packets(SocketAddress at) throws SocketException { super(at); listens.add(this::getLocalPort); }
    }

    @For(value = DatagramSocket.class, on = true) public static void send(DatagramSocket s, DatagramPacket p) throws IOException {
      // (One that is connected sends it there, whatever the packet says of it.)
      InetAddress a = s.isConnected() ? s.getInetAddress() : p.getAddress();
      int port = s.isConnected() ? s.getPort() : p.getPort();
      if (a != null) { Guard.told.add(port); note("send", a.getHostAddress(), port, asText(Arrays.copyOfRange(p.getData(), p.getOffset(), p.getOffset() + p.getLength()))); }
      s.send(p);
    }

    /** What a request holds. (One that gives it later: nobody can say.) */
    static Object body(HttpRequest r) {
      if (r.bodyPublisher().isEmpty()) return null;
      ByteArrayOutputStream all = new ByteArrayOutputStream();
      boolean[] whole = new boolean[1];
      r.bodyPublisher().get().subscribe(new Flow.Subscriber<ByteBuffer>() {
        @Override public void onSubscribe(Flow.Subscription s) { s.request(Long.MAX_VALUE); }
        @Override public void onNext(ByteBuffer b) { byte[] x = new byte[b.remaining()]; b.get(x); all.write(x, 0, x.length); }
        @Override public void onError(Throwable e) { /* it is not whole */ }
        @Override public void onComplete() { whole[0] = true; }
      });
      if (!whole[0]) lacking.add("what was to be sent to " + r.uri().getHost());
      return asText(all.toByteArray());
    }
    /** A request is noted whole: where to, how, its headers, and what is in it. */
    static void asks(HttpRequest r) throws IOException { note("request", r.method(), r.uri().toString(), new TreeMap<>(r.headers().map()), body(r)); Guard.told.add(r.uri().getPort()); goes(r.uri().getHost(), r.uri().getPort()); }
    @For(value = HttpClient.class, on = true) public static HttpResponse<?> send(HttpClient c, HttpRequest r, HttpResponse.BodyHandler<?> h) throws IOException, InterruptedException { asks(r); return c.send(r, h); }
    @For(value = HttpClient.class, on = true) public static CompletableFuture<?> sendAsync(HttpClient c, HttpRequest r, HttpResponse.BodyHandler<?> h) { try { asks(r); } catch (IOException e) { return CompletableFuture.failedFuture(e); } sent.incrementAndGet(); return c.sendAsync(r, h).whenComplete((x, e) -> sent.decrementAndGet()); }

    public static class Dice extends Random {
      public Dice() { super(seed + ids++); }
      public Dice(long seed) { super(seed); }
    }

    public static class Today extends Date {
      public Today() { super(currentTimeMillis()); }
      public Today(long t) { super(t); }
      @SuppressWarnings("deprecation") public Today(int y, int m, int d) { super(y, m, d); }
      @SuppressWarnings("deprecation") public Today(int y, int m, int d, int h, int n) { super(y, m, d, h, n); }
      @SuppressWarnings("deprecation") public Today(int y, int m, int d, int h, int n, int s) { super(y, m, d, h, n, s); }
      @SuppressWarnings("deprecation") public Today(String s) { super(s); }
    }

  }
}