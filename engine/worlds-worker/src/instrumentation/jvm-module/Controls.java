package worlds.module;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.LongSupplier;
import java.util.regex.Pattern;

/**
 * The JVM control runtime: packages/contracts/src/controls.mjs, the
 * reference, in Java, with the same audit, sequence numbers, digests and
 * error strings (conformance/control-runtime is the gate).
 *
 * A JavaScript async operation becomes a {@link Pending} settled through a
 * {@link Loop}: a turn is one pass of the loop's immediate queue and the
 * continuation after a turn or a released gate is a microtask, exactly where
 * the reference resumes after an await. A converter, applied inside the
 * outcome, turns the hydrated value into what the product's signature
 * declares; when it fails the outcome could not be applied.
 */
public final class Controls {
  /** The host's scheduler: immediates are turns (setImmediate), microtasks are await continuations. */
  public interface Loop {
    void immediate(Runnable task);
    void microtask(Runnable task);
  }

  /** The owned temporal runtime: resumes a deferred call once its gate is released. */
  public interface Temporal { void await(String gate, Runnable resume); }

  /** Converts the applied outcome into the value the product receives. */
  public interface Converter { Object convert(Object value) throws Exception; }

  public static final Converter IDENTITY = value -> value;

  /** A failure the runtime reports to the product; its message is part of the contract where the plan configured it. */
  public static final class ControlFailure extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public ControlFailure(String message) { super(message, null, false, false); }
  }

  /** An awaitable result: settled once, its reactions run as microtasks. */
  public static final class Pending {
    private final Loop loop;
    private boolean settled, rejected;
    private Object value;
    private Throwable error;
    private final List<Runnable> reactions = new ArrayList<>();
    Pending(Loop loop) { this.loop = loop; }
    void resolve(Object result) { settle(false, result, null); }
    void reject(Throwable failure) { settle(true, null, failure); }
    private void settle(boolean failed, Object result, Throwable failure) {
      List<Runnable> ready;
      synchronized (this) {
        if (settled) return;
        settled = true; rejected = failed; value = result; error = failure;
        ready = new ArrayList<>(reactions);
        reactions.clear();
      }
      for (Runnable reaction : ready) loop.microtask(reaction);
    }
    public synchronized boolean settled() { return settled; }
    public synchronized boolean rejected() { return rejected; }
    public synchronized Object value() { return value; }
    public synchronized Throwable error() { return error; }
    /** Runs `reaction` as a microtask once settled. */
    public void then(Runnable reaction) {
      synchronized (this) { if (!settled) { reactions.add(reaction); return; } }
      loop.microtask(reaction);
    }
  }

  private static final class Context {
    final String stageId;
    final List<Object> causes;
    Context(String stageId, List<Object> causes) { this.stageId = stageId; this.causes = causes; }
  }

  /** A control reference: a port and an operation path, bound to the stage it was hydrated in. */
  public final class Reference {
    public final String id;
    final List<String> path;
    final Context bound;
    Reference(String id, List<String> path, Context bound) { this.id = id; this.path = path; this.bound = bound; }
    /** Property access; null for "then" (a reference is never awaitable). */
    public Reference get(String property) {
      if ("then".equals(property)) return null;
      synchronized (Controls.this) {
        if (property == null || !SEGMENT.matcher(property).matches() || path.size() >= 6) {
          List<String> full = new ArrayList<>(path);
          full.add(String.valueOf(property));
          Map<String, Object> port = ports.get(id);
          unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id,
            "kind", port == null ? "unknown" : port.get("kind"), "operation", String.join(".", full), "error", "invalid operation path"));
          changed();
          throw new ControlFailure("Invalid controlled operation path for " + id + ".");
        }
      }
      List<String> next = new ArrayList<>(path);
      next.add(property);
      return new Reference(id, next, bound);
    }
    public Object call(List<Object> args, Converter converter) { return invoke(id, path.isEmpty() ? "$call" : String.join(".", path), args, bound, converter); }
    public Object construct(List<Object> args, Converter converter) {
      List<String> full = new ArrayList<>(path);
      full.add("$new");
      return invoke(id, String.join(".", full), args, bound, converter);
    }
    public Controls runtime() { return Controls.this; }
  }

  private static final Pattern SEGMENT = Pattern.compile("[A-Za-z_$][A-Za-z0-9_$]*");

  private final Object plan;
  private final Map<String, Map<String, Object>> ports = new HashMap<>();
  private final Map<String, Integer> attempts = new HashMap<>();
  private final List<Map<String, Object>> events = new ArrayList<>();
  private final List<Map<String, Object>> unexpected = new ArrayList<>();
  private final Map<String, Map<String, Object>> states = new HashMap<>();
  private final Map<String, Map<String, List<Object>>> queues = new HashMap<>();
  private final Temporal temporal;
  private final Loop loop;
  private final LongSupplier clock;
  private Runnable onChange = () -> {};
  private long sequence;
  private Context context = new Context("execute", new ArrayList<>());

  @SuppressWarnings("unchecked")
  public Controls(Object plan, Temporal temporal, Loop loop, LongSupplier clock) {
    this.plan = plan;
    this.temporal = temporal;
    this.loop = loop;
    this.clock = clock;
    for (Map<String, Object> port : planPorts()) ports.put((String) port.get("id"), port);
  }

  /** Called (holding the runtime's lock) after every change to the audit. */
  public synchronized void onChange(Runnable listener) { this.onChange = listener; }
  private void changed() { onChange.run(); }

  @SuppressWarnings("unchecked")
  private List<Map<String, Object>> planPorts() {
    Object list = plan instanceof Map ? ((Map<String, Object>) plan).get("ports") : null;
    List<Map<String, Object>> out = new ArrayList<>();
    if (list instanceof List) for (Object port : (List<Object>) list) out.add((Map<String, Object>) port);
    return out;
  }

  private Double seq() { return (double) sequence++; }

  public synchronized void enter(String stageId, List<Object> causes) { context = new Context(stageId, causes == null ? new ArrayList<>() : castList(Json.copy(causes))); }

  public synchronized Object hydrate(Object value) { return hydrateValue(value, context); }
  public synchronized Object hydrate(Object value, String stageId, List<Object> causes) { return hydrateValue(value, new Context(stageId, castList(Json.copy(causes)))); }

  /** A reference to one port, bound to the current stage. */
  public synchronized Reference reference(String id) { return new Reference(id, new ArrayList<>(), context); }

  public boolean declares(String id) { return ports.containsKey(id); }

  @SuppressWarnings("unchecked")
  private static List<Object> castList(Object value) { return (List<Object>) value; }

  @SuppressWarnings("unchecked")
  private Object hydrateValue(Object value, Context bound) {
    if (value instanceof List) {
      List<Object> out = new ArrayList<>();
      for (Object item : (List<Object>) value) out.add(hydrateValue(item, bound));
      return out;
    }
    if (!(value instanceof Map)) return value;
    Map<String, Object> map = (Map<String, Object>) value;
    if (map.size() == 1 && map.get("$control") instanceof String) {
      String id = (String) map.get("$control");
      if (!ports.containsKey(id)) throw new ControlFailure("Unknown controlled port: " + id);
      return new Reference(id, new ArrayList<>(), bound);
    }
    Map<String, Object> out = new LinkedHashMap<>();
    for (String key : Json.keys(map)) out.put(key, hydrateValue(map.get(key), bound));
    return out;
  }

  /**
   * One controlled call. Returns the converted value of a sync operation or a
   * Pending of any other; throws ControlFailure (or the converter's failure)
   * where the reference throws synchronously.
   */
  @SuppressWarnings("unchecked")
  private synchronized Object invoke(String id, String operationName, List<Object> args, Context bound, Converter converter) {
    String argumentDigest;
    try { argumentDigest = Json.sha256Hex(Json.canonical(args)); }
    catch (Json.NotCanonical failure) {
      unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id, "operation", operationName, "error", "arguments not canonical JSON"));
      changed();
      throw new ControlFailure("Controlled operation arguments are not canonical JSON: " + id + "." + operationName + ".");
    }
    Map<String, Object> port = ports.get(id);
    Map<String, Object> operations = port == null ? null : (Map<String, Object>) port.get("operations");
    Map<String, Object> operation = operations != null && operations.containsKey(operationName) ? (Map<String, Object>) operations.get(operationName) : null;
    if (port == null || operation == null || operationName.isEmpty()) {
      unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id,
        "kind", port == null ? "unknown" : port.get("kind"), "operation", operationName, "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", "operation not declared"));
      changed();
      throw new ControlFailure("Unexpected controlled operation: " + id + "." + (operationName.isEmpty() ? "<root>" : operationName));
    }
    String key = id + "\0" + operationName;
    int attempt = attempts.getOrDefault(key, 0) + 1;
    attempts.put(key, attempt);
    List<Object> outcomes = operation.get("outcomes") instanceof List ? (List<Object>) operation.get("outcomes") : new ArrayList<>();
    Map<String, Object> outcome = attempt - 1 < outcomes.size() ? (Map<String, Object>) outcomes.get(attempt - 1) : null;
    Map<String, Object> calibration = null;
    boolean sync = "sync".equals(operation.get("mode"));
    Object replay = operation.get("replay");
    if (truthy(replay)) {
      try {
        Map<String, Object> r = (Map<String, Object>) replay;
        if (time(r.get("validUntil")) <= clock.getAsLong()) throw new ControlFailure("calibrated replay expired");
        List<Map<String, Object>> matches = new ArrayList<>();
        for (Object entry : (List<Object>) ((Map<String, Object>) r.get("tape")).get("entries"))
          if (argumentDigest.equals(((Map<String, Object>) entry).get("inputDigest"))) matches.add((Map<String, Object>) entry);
        if (matches.isEmpty()) throw new ControlFailure("no exact calibrated replay input");
        String first = Json.canonical(matches.get(0).get("outcome"));
        for (Map<String, Object> match : matches) if (!Json.canonical(match.get("outcome")).equals(first)) throw new ControlFailure("calibrated replay is ambiguous");
        Map<String, Object> recorded = (Map<String, Object>) matches.get(0).get("outcome");
        Object recordedValue = recorded.get("value");
        outcome = "return".equals(recorded.get("kind"))
          ? Json.object("kind", "return", "value", Json.copy(recordedValue), "committed", true, "ticks", 0.0)
          : Json.object("kind", "throw", "error", recordedValue instanceof String ? recordedValue : Json.stringify(recordedValue), "ambiguity", "clear-failure", "ticks", 0.0);
        calibration = Json.object("profileId", ((Map<String, Object>) r.get("tape")).get("profileId"), "receiptDigest", r.get("receiptDigest"), "inputDigest", argumentDigest, "validUntil", r.get("validUntil"));
      } catch (RuntimeException cause) {
        String message = cause instanceof ControlFailure ? cause.getMessage() : "calibrated replay failed";
        unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id, "kind", port.get("kind"),
          "operation", operationName, "attempt", (double) attempt, "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", message));
        changed();
        ControlFailure failure = new ControlFailure("Calibrated boundary " + id + "." + operationName + " blocked: " + message + ".");
        if (sync) throw failure;
        return rejected(failure);
      }
    }
    if (outcome == null) {
      unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id, "kind", port.get("kind"),
        "operation", operationName, "attempt", (double) attempt, "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "error", "control plan exhausted"));
      changed();
      ControlFailure failure = new ControlFailure("Control plan exhausted for " + id + "." + operationName + ".");
      if (sync) throw failure;
      return rejected(failure);
    }
    Map<String, Object> deferred = "defer".equals(outcome.get("kind")) ? outcome : null;
    if (deferred != null) {
      Object inner = deferred.get("outcome");
      Object innerKind = inner instanceof Map ? ((Map<String, Object>) inner).get("kind") : null;
      if (!"async".equals(operation.get("mode")) || temporal == null || !(deferred.get("gate") instanceof String) || !truthy(inner) || !("return".equals(innerKind) || "throw".equals(innerKind)))
        throw new ControlFailure("Deferred control requires the owned temporal runtime");
      outcome = (Map<String, Object>) inner;
    }
    final Map<String, Object> chosen = outcome;
    String kind = String.valueOf(chosen.get("kind"));
    Object ambiguity = chosen.get("ambiguity");
    Object committed = "return".equals(kind) ? chosen.get("committed") : "throw".equals(kind) ? (Object) "commit-with-response-lost".equals(ambiguity) : "state".equals(kind) ? (Object) !"get".equals(chosen.get("action")) : Boolean.TRUE;
    Map<String, Object> event = Json.object("callSequence", seq(), "completionSequence", null, "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id, "kind", port.get("kind"),
      "operation", operationName, "attempt", (double) attempt, "argumentDigest", argumentDigest, "argumentShape", shape(args, 0), "outcome", chosen.get("kind"), "ambiguity", ambiguity,
      "committed", committed, "value", "return".equals(kind) ? Json.copy(chosen.get("value")) : null, "error", "throw".equals(kind) ? chosen.get("error") : null, "calibration", calibration);
    if (deferred != null) event.put("deferredGate", deferred.get("gate"));
    events.add(event);
    changed();
    final int attemptNumber = attempt;
    final String digest = argumentDigest;
    if (sync) return complete(event, chosen, id, port, operationName, attemptNumber, digest, args, bound, converter);
    Pending pending = new Pending(loop);
    Runnable finish = () -> {
      Object result;
      Throwable failed = null;
      synchronized (Controls.this) {
        try { result = complete(event, chosen, id, port, operationName, attemptNumber, digest, args, bound, converter); }
        catch (Throwable failure) { result = null; failed = failure; }
      }
      if (failed != null) pending.reject(failed); else pending.resolve(result);
    };
    Runnable ticks = afterTicks(number(chosen.get("ticks")), finish);
    if (deferred != null) temporal.await((String) deferred.get("gate"), ticks); else ticks.run();
    return pending;
  }

  private Pending rejected(Throwable failure) {
    Pending pending = new Pending(loop);
    pending.reject(failure);
    return pending;
  }

  /** `for (tick < ticks) await setImmediate` then `then`: each turn resumes in a microtask. */
  private Runnable afterTicks(double ticks, Runnable then) {
    if (!(ticks > 0)) return then;
    return () -> loop.immediate(() -> loop.microtask(afterTicks(ticks - 1, then)));
  }

  @SuppressWarnings("unchecked")
  private Object complete(Map<String, Object> event, Map<String, Object> outcome, String id, Map<String, Object> port, String operationName, int attempt, String argumentDigest, List<Object> args, Context bound, Converter converter) {
    try {
      Object applied = apply(event, outcome, id, operationName, args, bound);
      changed();
      return converter.convert(applied);
    } catch (Throwable cause) {
      if (!"throw".equals(outcome.get("kind"))) {
        unexpected.add(Json.object("callSequence", seq(), "completionSequence", seq(), "stageId", bound.stageId, "causes", Json.copy(bound.causes), "controlId", id, "kind", port.get("kind"),
          "operation", operationName, "attempt", (double) attempt, "argumentDigest", argumentDigest, "error", "controlled outcome could not be applied"));
      }
      changed();
      if (cause instanceof RuntimeException) throw (RuntimeException) cause;
      if (cause instanceof Error) throw (Error) cause;
      throw new ControlFailure(String.valueOf(cause.getMessage()));
    }
  }

  @SuppressWarnings("unchecked")
  private Object apply(Map<String, Object> event, Map<String, Object> outcome, String id, String operationName, List<Object> args, Context bound) {
    event.put("completionSequence", seq());
    String kind = String.valueOf(outcome.get("kind"));
    if ("throw".equals(kind)) throw new ControlFailure(String.valueOf(outcome.get("error")));
    if ("state".equals(kind)) {
      Map<String, Object> state = states.computeIfAbsent(id, k -> new HashMap<>());
      String key = Json.stringify(resolve(outcome.get("key"), args));
      if (key == null || key.length() > 8192) throw new ControlFailure("Controlled state key is invalid for " + id + "." + operationName + ".");
      Object action = outcome.get("action");
      if ("put".equals(action)) {
        Object value = resolve(outcome.get("value"), args);
        state.put(key, Json.copy(value));
        event.put("value", Json.copy(value));
        return Json.copy(value);
      }
      if ("get".equals(action)) {
        Object value = state.containsKey(key) ? Json.copy(state.get(key)) : null;
        event.put("value", Json.copy(value));
        return value;
      }
      boolean existed = state.containsKey(key);
      state.remove(key);
      event.put("value", existed);
      return existed;
    }
    if ("queue".equals(kind)) {
      Map<String, List<Object>> channels = queues.computeIfAbsent(id, k -> new HashMap<>());
      String channel = Json.stringify(resolve(outcome.get("channel"), args));
      if (channel == null || channel.length() > 8192) throw new ControlFailure("Controlled queue channel is invalid for " + id + "." + operationName + ".");
      List<Object> messages = channels.computeIfAbsent(channel, k -> new ArrayList<>());
      if ("publish".equals(outcome.get("action"))) {
        Object value = resolve(outcome.get("value"), args);
        double copies = number(outcome.get("copies"));
        for (int copy = 0; copy < copies; copy++) messages.add(Json.copy(value));
        event.put("value", Json.copy(value));
        return Json.copy(value);
      }
      Object value = messages.isEmpty() ? null : messages.remove(0);
      event.put("value", Json.copy(value));
      return Json.copy(value);
    }
    return hydrateValue(Json.copy(outcome.get("value")), bound);
  }

  @SuppressWarnings("unchecked")
  private Object resolve(Object value, List<Object> args) {
    if (value instanceof List) {
      List<Object> out = new ArrayList<>();
      for (Object item : (List<Object>) value) out.add(resolve(item, args));
      return out;
    }
    if (!(value instanceof Map)) return value;
    Map<String, Object> map = (Map<String, Object>) value;
    Object index = map.get("$arg");
    boolean expression = index instanceof Double && (Double) index == Math.rint((Double) index) && !((Double) index).isInfinite();
    for (String key : map.keySet()) if (!key.equals("$arg") && !key.equals("path")) expression = false;
    if (expression) {
      double at = (Double) index;
      Object selected = at >= 0 && at < args.size() ? args.get((int) at) : Json.UNDEFINED;
      Object path = map.get("path");
      if (path instanceof List) for (Object part : (List<Object>) path) {
        String name = part instanceof Double ? Json.number((Double) part) : String.valueOf(part);
        if (selected instanceof Map && ((Map<String, Object>) selected).containsKey(name)) selected = ((Map<String, Object>) selected).get(name);
        else if (selected instanceof List && index(name) >= 0 && index(name) < ((List<Object>) selected).size()) selected = ((List<Object>) selected).get(index(name));
        else if (selected instanceof List && name.equals("length")) selected = (double) ((List<Object>) selected).size();
        else throw new ControlFailure("Controlled state argument reference is invalid.");
      }
      return Json.copy(selected);
    }
    Map<String, Object> out = new LinkedHashMap<>();
    for (String key : Json.keys(map)) out.put(key, resolve(map.get(key), args));
    return out;
  }

  private static int index(String name) {
    if (!name.matches("0|[1-9][0-9]{0,8}")) return -1;
    return Integer.parseInt(name);
  }

  /** The audit, exactly as the reference reports it. */
  @SuppressWarnings("unchecked")
  public synchronized Map<String, Object> audit() {
    List<Object> unused = new ArrayList<>();
    for (Map<String, Object> port : planPorts()) {
      Map<String, Object> operations = (Map<String, Object>) port.get("operations");
      if (operations == null) continue;
      for (String name : Json.keys(operations)) {
        Map<String, Object> operation = (Map<String, Object>) operations.get(name);
        if (truthy(operation.get("replay"))) continue;
        int used = attempts.getOrDefault(port.get("id") + "\0" + name, 0);
        int total = operation.get("outcomes") instanceof List ? ((List<Object>) operation.get("outcomes")).size() : 0;
        if (used < total) unused.add(Json.object("controlId", port.get("id"), "operation", name, "remainingOutcomes", (double) (total - used)));
      }
    }
    List<Object> pending = new ArrayList<>();
    for (Map<String, Object> event : events) if (event.get("completionSequence") == null)
      pending.add(Json.object("controlId", event.get("controlId"), "operation", event.get("operation"), "attempt", event.get("attempt"), "stageId", event.get("stageId"), "callSequence", event.get("callSequence")));
    return Json.object("events", Json.copy(events), "unused", unused, "unexpected", Json.copy(unexpected), "pending", pending);
  }

  @SuppressWarnings("unchecked")
  static Object shape(Object value, int depth) {
    if (depth >= 8) return "depth-limit";
    if (value == null) return "null";
    if (value instanceof List) {
      List<Object> items = new ArrayList<>();
      for (Object item : (List<Object>) value) items.add(shape(item, depth + 1));
      return Json.object("type", "array", "length", (double) ((List<Object>) value).size(), "items", items);
    }
    if (value instanceof Map) {
      List<String> names = new ArrayList<>(((Map<String, Object>) value).keySet());
      names.sort(null);
      List<Object> fields = new ArrayList<>();
      for (String name : names) fields.add(Json.object("name", name, "shape", shape(((Map<String, Object>) value).get(name), depth + 1)));
      return Json.object("type", "object", "fields", fields);
    }
    if (value instanceof String) return Json.object("type", "string", "length", (double) ((String) value).length());
    if (value instanceof Double) return Double.isNaN((Double) value) || Double.isInfinite((Double) value) ? "non-finite-number" : "number";
    if (value instanceof Boolean) return "boolean";
    return "object";
  }

  private static boolean truthy(Object value) {
    if (value == null || value == Json.UNDEFINED || Boolean.FALSE.equals(value) || "".equals(value)) return false;
    if (value instanceof Double) return (Double) value != 0 && !((Double) value).isNaN();
    return true;
  }

  private static double number(Object value) { return value instanceof Double ? (Double) value : 0; }

  private static long time(Object value) {
    try { return Instant.parse(String.valueOf(value)).toEpochMilli(); } catch (RuntimeException e) { return Long.MAX_VALUE; }
  }
}
