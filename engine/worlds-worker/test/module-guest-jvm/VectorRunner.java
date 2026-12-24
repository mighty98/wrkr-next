package worlds.module;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

/**
 * Runs every control-runtime conformance vector against the JVM control
 * runtime, as packages/contracts/test/control-runtime-vectors.mjs runs them
 * against the reference. The host loop is Node's: a turn runs the immediates
 * queued before it, each followed by the microtasks it queued, and the
 * runner itself resumes after an await in a microtask, so sequence numbers
 * interleave exactly as they do in the reference. Prints one line per vector
 * ("PASS name" or "FAIL name: ...") and exits non-zero when any fails.
 */
public final class VectorRunner {
  public static void main(String[] arguments) throws Exception {
    if (arguments[0].equals("--stringify")) {
      // One JSON.stringify and one canonical text per value of a JSON array, for the number and string text checks.
      for (Object value : (List<?>) Json.parse(new String(Files.readAllBytes(Paths.get(arguments[1])), StandardCharsets.UTF_8)))
        System.out.println(Json.stringify(value) + "\t" + Json.canonical(value));
      return;
    }
    List<Path> files = new ArrayList<>();
    try (var stream = Files.list(Paths.get(arguments[0]))) { stream.filter(p -> p.toString().endsWith(".json")).sorted().forEach(files::add); }
    int failed = 0;
    for (Path file : files) {
      String name = file.getFileName().toString().replace(".json", "");
      List<String> failures;
      String audit = "";
      try {
        Run run = new Run(Json.parse(new String(Files.readAllBytes(file), StandardCharsets.UTF_8)));
        failures = run.execute();
        audit = Json.stringify(run.audit);
      } catch (Throwable error) {
        failures = List.of("runner error: " + error);
      }
      if (failures.isEmpty()) System.out.println("PASS " + name);
      else { failed++; System.out.println("FAIL " + name + ": " + String.join("; ", failures) + " audit=" + audit); }
    }
    System.out.println(failed == 0 ? "ALL " + files.size() + " VECTORS PASS" : failed + " VECTORS FAIL");
    System.exit(failed == 0 ? 0 : 1);
  }

  private static final class Run implements Controls.Loop, Controls.Temporal {
    final Map<String, Object> vector;
    final ArrayDeque<Runnable> microtasks = new ArrayDeque<>();
    List<Runnable> immediates = new ArrayList<>();
    final Map<String, List<Runnable>> gates = new HashMap<>();
    final Set<String> released = new HashSet<>();
    final Map<String, Object> names = new HashMap<>();
    final Map<String, Controls.Pending> handles = new HashMap<>();
    final List<String> failures = new ArrayList<>();
    Controls controls;
    List<Object> calls;
    boolean done;
    Object audit;

    @SuppressWarnings("unchecked")
    Run(Object vector) { this.vector = (Map<String, Object>) vector; }

    @Override public void immediate(Runnable task) { immediates.add(task); }
    @Override public void microtask(Runnable task) { microtasks.add(task); }
    @Override public void await(String gate, Runnable resume) {
      if (released.contains(gate)) microtask(resume);
      else gates.computeIfAbsent(gate, g -> new ArrayList<>()).add(resume);
    }

    @SuppressWarnings("unchecked")
    List<String> execute() {
      Object now = vector.get("now");
      long fixed = now == null ? -1 : Instant.parse((String) now).toEpochMilli();
      controls = new Controls(vector.get("plan"), Boolean.TRUE.equals(vector.get("temporal")) ? this : null, this, () -> fixed >= 0 ? fixed : System.currentTimeMillis());
      calls = (List<Object>) vector.get("calls");
      step(0);
      while (!done) {
        drain();
        if (done) break;
        if (immediates.isEmpty()) { failures.add("the runner is waiting on a call that can never settle"); break; }
        List<Runnable> turn = immediates;
        immediates = new ArrayList<>();
        for (Runnable task : turn) { task.run(); drain(); if (done) break; }
      }
      if (!Json.equal(audit, vector.get("expectedAudit"))) failures.add("audit differs from expectedAudit");
      return failures;
    }

