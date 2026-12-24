package worlds.module;

import java.math.BigDecimal;
import java.math.MathContext;
import java.math.RoundingMode;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * JSON values as the reference control runtime (ECMAScript) sees them.
 *
 * null is JSON null, numbers are Doubles, objects are LinkedHashMaps in
 * insertion order and arrays are ArrayLists. Text is written exactly as
 * JSON.stringify writes it: an object's array-index keys first in ascending
 * order and its other keys in insertion order, ECMAScript number text, no
 * escaping of non-ASCII characters and lone surrogates as \\u escapes.
 * Canonical JSON sorts keys by UTF-16 code units first, so it matches the
 * reference exactly, array-index keys included.
 */
public final class Json {
  private Json() {}

  /** ECMAScript undefined: never a JSON value, omitted from objects and null in arrays. */
  public static final Object UNDEFINED = new Object() { @Override public String toString() { return "undefined"; } };

  /** A value JSON cannot hold (a function, NaN, a bigint...), standing in for the product's own value. */
  public static final class NonJson {
    public final String kind;
    public NonJson(String kind) { this.kind = kind; }
    @Override public String toString() { return "non-JSON " + kind; }
  }

  public static final class NotCanonical extends RuntimeException {
    private static final long serialVersionUID = 1L;
    NotCanonical(String message) { super(message); }
  }

  // ---------------------------------------------------------------- parsing

  public static Object parse(String text) {
    Parser parser = new Parser(text);
    parser.space();
    Object value = parser.value(0);
    parser.space();
    if (parser.at != text.length()) throw new IllegalArgumentException("Unexpected text after JSON value at " + parser.at);
    return value;
  }

  private static final class Parser {
    final String text;
    int at;
    Parser(String text) { this.text = text; }
    void space() { while (at < text.length() && " \t\r\n".indexOf(text.charAt(at)) >= 0) at++; }
    IllegalArgumentException error() { return new IllegalArgumentException("Invalid JSON at " + at); }
    Object value(int depth) {
      if (depth > 512 || at >= text.length()) throw error();
      char c = text.charAt(at);
      if (c == '{') {
        at++;
        Map<String, Object> object = new LinkedHashMap<>();
        space();
        if (peek('}')) { at++; return object; }
        while (true) {
          space();
          if (!peek('"')) throw error();
          String key = string();
          space();
          if (!peek(':')) throw error();
          at++;
          space();
          object.put(key, value(depth + 1));
          space();
          if (peek(',')) { at++; continue; }
          if (peek('}')) { at++; return object; }
          throw error();
        }
      }
      if (c == '[') {
        at++;
        List<Object> array = new ArrayList<>();
        space();
        if (peek(']')) { at++; return array; }
        while (true) {
          space();
          array.add(value(depth + 1));
          space();
          if (peek(',')) { at++; continue; }
          if (peek(']')) { at++; return array; }
          throw error();
        }
      }
      if (c == '"') return string();
      if (text.startsWith("true", at)) { at += 4; return Boolean.TRUE; }
      if (text.startsWith("false", at)) { at += 5; return Boolean.FALSE; }
      if (text.startsWith("null", at)) { at += 4; return null; }
      int start = at;
      if (peek('-')) at++;
      while (at < text.length() && "0123456789.eE+-".indexOf(text.charAt(at)) >= 0) at++;
      if (start == at) throw error();
      try { return Double.parseDouble(text.substring(start, at)); } catch (NumberFormatException e) { throw error(); }
    }
    boolean peek(char c) { return at < text.length() && text.charAt(at) == c; }
    String string() {
      at++;
      StringBuilder out = new StringBuilder();
      while (true) {
        if (at >= text.length()) throw error();
        char c = text.charAt(at++);
        if (c == '"') return out.toString();
        if (c != '\\') { out.append(c); continue; }
        if (at >= text.length()) throw error();
        char e = text.charAt(at++);
        switch (e) {
          case '"': out.append('"'); break;
          case '\\': out.append('\\'); break;
          case '/': out.append('/'); break;
          case 'b': out.append('\b'); break;
          case 'f': out.append('\f'); break;
          case 'n': out.append('\n'); break;
          case 'r': out.append('\r'); break;
          case 't': out.append('\t'); break;
          case 'u':
            if (at + 4 > text.length()) throw error();
            out.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
            at += 4;
            break;
          default: throw error();
        }
      }
    }
  }

