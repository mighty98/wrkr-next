// Runs the control-runtime conformance vectors against the .NET guest control
// runtime (dotnet-module-controls.cs), interpreting each vector exactly as
// packages/contracts/test/control-runtime-vectors.mjs does. Turns are passes
// of a deterministic loop that models Node's setImmediate queue; released
// gates continue as microtasks, the way a resolved promise does.
// Usage: dotnet run -- <vector directory>. Prints one JSON line per vector
// and exits non-zero when any vector fails.
#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Numerics;
using System.Threading.Tasks;
using Worlds.ModuleGuest;

namespace Worlds.ModuleGuest.Vectors
{
    internal sealed class DeterministicLoop : ITurnSource, IGateSource
    {
        private readonly Queue<Action> microtasks = new Queue<Action>();
        private readonly Queue<Action> immediates = new Queue<Action>();
        private readonly Dictionary<string, List<Action>> gates = new Dictionary<string, List<Action>>(StringComparer.Ordinal);
        private readonly HashSet<string> released = new HashSet<string>(StringComparer.Ordinal);

        public void OnTurn(Action continuation) => immediates.Enqueue(continuation);

        public void OnRelease(string gate, Action continuation)
        {
            if (released.Contains(gate)) { microtasks.Enqueue(continuation); return; }
            if (!gates.TryGetValue(gate, out var waiting)) gates[gate] = waiting = new List<Action>();
            waiting.Add(continuation);
        }

        public void Release(string gate)
        {
            released.Add(gate);
            if (gates.TryGetValue(gate, out var waiting)) { foreach (var continuation in waiting) microtasks.Enqueue(continuation); gates.Remove(gate); }
        }

        private void Drain() { while (microtasks.Count > 0) microtasks.Dequeue()(); }

        private bool Step()
        {
            if (immediates.Count == 0) return false;
            immediates.Dequeue()();
            Drain();
            return true;
        }

        /// <summary>One turn: everything queued before the runner's own immediate runs, then the runner resumes.</summary>
        public void Turn()
        {
            Drain();
            var reached = false;
            immediates.Enqueue(() => reached = true);
            while (!reached && Step()) { }
        }

        /// <summary>Awaits a task: the runner resumes as soon as it settles, mid-turn if need be.</summary>
        public bool Settle(Task task)
        {
            Drain();
            while (!task.IsCompleted) if (!Step()) return false;
            return true;
        }
    }

    public static class Program
    {
        public static int Main(string[] argv)
        {
            var directory = argv.Length > 0 ? argv[0] : ".";
            var failed = 0;
            var files = Directory.GetFiles(directory, "*.json").OrderBy(file => Path.GetFileName(file), StringComparer.Ordinal).ToArray();
            foreach (var file in files)
            {
                var vector = (JsObject)Json.Parse(File.ReadAllText(file))!;
                List<string> failures;
                object? audit = null;
                try { failures = Run(vector, out audit); }
                catch (Exception error) { failures = new List<string> { "runner error: " + error }; }
                if (failures.Count > 0) failed += 1;
                var line = new JsObject().Set("vector", vector.Get("name")).Set("passed", failures.Count == 0).Set("failures", new JsArray(failures.Select(item => (object?)item)));
                if (failures.Count > 0) line.Set("audit", audit).Set("expectedAudit", vector.Get("expectedAudit"));
                Console.WriteLine(Json.Stringify(line));
            }
            Console.WriteLine(Json.Stringify(new JsObject().Set("vectors", (double)files.Length).Set("failed", (double)failed)));
            return failed == 0 && files.Length > 0 ? 0 : 1;
        }