    void drain() { while (!microtasks.isEmpty() && !done) microtasks.poll().run(); }

    /** `await settle(promise)`: two microtasks after the promise settles. */
    void settle(Controls.Pending pending, Consumer<Map<String, Object>> then) {
      pending.then(() -> microtask(() -> then.accept(pending.rejected() ? Json.object("rejects", message(pending.error())) : Json.object("resolves", pending.value()))));
    }

    @SuppressWarnings("unchecked")
    void step(int index) {
      for (; index < calls.size(); index++) {
        Map<String, Object> step = (Map<String, Object>) calls.get(index);
        String where = "calls[" + index + "] (" + step.get("op") + ")";
        String op = (String) step.get("op");
        final int next = index + 1;
        switch (op) {
          case "enter": controls.enter((String) step.get("stageId"), (List<Object>) step.get("causes")); break;
          case "release": {
            String gate = (String) step.get("gate");
            released.add(gate);
            for (Runnable resume : gates.getOrDefault(gate, List.of())) microtask(resume);
            gates.remove(gate);
            break;
          }
          case "turns": {
            int count = ((Double) step.get("count")).intValue();
            if (count > 0) { turns(count, () -> step(next)); return; }
            break;
          }
          case "mutate": {
            Object target = names.get(step.get("target"));
            List<Object> path = (List<Object>) step.get("path");
            for (Object part : path.subList(0, path.size() - 1)) target = member(target, (String) part);
            String last = (String) path.get(path.size() - 1);
            if (target instanceof Map) ((Map<String, Object>) target).put(last, Json.copy(step.get("value")));
            else ((List<Object>) target).set(Integer.parseInt(last), Json.copy(step.get("value")));
            break;
          }
          case "hydrate": {
            Map<String, Object> outcome;
            try {
              Object value = step.containsKey("stageId") ? controls.hydrate(step.get("value"), (String) step.get("stageId"), step.get("causes") == null ? new ArrayList<>() : (List<Object>) step.get("causes")) : controls.hydrate(step.get("value"));
              outcome = Json.object("returns", value);
            } catch (RuntimeException error) { outcome = Json.object("throws", message(error)); }
            check(where, (Map<String, Object>) step.get("expect"), outcome);
            if (outcome.containsKey("returns")) names.put((String) step.get("as"), outcome.get("returns"));
            break;
          }
          case "call": {
            Map<String, Object> outcome;
            Controls.Pending pending = null;
            try {
              if (!names.containsKey(step.get("target"))) throw new IllegalStateException("vector names unknown reference " + step.get("target"));
              Object callee = names.get(step.get("target"));
              for (Object part : (List<Object>) step.get("path")) callee = member(callee, (String) part);
              if (!(callee instanceof Controls.Reference)) throw new IllegalStateException("callee is not a function");
              Controls.Reference reference = (Controls.Reference) callee;
              List<Object> args = (List<Object>) decode(step.get("arguments"));
              Object result = Boolean.TRUE.equals(step.get("construct")) ? reference.construct(args, Controls.IDENTITY) : reference.call(args, Controls.IDENTITY);
              if (result instanceof Controls.Pending) { pending = (Controls.Pending) result; outcome = null; }
              else outcome = Json.object("returns", result);
            } catch (RuntimeException error) { outcome = Json.object("throws", message(error)); }
            Map<String, Object> expect = (Map<String, Object>) step.get("expect");
            if (pending != null && !step.containsKey("handle")) {
              settle(pending, settled -> { finishCall(where, step, expect, settled); step(next); });
              return;
            }
            if (pending != null) { handles.put((String) step.get("handle"), pending); outcome = Json.object("pending", true); }
            finishCall(where, step, expect, outcome);
            break;
          }
          case "await": {
            Controls.Pending pending = handles.get(step.get("handle"));
            if (pending == null) { failures.add(where + ": unknown handle " + step.get("handle")); break; }
            settle(pending, settled -> {
              check(where, (Map<String, Object>) step.get("expect"), settled);
              if (step.containsKey("as") && settled.containsKey("resolves")) names.put((String) step.get("as"), settled.get("resolves"));
              step(next);
            });
            return;
          }
          default: failures.add(where + ": unknown op");
        }
      }
      audit = controls.audit();
      done = true;
    }