  // ---------------------------------------------------------------- writing

  /** JSON.stringify(value), or null where it returns undefined. */
  public static String stringify(Object value) {
    if (value == UNDEFINED || value instanceof NonJson) return null;
    StringBuilder out = new StringBuilder();
    write(out, value, new IdentityHashMap<>(), false);
    return out.toString();
  }

  /** The canonical JSON of a value; NotCanonical when it is not one. */
  public static String canonical(Object value) {
    StringBuilder out = new StringBuilder();
    write(out, value, new IdentityHashMap<>(), true);
    return out.toString();
  }

  public static String sha256Hex(String text) {
    try {
      byte[] digest = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
      StringBuilder out = new StringBuilder(64);
      for (byte b : digest) { out.append(Character.forDigit((b >> 4) & 0xf, 16)); out.append(Character.forDigit(b & 0xf, 16)); }
      return out.toString();
    } catch (java.security.NoSuchAlgorithmException e) { throw new IllegalStateException(e); }
  }

  @SuppressWarnings("unchecked")
  private static void write(StringBuilder out, Object value, IdentityHashMap<Object, Boolean> seen, boolean canonical) {
    if (value == null) { out.append("null"); return; }
    if (value instanceof Boolean) { out.append(value.toString()); return; }
    if (value instanceof String) { quote(out, (String) value); return; }
    if (value instanceof Double) {
      double d = (Double) value;
      if (Double.isNaN(d) || Double.isInfinite(d)) {
        if (canonical) throw new NotCanonical("replay input is not canonical JSON");
        out.append("null");
        return;
      }
      out.append(number(d));
      return;
    }
    if (value instanceof List) {
      if (seen.put(value, Boolean.TRUE) != null) throw new NotCanonical("replay input contains a cycle");
      out.append('[');
      List<Object> list = (List<Object>) value;
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) out.append(',');
        Object item = list.get(i);
        if (!canonical && (item == UNDEFINED || item instanceof NonJson)) out.append("null");
        else write(out, item, seen, canonical);
      }
      out.append(']');
      seen.remove(value);
      return;
    }
    if (value instanceof Map) {
      if (seen.put(value, Boolean.TRUE) != null) throw new NotCanonical("replay input contains a cycle");
      Map<String, Object> map = (Map<String, Object>) value;
      List<String> keys = new ArrayList<>(map.keySet());
      if (canonical) keys.sort(null);
      out.append('{');
      boolean first = true;
      for (String key : propertyOrder(keys)) {
        Object item = map.get(key);
        if (!canonical && (item == UNDEFINED || item instanceof NonJson)) continue;
        if (!first) out.append(',');
        first = false;
        quote(out, key);
        out.append(':');
        write(out, item, seen, canonical);
      }
      out.append('}');
      seen.remove(value);
      return;
    }
    throw new NotCanonical("replay input is not canonical JSON");
  }

  /** ECMAScript own-property order: array-index keys ascending, then the rest in the given order. */
  public static List<String> propertyOrder(List<String> keys) {
    List<String> indices = new ArrayList<>(), rest = new ArrayList<>();
    for (String key : keys) (arrayIndex(key) >= 0 ? indices : rest).add(key);
    if (indices.isEmpty()) return keys;
    indices.sort((a, b) -> Long.compare(arrayIndex(a), arrayIndex(b)));
    indices.addAll(rest);
    return indices;
  }

  private static long arrayIndex(String key) {
    int n = key.length();
    if (n == 0 || n > 10 || (n > 1 && key.charAt(0) == '0')) return -1;
    long value = 0;
    for (int i = 0; i < n; i++) {
      char c = key.charAt(i);
      if (c < '0' || c > '9') return -1;
      value = value * 10 + (c - '0');
    }
    return value < 4294967295L ? value : -1;
  }

  /** The keys of an object in ECMAScript own-property order. */
  @SuppressWarnings("unchecked")
  public static List<String> keys(Object object) { return propertyOrder(new ArrayList<>(((Map<String, Object>) object).keySet())); }

  private static void quote(StringBuilder out, String text) {
    out.append('"');
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      switch (c) {
        case '"': out.append("\\\""); break;
        case '\\': out.append("\\\\"); break;
        case '\b': out.append("\\b"); break;
        case '\f': out.append("\\f"); break;
        case '\n': out.append("\\n"); break;
        case '\r': out.append("\\r"); break;
        case '\t': out.append("\\t"); break;
        default:
          boolean lone = Character.isHighSurrogate(c) ? !(i + 1 < text.length() && Character.isLowSurrogate(text.charAt(i + 1)))
            : Character.isLowSurrogate(c) && !(i > 0 && Character.isHighSurrogate(text.charAt(i - 1)));
          if (c < 0x20 || lone) out.append(String.format("\\u%04x", (int) c));
          else out.append(c);
      }
    }
    out.append('"');
  }

  /** Number::toString of ECMAScript for a finite double. */
  public static String number(double value) {
    if (value == 0) return "0";
    if (value < 0) return "-" + number(-value);
    BigDecimal exact = new BigDecimal(value);
    BigDecimal best = null;
    for (int precision = 1; precision <= 17 && best == null; precision++) {
      for (RoundingMode mode : new RoundingMode[] {RoundingMode.HALF_EVEN, RoundingMode.FLOOR, RoundingMode.CEILING}) {
        BigDecimal candidate = exact.round(new MathContext(precision, mode));
        if (candidate.doubleValue() != value) continue;
        if (best == null || candidate.subtract(exact).abs().compareTo(best.subtract(exact).abs()) < 0) best = candidate;
      }
    }
    best = best.stripTrailingZeros();
    String digits = best.unscaledValue().toString();
    int k = digits.length(), n = k - best.scale();
    StringBuilder out = new StringBuilder();
    if (k <= n && n <= 21) {
      out.append(digits);
      for (int i = 0; i < n - k; i++) out.append('0');
    } else if (0 < n && n <= 21) {
      out.append(digits, 0, n).append('.').append(digits, n, k);
    } else if (-6 < n && n <= 0) {
      out.append("0.");
      for (int i = 0; i < -n; i++) out.append('0');
      out.append(digits);
    } else {
      int e = n - 1;
      out.append(digits.charAt(0));
      if (k > 1) out.append('.').append(digits, 1, k);
      out.append('e').append(e < 0 ? '-' : '+').append(Math.abs(e));
    }
    return out.toString();
  }

  // ---------------------------------------------------------------- values

  /** structuredClone of a JSON value (markers and references are kept as they are). */
  @SuppressWarnings("unchecked")
  public static Object copy(Object value) {
    if (value instanceof List) {
      List<Object> out = new ArrayList<>();
      for (Object item : (List<Object>) value) out.add(copy(item));
      return out;
    }
    if (value instanceof Map) {
      Map<String, Object> out = new LinkedHashMap<>();
      for (Map.Entry<String, Object> entry : ((Map<String, Object>) value).entrySet()) out.put(entry.getKey(), copy(entry.getValue()));
      return out;
    }
    return value;
  }

  /** Deep equality of JSON values; object key order does not matter. */
  @SuppressWarnings("unchecked")
  public static boolean equal(Object left, Object right) {
    if (left == right) return true;
    if (left == null || right == null) return false;
    if (left instanceof Double && right instanceof Double) return ((Double) left).doubleValue() == (Double) right || ((Double) left).isNaN() && ((Double) right).isNaN();
    if (left instanceof List && right instanceof List) {
      List<Object> a = (List<Object>) left, b = (List<Object>) right;
      if (a.size() != b.size()) return false;
      for (int i = 0; i < a.size(); i++) if (!equal(a.get(i), b.get(i))) return false;
      return true;
    }
    if (left instanceof Map && right instanceof Map) {
      Map<String, Object> a = (Map<String, Object>) left, b = (Map<String, Object>) right;
      if (!a.keySet().equals(b.keySet())) return false;
      for (String key : a.keySet()) if (!equal(a.get(key), b.get(key))) return false;
      return true;
    }
    return left.equals(right);
  }

  /** A JSON object built from alternating keys and values, in that order. */
  public static Map<String, Object> object(Object... entries) {
    Map<String, Object> out = new LinkedHashMap<>();
    for (int i = 0; i < entries.length; i += 2) out.put((String) entries[i], entries[i + 1]);
    return out;
  }

  public static boolean isObject(Object value) { return value instanceof Map; }
}