        private static List<string> Run(JsObject vector, out object? audit)
        {
            var failures = new List<string>();
            var loop = new DeterministicLoop();
            var fixedNow = vector.Get("now") is string iso ? Json.ParseDate(iso) : double.NaN;
            Func<double> now = () => double.IsNaN(fixedNow) ? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() : fixedNow;
            var controls = new ControlRuntime(vector.Get("plan"), loop, vector.Get("temporal") is bool temporal && temporal ? loop : null, now);
            var names = new Dictionary<string, object?>(StringComparer.Ordinal);
            var handles = new Dictionary<string, Task<object?>>(StringComparer.Ordinal);
            var steps = (JsArray)vector.Get("calls")!;
            for (var index = 0; index < steps.Count; index += 1)
            {
                var step = (JsObject)steps[index]!;
                var op = (string)step.Get("op")!;
                var where = $"calls[{index}] ({op})";
                if (op == "enter") controls.Enter((string)step.Get("stageId")!, (JsArray)step.Get("causes")!);
                else if (op == "release") loop.Release((string)step.Get("gate")!);
                else if (op == "turns") { for (var turn = 0; turn < (double)step.Get("count")!; turn += 1) loop.Turn(); }
                else if (op == "mutate")
                {
                    var path = (JsArray)step.Get("path")!;
                    var target = names[(string)step.Get("target")!];
                    for (var part = 0; part < path.Count - 1; part += 1) target = Json.Property(target, path[part]);
                    var last = path[path.Count - 1];
                    if (target is JsObject record) record.Set(last is double number ? Json.Number(number) : (string)last!, Json.Clone(step.Get("value")));
                    else if (target is JsArray array) array[(int)(last is double position ? position : double.Parse((string)last!))] = Json.Clone(step.Get("value"));
                    else throw new InvalidOperationException("mutate target is not an object");
                }
                else if (op == "hydrate")
                {
                    Outcome outcome;
                    try { outcome = Outcome.Of("returns", step.Has("stageId") ? controls.Hydrate(step.Get("value"), (string)step.Get("stageId")!, step.Get("causes") as JsArray ?? new JsArray()) : controls.Hydrate(step.Get("value"))); }
                    catch (Exception error) { outcome = Outcome.Of("throws", error.Message); }
                    Check(failures, where, (JsObject)step.Get("expect")!, outcome);
                    if (outcome.Kind == "returns") names[(string)step.Get("as")!] = outcome.Value;
                }
                else if (op == "call")
                {
                    Outcome outcome;
                    Task<object?>? promise = null;
                    try
                    {
                        var target = (string)step.Get("target")!;
                        if (!names.TryGetValue(target, out var callee)) throw new InvalidOperationException($"vector names unknown reference {target}");
                        foreach (var part in (JsArray)step.Get("path")!) callee = callee is ControlReference reference ? reference.Get(part is double number ? Json.Number(number) : (string)part!) : Json.Property(callee, part);
                        var args = (JsArray)Decode(step.Get("arguments"))!;
                        if (!(callee is ControlReference function)) throw new InvalidOperationException("callee is not a function");
                        var result = step.Get("construct") is bool construct && construct ? function.Construct(args) : function.Call(args);
                        if (result is Task<object?> task) { promise = task; outcome = Outcome.Of("pending", null); }
                        else outcome = Outcome.Of("returns", result);
                    }
                    catch (Exception error) { outcome = Outcome.Of("throws", error.Message); }
                    if (promise != null)
                    {
                        if (step.Get("handle") is string handle) handles[handle] = promise;
                        else outcome = Settle(loop, promise);
                    }
                    Check(failures, where, (JsObject)step.Get("expect")!, outcome);
                    if (step.Get("as") is string name && (outcome.Kind == "returns" || outcome.Kind == "resolves")) names[name] = outcome.Value;
                }
                else if (op == "await")
                {
                    var handle = (string)step.Get("handle")!;
                    if (!handles.TryGetValue(handle, out var promise)) { failures.Add($"{where}: unknown handle {handle}"); continue; }
                    var outcome = Settle(loop, promise);
                    Check(failures, where, (JsObject)step.Get("expect")!, outcome);
                    if (step.Get("as") is string name && outcome.Kind == "resolves") names[name] = outcome.Value;
                }
                else failures.Add($"{where}: unknown op");
            }
            audit = controls.Audit();
            if (!Same(audit, vector.Get("expectedAudit"))) failures.Add("audit differs from expectedAudit");
            return failures;
        }

        private sealed class Outcome
        {
            public string Kind = "";
            public object? Value;
            public static Outcome Of(string kind, object? value) => new Outcome { Kind = kind, Value = value };
        }

        private static Outcome Settle(DeterministicLoop loop, Task<object?> promise)
        {
            if (!loop.Settle(promise)) return Outcome.Of("never", null);
            if (promise.IsFaulted) return Outcome.Of("rejects", promise.Exception!.InnerException!.Message);
            return Outcome.Of("resolves", promise.Result);
        }

        private static void Check(List<string> failures, string where, JsObject expected, Outcome outcome)
        {
            var kind = expected.Keys[0];
            if (kind != outcome.Kind) { failures.Add($"{where}: expected {kind} but got {outcome.Kind} {Json.Stringify(Encode(outcome.Value))}"); return; }
            if (kind == "pending") return;
            var wanted = expected.Get(kind);
            if ((kind == "throws" || kind == "rejects") && wanted == null) return;
            var actual = kind == "throws" || kind == "rejects" ? outcome.Value : Encode(outcome.Value);
            if (!Same(actual, wanted)) failures.Add($"{where}: expected {kind} {Json.Stringify(wanted)} but got {Json.Stringify(actual)}");
        }

        private static object? Encode(object? value)
        {
            if (value is ControlReference) return new JsObject().Set("$controlReference", true);
            if (value is JsUndefined) return new JsObject().Set("$undefined", true);
            if (value is JsArray array) return new JsArray(array.Select(Encode));
            if (value is JsObject record)
            {
                var copy = new JsObject();
                foreach (var entry in record.Entries()) copy.Set(entry.Key, Encode(entry.Value));
                return copy;
            }
            return value;
        }

        private static object? Decode(object? value)
        {
            if (value is JsArray array) return new JsArray(array.Select(Decode));
            if (!(value is JsObject record)) return value;
            if (record.Count == 1 && record.Get("$nonJson") is string kind)
            {
                switch (kind)
                {
                    case "undefined": return JsUndefined.Value;
                    case "nan": return double.NaN;
                    case "infinity": return double.PositiveInfinity;
                    case "function": return (Action)(() => { });
                    case "bigint": return new BigInteger(1);
                    case "cycle": { var cycle = new JsObject().Set("name", "cycle"); cycle.Set("self", cycle); return cycle; }
                    default: throw new InvalidOperationException($"Unknown $nonJson value {kind}");
                }
            }
            var copy = new JsObject();
            foreach (var entry in record.Entries()) copy.Set(entry.Key, Decode(entry.Value));
            return copy;
        }

        /// <summary>Deep equality of JSON values; object key order does not matter, as with isDeepStrictEqual.</summary>
        private static bool Same(object? left, object? right)
        {
            if (left is JsArray a && right is JsArray b) return a.Count == b.Count && a.Zip(b, Same).All(x => x);
            if (left is JsObject x && right is JsObject y)
            {
                var leftKeys = x.Keys.Where(key => !(x.Get(key) is JsUndefined)).ToList();
                var rightKeys = y.Keys.Where(key => !(y.Get(key) is JsUndefined)).ToList();
                return leftKeys.Count == rightKeys.Count && leftKeys.All(key => y.Has(key) && Same(x.Get(key), y.Get(key)));
            }
            if (left is double l && right is double r) return l.Equals(r);
            return Equals(left, right);
        }
    }
}