    void finishCall(String where, Map<String, Object> step, Map<String, Object> expect, Map<String, Object> outcome) {
      check(where, expect, outcome);
      if (step.containsKey("as") && outcome.containsKey("returns")) names.put((String) step.get("as"), outcome.get("returns"));
      if (step.containsKey("as") && outcome.containsKey("resolves")) names.put((String) step.get("as"), outcome.get("resolves"));
    }

    void turns(int count, Runnable then) {
      immediate(() -> microtask(() -> { if (count > 1) turns(count - 1, then); else then.run(); }));
    }

    @SuppressWarnings("unchecked")
    Object member(Object target, String part) {
      if (target instanceof Controls.Reference) return ((Controls.Reference) target).get(part);
      if (target instanceof Map) return ((Map<String, Object>) target).get(part);
      if (target instanceof List && part.matches("0|[1-9][0-9]*")) {
        int at = Integer.parseInt(part);
        List<Object> list = (List<Object>) target;
        return at < list.size() ? list.get(at) : null;
      }
      throw new IllegalStateException("cannot read " + part);
    }

    @SuppressWarnings("unchecked")
    void check(String where, Map<String, Object> expected, Map<String, Object> outcome) {
      String kind = expected.keySet().iterator().next();
      String actualKind = outcome.keySet().iterator().next();
      if (!kind.equals(actualKind)) { failures.add(where + ": expected " + kind + " but got " + actualKind + " " + Json.stringify(encode(outcome.get(actualKind)))); return; }
      if (kind.equals("pending")) return;
      if ((kind.equals("throws") || kind.equals("rejects")) && expected.get(kind) == null) return;
      Object actual = kind.equals("throws") || kind.equals("rejects") ? outcome.get(kind) : encode(outcome.get(kind));
      if (!Json.equal(actual, expected.get(kind))) failures.add(where + ": expected " + kind + " " + Json.stringify(expected.get(kind)) + " but got " + Json.stringify(actual));
    }

    @SuppressWarnings("unchecked")
    static Object encode(Object value) {
      if (value instanceof Controls.Reference) return Json.object("$controlReference", true);
      if (value == Json.UNDEFINED) return Json.object("$undefined", true);
      if (value instanceof List) { List<Object> out = new ArrayList<>(); for (Object item : (List<Object>) value) out.add(encode(item)); return out; }
      if (value instanceof Map) { Map<String, Object> out = new LinkedHashMap<>(); for (Map.Entry<String, Object> e : ((Map<String, Object>) value).entrySet()) out.put(e.getKey(), encode(e.getValue())); return out; }
      return value;
    }

    @SuppressWarnings("unchecked")
    static Object decode(Object value) {
      if (value instanceof List) { List<Object> out = new ArrayList<>(); for (Object item : (List<Object>) value) out.add(decode(item)); return out; }
      if (!(value instanceof Map)) return value;
      Map<String, Object> map = (Map<String, Object>) value;
      if (map.size() == 1 && map.get("$nonJson") instanceof String) {
        switch ((String) map.get("$nonJson")) {
          case "undefined": return Json.UNDEFINED;
          case "nan": return Double.NaN;
          case "infinity": return Double.POSITIVE_INFINITY;
          case "function": return new Json.NonJson("function");
          case "bigint": return new Json.NonJson("bigint");
          case "cycle": { Map<String, Object> cycle = new LinkedHashMap<>(); cycle.put("name", "cycle"); cycle.put("self", cycle); return cycle; }
          default: throw new IllegalArgumentException("Unknown $nonJson value " + map.get("$nonJson"));
        }
      }
      Map<String, Object> out = new LinkedHashMap<>();
      for (Map.Entry<String, Object> e : map.entrySet()) out.put(e.getKey(), decode(e.getValue()));
      return out;
    }

    static String message(Throwable error) { return error == null ? "null" : String.valueOf(error.getMessage()); }
  }
}
