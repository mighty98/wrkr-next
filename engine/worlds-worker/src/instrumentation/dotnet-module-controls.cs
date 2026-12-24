// The .NET guest control runtime: packages/contracts/src/controls.mjs in C#.
// It answers controlled calls from an admitted control plan and keeps the
// audit the cross-language control-runtime vectors define
// (packages/contracts/conformance/control-runtime). Values are JSON as
// JavaScript sees it: null, bool, double, string, JsArray and the
// insertion-ordered JsObject; JsUndefined and the other non-JSON values only
// ever appear as arguments, where they are refused.
#nullable enable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Worlds.ModuleGuest
{
    public sealed class JsUndefined { public static readonly JsUndefined Value = new JsUndefined(); private JsUndefined() { } }

    public sealed class JsArray : List<object?>
    {
        public JsArray() { }
        public JsArray(IEnumerable<object?> items) : base(items) { }
    }

    /// <summary>A JSON object with JavaScript's insertion-ordered keys.</summary>
    public sealed class JsObject
    {
        private readonly List<string> keys = new List<string>();
        private readonly Dictionary<string, object?> values = new Dictionary<string, object?>(StringComparer.Ordinal);
        public IReadOnlyList<string> Keys => keys;
        public int Count => keys.Count;
        public bool Has(string key) => values.ContainsKey(key);
        public object? Get(string key) => values.TryGetValue(key, out var value) ? value : JsUndefined.Value;
        public JsObject Set(string key, object? value)
        {
            if (!values.ContainsKey(key)) keys.Add(key);
            values[key] = value;
            return this;
        }
        public bool Remove(string key)
        {
            if (!values.Remove(key)) return false;
            keys.Remove(key);
            return true;
        }
        public IEnumerable<KeyValuePair<string, object?>> Entries()
        {
            foreach (var key in keys) yield return new KeyValuePair<string, object?>(key, values[key]);
        }
    }

    public sealed class ControlException : Exception
    {
        public ControlException(string message) : base(message) { }
    }

    /// <summary>Where a call's continuations run between scheduler turns (setImmediate in Node).</summary>
    public interface ITurnSource { void OnTurn(Action continuation); }

    /// <summary>The owned temporal runtime: deferred outcomes wait for their gate.</summary>
    public interface IGateSource { void OnRelease(string gate, Action continuation); }

    public readonly struct ControlAwaitable : ICriticalNotifyCompletion
    {
        private readonly Action<Action> schedule;
        public ControlAwaitable(Action<Action> schedule) { this.schedule = schedule; }
        public ControlAwaitable GetAwaiter() => this;
        public bool IsCompleted => false;
        public void GetResult() { }
        public void OnCompleted(Action continuation) => schedule(continuation);
        public void UnsafeOnCompleted(Action continuation) => schedule(continuation);
    }

    /// <summary>Production turns: one pass through the thread pool.</summary>
    public sealed class ThreadPoolTurns : ITurnSource
    {
        public void OnTurn(Action continuation) => ThreadPool.UnsafeQueueUserWorkItem(_ => continuation(), null);
    }

    /// <summary>The context a control reference was hydrated in.</summary>
    public sealed class Bound
    {
        public Bound(string stageId, JsArray causes) { StageId = stageId; Causes = causes; }
        public string StageId { get; }
        public JsArray Causes { get; }
    }

    /// <summary>A control reference: calling it, or one of its operation paths, invokes the port.</summary>
    public sealed class ControlReference
    {
        private readonly ControlRuntime runtime;
        internal ControlReference(ControlRuntime runtime, string id, string[] path, Bound bound) { this.runtime = runtime; Id = id; Path = path; Bound = bound; }
        public string Id { get; }
        public string[] Path { get; }
        public Bound Bound { get; }
        public ControlReference Get(string segment) => runtime.Member(this, segment);
        public object? Call(JsArray args) => runtime.Invoke(Id, Path.Length == 0 ? "$call" : string.Join(".", Path), args, Bound, null);
        public object? Construct(JsArray args) => runtime.Invoke(Id, string.Join(".", Append(Path, "$new")), args, Bound, null);
        internal static string[] Append(string[] path, string segment)
        {
            var next = new string[path.Length + 1];
            Array.Copy(path, next, path.Length);
            next[path.Length] = segment;
            return next;
        }
    }

    public sealed class ControlRuntime
    {
        private readonly object? plan;
        private readonly Dictionary<string, JsObject> ports = new Dictionary<string, JsObject>(StringComparer.Ordinal);
        private readonly Dictionary<string, int> attempts = new Dictionary<string, int>(StringComparer.Ordinal);
        private readonly List<JsObject> events = new List<JsObject>();
        private readonly List<JsObject> unexpected = new List<JsObject>();
        private readonly Dictionary<string, Dictionary<string, object?>> states = new Dictionary<string, Dictionary<string, object?>>(StringComparer.Ordinal);
        private readonly Dictionary<string, Dictionary<string, Queue<object?>>> queues = new Dictionary<string, Dictionary<string, Queue<object?>>>(StringComparer.Ordinal);
        private readonly ITurnSource turns;
        private readonly IGateSource? temporal;
        private readonly Func<double> now;
        private readonly object sync = new object();
        private int sequence;
        private Bound context = new Bound("execute", new JsArray());

        /// <summary>Raised (under the runtime lock) after every change to the audit.</summary>
        public event Action? Changed;

        public ControlRuntime(object? plan, ITurnSource turns, IGateSource? temporal, Func<double> now)
        {
            this.plan = plan;
            this.turns = turns;
            this.temporal = temporal;
            this.now = now;
            foreach (var port in PlanPorts()) if (port.Get("id") is string id && !ports.ContainsKey(id)) ports[id] = port;
        }

        public object Lock => sync;
        public bool HasPort(string id) => ports.ContainsKey(id);

        private IEnumerable<JsObject> PlanPorts()
        {
            if (plan is JsObject root && root.Get("ports") is JsArray list)
                foreach (var item in list) if (item is JsObject port) yield return port;
        }

        private int Next() => sequence++;
        private void Notify() => Changed?.Invoke();

        public void Enter(string stageId, JsArray causes) { lock (sync) context = new Bound(stageId, (JsArray)Json.Clone(causes)!); }

        public object? Hydrate(object? value) { lock (sync) return HydrateValue(value, new Bound(context.StageId, (JsArray)Json.Clone(context.Causes)!)); }

        public object? Hydrate(object? value, string stageId, JsArray causes) { lock (sync) return HydrateValue(value, new Bound(stageId, (JsArray)Json.Clone(causes)!)); }

        /// <summary>A reference to one port, bound to the current stage.</summary>
        public ControlReference Reference(string id) { lock (sync) return new ControlReference(this, id, new string[0], new Bound(context.StageId, (JsArray)Json.Clone(context.Causes)!)); }

        internal ControlReference Member(ControlReference reference, string segment)
        {
            lock (sync)
            {
                if (!Identifier(segment) || reference.Path.Length >= 6)
                {
                    var operation = string.Join(".", ControlReference.Append(reference.Path, segment));
                    unexpected.Add(Entry(reference.Bound, reference.Id, operation).Set("kind", Kind(reference.Id)).Set("error", "invalid operation path"));
                    Notify();
                    throw new ControlException($"Invalid controlled operation path for {reference.Id}.");
                }
                return new ControlReference(this, reference.Id, ControlReference.Append(reference.Path, segment), reference.Bound);
            }
        }

        internal static bool Identifier(string segment)
        {
            if (segment.Length == 0) return false;
            for (var index = 0; index < segment.Length; index += 1)
            {
                var c = segment[index];
                var letter = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_' || c == '$';
                if (!(letter || (index > 0 && c >= '0' && c <= '9'))) return false;
            }
            return true;
        }

        private string Kind(string id) => ports.TryGetValue(id, out var port) && port.Get("kind") is string kind ? kind : "unknown";

        private JsObject Entry(Bound bound, string id, string operation)
            => new JsObject().Set("callSequence", (double)Next()).Set("completionSequence", (double)Next()).Set("stageId", bound.StageId).Set("causes", Json.Clone(bound.Causes))
                .Set("controlId", id).Set("operation", operation);

        /// <summary>
        /// Invokes one controlled operation. A sync operation returns its value
        /// (or throws); an async one returns a Task&lt;object?&gt;. `apply`, when
        /// given, turns the outcome value into the caller's own type while the
        /// outcome is applied, so a value that cannot be converted is the
        /// "controlled outcome could not be applied" path.
        /// </summary>
        public object? Invoke(string id, string operationName, JsArray args, Bound bound, Func<object?, object?>? apply)
        {
            lock (sync)
            {
                string argumentDigest;
                try { argumentDigest = Json.Digest(args); }
                catch (ControlException)
                {
                    unexpected.Add(Entry(bound, id, operationName).Set("error", "arguments not canonical JSON"));
                    Notify();
                    throw new ControlException($"Controlled operation arguments are not canonical JSON: {id}.{operationName}.");
                }
                ports.TryGetValue(id, out var port);
                var operation = port?.Get("operations") is JsObject operations && operations.Has(operationName) ? operations.Get(operationName) as JsObject : null;
                if (port == null || operation == null || operationName.Length == 0)
                {
                    unexpected.Add(Entry(bound, id, operationName).Set("kind", port?.Get("kind") as string ?? "unknown").Set("argumentDigest", argumentDigest).Set("argumentShape", Json.Shape(args, 0)).Set("error", "operation not declared"));
                    Notify();
                    throw new ControlException($"Unexpected controlled operation: {id}.{(operationName.Length == 0 ? "<root>" : operationName)}");
                }
                var sync = operation.Get("mode") as string == "sync";
                var key = id + "\0" + operationName;
                attempts.TryGetValue(key, out var used);
                var attempt = used + 1;
                attempts[key] = attempt;
                var outcomes = operation.Get("outcomes") as JsArray;
                var outcome = outcomes != null && attempt - 1 < outcomes.Count ? outcomes[attempt - 1] as JsObject : null;
                object? calibration = null;
                var replay = operation.Get("replay");
                if (Json.Truthy(replay))
                {
                    try
                    {
                        var replayObject = replay as JsObject ?? throw new ControlException("calibrated replay failed");
                        if (Json.ParseDate(replayObject.Get("validUntil")) <= now()) throw new ControlException("calibrated replay expired");
                        var entries = (replayObject.Get("tape") as JsObject)?.Get("entries") as JsArray ?? throw new ControlException("calibrated replay failed");
                        var matches = new List<JsObject>();
                        foreach (var entry in entries) if (entry is JsObject candidate && candidate.Get("inputDigest") is string input && input == argumentDigest) matches.Add(candidate);
                        if (matches.Count == 0) throw new ControlException("no exact calibrated replay input");
                        var first = Json.Canonical(matches[0].Get("outcome"));
                        foreach (var match in matches) if (Json.Canonical(match.Get("outcome")) != first) throw new ControlException("calibrated replay is ambiguous");
                        var recorded = matches[0].Get("outcome") as JsObject ?? throw new ControlException("calibrated replay failed");
                        outcome = recorded.Get("kind") as string == "return"
                            ? new JsObject().Set("kind", "return").Set("value", Json.Clone(recorded.Get("value"))).Set("committed", true).Set("ticks", 0.0)
                            : new JsObject().Set("kind", "throw").Set("error", recorded.Get("value") is string text ? text : Json.Stringify(recorded.Get("value")) ?? "undefined").Set("ambiguity", "clear-failure").Set("ticks", 0.0);
                        calibration = new JsObject().Set("profileId", Json.Clone((replayObject.Get("tape") as JsObject)?.Get("profileId"))).Set("receiptDigest", Json.Clone(replayObject.Get("receiptDigest")))
                            .Set("inputDigest", argumentDigest).Set("validUntil", Json.Clone(replayObject.Get("validUntil")));
                    }
                    catch (ControlException cause)
                    {
                        unexpected.Add(Entry(bound, id, operationName).Set("kind", port.Get("kind")).Set("attempt", (double)attempt).Set("argumentDigest", argumentDigest).Set("argumentShape", Json.Shape(args, 0)).Set("error", cause.Message));
                        Notify();
                        var failure = new ControlException($"Calibrated boundary {id}.{operationName} blocked: {cause.Message}.");
                        if (sync) throw failure;
                        return Task.FromException<object?>(failure);
                    }
                }
                if (outcome == null)
                {
                    unexpected.Add(Entry(bound, id, operationName).Set("kind", port.Get("kind")).Set("attempt", (double)attempt).Set("argumentDigest", argumentDigest).Set("argumentShape", Json.Shape(args, 0)).Set("error", "control plan exhausted"));
                    Notify();
                    var failure = new ControlException($"Control plan exhausted for {id}.{operationName}.");
                    if (sync) throw failure;
                    return Task.FromException<object?>(failure);
                }
                JsObject? deferred = outcome.Get("kind") as string == "defer" ? outcome : null;
                if (deferred != null)
                {
                    var inner = deferred.Get("outcome") as JsObject;
                    var innerKind = inner?.Get("kind") as string;
                    if (sync || temporal == null || !(deferred.Get("gate") is string) || inner == null || (innerKind != "return" && innerKind != "throw"))
                        throw new ControlException("Deferred control requires the owned temporal runtime");
                    outcome = inner;
                }
                var kind = outcome.Get("kind") as string;
                var ambiguity = outcome.Get("ambiguity");
                object? committed = kind == "return" ? Json.Clone(outcome.Get("committed")) : kind == "throw" ? (object)(ambiguity as string == "commit-with-response-lost") : kind == "state" ? (object)(outcome.Get("action") as string != "get") : true;
                var @event = new JsObject().Set("callSequence", (double)Next()).Set("completionSequence", null).Set("stageId", bound.StageId).Set("causes", Json.Clone(bound.Causes))
                    .Set("controlId", id).Set("kind", port.Get("kind")).Set("operation", operationName).Set("attempt", (double)attempt).Set("argumentDigest", argumentDigest).Set("argumentShape", Json.Shape(args, 0))
                    .Set("outcome", kind).Set("ambiguity", ambiguity is JsUndefined || ambiguity == null ? null : Json.Clone(ambiguity)).Set("committed", committed)
                    .Set("value", kind == "return" ? Json.Clone(outcome.Get("value")) : null).Set("error", kind == "throw" ? outcome.Get("error") : null).Set("calibration", calibration);
                if (deferred != null) @event.Set("deferredGate", deferred.Get("gate"));
                events.Add(@event);
                Notify();
                var applied = outcome;
                Func<object?> complete = () =>
                {
                    lock (this.sync)
                    {
                        try { return Apply(applied, @event, id, operationName, args, bound, apply); }
                        catch (Exception cause)
                        {
                            if (applied.Get("kind") as string != "throw")
                                unexpected.Add(Entry(bound, id, operationName).Set("kind", port.Get("kind")).Set("attempt", (double)attempt).Set("argumentDigest", argumentDigest).Set("error", "controlled outcome could not be applied"));
                            if (cause is ControlException) throw;
                            throw new ControlException(cause.Message);
                        }
                        finally { Notify(); }
                    }
                };
                if (sync) return complete();
                var ticks = applied.Get("ticks") is double count ? count : 0;
                return RunAsync(deferred?.Get("gate") as string, ticks, complete);
            }
        }

        private async Task<object?> RunAsync(string? gate, double ticks, Func<object?> complete)
        {
            if (gate != null) { var gates = temporal!; await new ControlAwaitable(continuation => gates.OnRelease(gate, continuation)); }
            for (var tick = 0; tick < ticks; tick += 1) await new ControlAwaitable(turns.OnTurn);
            return complete();
        }

        private object? Apply(JsObject outcome, JsObject @event, string id, string operationName, JsArray args, Bound bound, Func<object?, object?>? apply)
        {
            @event.Set("completionSequence", (double)Next());
            var kind = outcome.Get("kind") as string;
            if (kind == "throw") throw new ControlException(outcome.Get("error") is string message ? message : Json.Stringify(outcome.Get("error")) ?? "undefined");
            object? result;
            if (kind == "state")
            {
                if (!states.TryGetValue(id, out var state)) states[id] = state = new Dictionary<string, object?>(StringComparer.Ordinal);
                var key = Json.Stringify(ResolveExpression(outcome.Get("key"), args));
                if (key == null || key.Length > 8192) throw new ControlException($"Controlled state key is invalid for {id}.{operationName}.");
                var action = outcome.Get("action") as string;
                if (action == "put")
                {
                    var value = ResolveExpression(outcome.Get("value"), args);
                    state[key] = Json.Clone(value);
                    @event.Set("value", Json.Clone(value));
                    result = Json.Clone(value);
                }
                else if (action == "get")
                {
                    var value = state.TryGetValue(key, out var stored) ? Json.Clone(stored) : null;
                    @event.Set("value", Json.Clone(value));
                    result = value;
                }
                else
                {
                    var existed = state.Remove(key);
                    @event.Set("value", existed);
                    result = existed;
                }
            }
            else if (kind == "queue")
            {
                if (!queues.TryGetValue(id, out var channels)) queues[id] = channels = new Dictionary<string, Queue<object?>>(StringComparer.Ordinal);
                var channel = Json.Stringify(ResolveExpression(outcome.Get("channel"), args));
                if (channel == null || channel.Length > 8192) throw new ControlException($"Controlled queue channel is invalid for {id}.{operationName}.");
                if (!channels.TryGetValue(channel, out var messages)) channels[channel] = messages = new Queue<object?>();
                if (outcome.Get("action") as string == "publish")
                {
                    var value = ResolveExpression(outcome.Get("value"), args);
                    var copies = outcome.Get("copies") is double number ? number : 0;
                    for (var copy = 0; copy < copies; copy += 1) messages.Enqueue(Json.Clone(value));
                    @event.Set("value", Json.Clone(value));
                    result = Json.Clone(value);
                }
                else
                {
                    var value = messages.Count > 0 ? messages.Dequeue() : null;
                    @event.Set("value", Json.Clone(value));
                    result = Json.Clone(value);
                }
            }
            else result = HydrateValue(Json.Clone(outcome.Get("value")), bound);
            return apply == null ? result : apply(result);
        }

        private object? HydrateValue(object? value, Bound bound)
        {
            if (value is JsArray array)
            {
                var copy = new JsArray();
                foreach (var item in array) copy.Add(HydrateValue(item, bound));
                return copy;
            }
            if (value is JsObject record)
            {
                if (record.Count == 1 && record.Get("$control") is string port)
                {
                    if (!ports.ContainsKey(port)) throw new ControlException($"Unknown controlled port: {port}");
                    return new ControlReference(this, port, new string[0], bound);
                }
                var copy = new JsObject();
                foreach (var entry in record.Entries()) copy.Set(entry.Key, HydrateValue(entry.Value, bound));
                return copy;
            }
            return value;
        }

        private static object? ResolveExpression(object? value, JsArray args)
        {
            if (value is JsArray array)
            {
                var copy = new JsArray();
                foreach (var item in array) copy.Add(ResolveExpression(item, args));
                return copy;
            }
            if (value is JsObject record)
            {
                var only = true;
                foreach (var key in record.Keys) if (key != "$arg" && key != "path") only = false;
                if (record.Get("$arg") is double index && Math.Floor(index) == index && !double.IsInfinity(index) && only)
                {
                    object? selected = index >= 0 && index < args.Count ? args[(int)index] : JsUndefined.Value;
                    var path = record.Get("path");
                    if (path is JsArray parts)
                        foreach (var part in parts)
                        {
                            if (!Json.HasProperty(selected, part)) throw new ControlException("Controlled state argument reference is invalid.");
                            selected = Json.Property(selected, part);
                        }
                    else if (!(path is JsUndefined) && path != null) throw new ControlException("Controlled state argument reference is invalid.");
                    return Json.Clone(selected);
                }
                var resolved = new JsObject();
                foreach (var entry in record.Entries()) resolved.Set(entry.Key, ResolveExpression(entry.Value, args));
                return resolved;
            }
            return value;
        }

        public JsObject Audit()
        {
            lock (sync)
            {
                var unused = new JsArray();
                foreach (var port in PlanPorts())
                {
                    if (!(port.Get("operations") is JsObject operations)) continue;
                    foreach (var entry in operations.Entries())
                    {
                        if (!(entry.Value is JsObject operation) || Json.Truthy(operation.Get("replay"))) continue;
                        attempts.TryGetValue(port.Get("id") + "\0" + entry.Key, out var used);
                        var count = operation.Get("outcomes") is JsArray outcomes ? outcomes.Count : 0;
                        if (used < count) unused.Add(new JsObject().Set("controlId", port.Get("id")).Set("operation", entry.Key).Set("remainingOutcomes", (double)(count - used)));
                    }
                }
                var pending = new JsArray();
                foreach (var @event in events)
                    if (@event.Get("completionSequence") == null)
                        pending.Add(new JsObject().Set("controlId", @event.Get("controlId")).Set("operation", @event.Get("operation")).Set("attempt", @event.Get("attempt")).Set("stageId", @event.Get("stageId")).Set("callSequence", @event.Get("callSequence")));
                var eventList = new JsArray();
                foreach (var @event in events) eventList.Add(Json.Clone(@event));
                var unexpectedList = new JsArray();
                foreach (var entry in unexpected) unexpectedList.Add(Json.Clone(entry));
                return new JsObject().Set("events", eventList).Set("unused", unused).Set("unexpected", unexpectedList).Set("pending", pending);
            }
        }
    }

    /// <summary>JSON as JavaScript's JSON.parse, JSON.stringify and the reference's canonical form see it.</summary>
    public static class Json
    {
        public static bool Truthy(object? value)
            => !(value == null || value is JsUndefined || (value is bool flag && !flag) || (value is double number && (number == 0 || double.IsNaN(number))) || (value is string text && text.Length == 0));

        public static double ParseDate(object? value)
        {
            if (value is string text && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var parsed))
                return parsed.ToUnixTimeMilliseconds();
            return double.NaN;
        }

        public static bool HasProperty(object? target, object? part)
        {
            if (target is JsObject record) return record.Has(PropertyKey(part));
            if (target is JsArray array)
            {
                var key = PropertyKey(part);
                return key == "length" || (int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out var index) && index.ToString(CultureInfo.InvariantCulture) == key && index < array.Count);
            }
            return false;
        }

        public static object? Property(object? target, object? part)
        {
            var key = PropertyKey(part);
            if (target is JsObject record) return record.Get(key);
            if (target is JsArray array)
            {
                if (key == "length") return (double)array.Count;
                return int.TryParse(key, NumberStyles.None, CultureInfo.InvariantCulture, out var index) && index.ToString(CultureInfo.InvariantCulture) == key && index < array.Count ? array[index] : JsUndefined.Value;
            }
            return JsUndefined.Value;
        }

        private static string PropertyKey(object? part) => part is double number ? Number(number) : part is string text ? text : Stringify(part) ?? "undefined";

        public static object? Clone(object? value)
        {
            if (value is JsArray array)
            {
                var copy = new JsArray();
                foreach (var item in array) copy.Add(Clone(item));
                return copy;
            }
            if (value is JsObject record)
            {
                var copy = new JsObject();
                foreach (var entry in record.Entries()) copy.Set(entry.Key, Clone(entry.Value));
                return copy;
            }
            return value;
        }

        public static string Digest(object? value)
        {
            var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(Canonical(value)));
            var text = new StringBuilder(64);
            foreach (var b in bytes) text.Append(b.ToString("x2", CultureInfo.InvariantCulture));
            return text.ToString();
        }

        /// <summary>The canonical JSON of a JSON value: keys sorted by UTF-16 code units. Throws ControlException otherwise.</summary>
        public static string Canonical(object? value)
        {
            var seen = new HashSet<object>(ReferenceEqualityComparer.Instance);
            var encoded = Stringify(Visit(value, seen));
            if (encoded == null) throw new ControlException("replay input is not canonical JSON");
            return encoded;
        }

        private static object? Visit(object? item, HashSet<object> seen)
        {
            if (item == null || item is string || item is bool) return item;
            if (item is double number && !double.IsNaN(number) && !double.IsInfinity(number)) return item;
            if (item is JsArray array)
            {
                if (!seen.Add(array)) throw new ControlException("replay input contains a cycle");
                var result = new JsArray();
                foreach (var element in array) result.Add(Visit(element, seen));
                seen.Remove(array);
                return result;
            }
            if (item is JsObject record)
            {
                if (!seen.Add(record)) throw new ControlException("replay input contains a cycle");
                var keys = new List<string>(record.Keys);
                keys.Sort(string.CompareOrdinal);
                var result = new JsObject();
                foreach (var key in keys) result.Set(key, Visit(record.Get(key), seen));
                seen.Remove(record);
                return result;
            }
            throw new ControlException("replay input is not canonical JSON");
        }

        public static object Shape(object? value, int depth)
        {
            if (depth >= 8) return "depth-limit";
            if (value == null) return "null";
            if (value is JsArray array)
            {
                var items = new JsArray();
                foreach (var item in array) items.Add(Shape(item, depth + 1));
                return new JsObject().Set("type", "array").Set("length", (double)array.Count).Set("items", items);
            }
            if (value is JsObject record)
            {
                var keys = new List<string>(record.Keys);
                keys.Sort(string.CompareOrdinal);
                var fields = new JsArray();
                foreach (var key in keys) fields.Add(new JsObject().Set("name", key).Set("shape", Shape(record.Get(key), depth + 1)));
                return new JsObject().Set("type", "object").Set("fields", fields);
            }
            if (value is string text) return new JsObject().Set("type", "string").Set("length", (double)text.Length);
            if (value is double number) return double.IsNaN(number) || double.IsInfinity(number) ? "non-finite-number" : "number";
            if (value is bool) return "boolean";
            if (value is JsUndefined) return "undefined";
            if (value is ControlReference || value is Delegate) return "function";
            if (value is System.Numerics.BigInteger) return "bigint";
            return "object";
        }

        /// <summary>JSON.stringify: null for a top-level value JSON cannot hold (undefined, a function).</summary>
        public static string? Stringify(object? value)
        {
            var builder = new StringBuilder();
            return Write(builder, value, new HashSet<object>(ReferenceEqualityComparer.Instance)) ? builder.ToString() : null;
        }

        private static bool Write(StringBuilder builder, object? value, HashSet<object> stack)
        {
            switch (value)
            {
                case null: builder.Append("null"); return true;
                case bool flag: builder.Append(flag ? "true" : "false"); return true;
                case double number: builder.Append(double.IsNaN(number) || double.IsInfinity(number) ? "null" : Number(number)); return true;
                case string text: Quote(builder, text); return true;
                case JsUndefined _: return false;
                case ControlReference _: return false;
                case Delegate _: return false;
                case System.Numerics.BigInteger _: throw new ControlException("Do not know how to serialize a BigInt");
                case JsArray array:
                    if (!stack.Add(array)) throw new ControlException("Converting circular structure to JSON");
                    builder.Append('[');
                    for (var index = 0; index < array.Count; index += 1)
                    {
                        if (index > 0) builder.Append(',');
                        if (!Write(builder, array[index], stack)) builder.Append("null");
                    }
                    builder.Append(']');
                    stack.Remove(array);
                    return true;
                case JsObject record:
                    if (!stack.Add(record)) throw new ControlException("Converting circular structure to JSON");
                    builder.Append('{');
                    var first = true;
                    foreach (var entry in record.Entries())
                    {
                        if (entry.Value is JsUndefined || entry.Value is ControlReference || entry.Value is Delegate) continue;
                        if (!first) builder.Append(',');
                        first = false;
                        Quote(builder, entry.Key);
                        builder.Append(':');
                        Write(builder, entry.Value, stack);
                    }
                    builder.Append('}');
                    stack.Remove(record);
                    return true;
                default: throw new ControlException("value is not JSON");
            }
        }

        private static void Quote(StringBuilder builder, string text)
        {
            builder.Append('"');
            for (var index = 0; index < text.Length; index += 1)
            {
                var c = text[index];
                switch (c)
                {
                    case '"': builder.Append("\\\""); break;
                    case '\\': builder.Append("\\\\"); break;
                    case '\b': builder.Append("\\b"); break;
                    case '\f': builder.Append("\\f"); break;
                    case '\n': builder.Append("\\n"); break;
                    case '\r': builder.Append("\\r"); break;
                    case '\t': builder.Append("\\t"); break;
                    default:
                        if (c < 0x20) builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else if (char.IsHighSurrogate(c) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1])) { builder.Append(c).Append(text[index + 1]); index += 1; }
                        else if (char.IsSurrogate(c)) builder.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else builder.Append(c);
                        break;
                }
            }
            builder.Append('"');
        }

        /// <summary>ECMAScript Number::toString for a finite double.</summary>
        public static string Number(double value)
        {
            if (value == 0) return "0";
            var negative = value < 0;
            // Shortest round-trip digits: "R" gives them in .NET Core 3.0 and later.
            var shortest = Math.Abs(value).ToString("R", CultureInfo.InvariantCulture);
            string mantissa = shortest, exponentText = "0";
            var e = shortest.IndexOfAny(new[] { 'E', 'e' });
            if (e >= 0) { mantissa = shortest.Substring(0, e); exponentText = shortest.Substring(e + 1); }
            var exponent = int.Parse(exponentText, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture);
            var point = mantissa.IndexOf('.');
            var digits = point >= 0 ? mantissa.Remove(point, 1) : mantissa;
            var integerDigits = point >= 0 ? point : mantissa.Length;
            var leading = 0;
            while (leading < digits.Length - 1 && digits[leading] == '0') leading += 1;
            digits = digits.Substring(leading);
            var n = integerDigits - leading + exponent;
            digits = digits.TrimEnd('0');
            if (digits.Length == 0) return "0";
            var k = digits.Length;
            string result;
            if (k <= n && n <= 21) result = digits + new string('0', n - k);
            else if (0 < n && n <= 21) result = digits.Substring(0, n) + "." + digits.Substring(n);
            else if (-6 < n && n <= 0) result = "0." + new string('0', -n) + digits;
            else
            {
                var exp = n - 1;
                var sign = exp < 0 ? "-" : "+";
                result = (k == 1 ? digits : digits.Substring(0, 1) + "." + digits.Substring(1)) + "e" + sign + Math.Abs(exp).ToString(CultureInfo.InvariantCulture);
            }
            return negative ? "-" + result : result;
        }

        /// <summary>JSON.parse into the JavaScript value model (later duplicate keys win, in the first key's place).</summary>
        public static object? Parse(string text)
        {
            var parser = new Parser(text);
            parser.Space();
            var value = parser.Value();
            parser.Space();
            if (parser.Position != text.Length) throw new FormatException("Unexpected text after JSON value");
            return value;
        }

        private sealed class Parser
        {
            private readonly string text;
            public int Position;
            public Parser(string text) { this.text = text; }
            public void Space() { while (Position < text.Length && (text[Position] == ' ' || text[Position] == '\t' || text[Position] == '\n' || text[Position] == '\r')) Position += 1; }
            private char Peek() => Position < text.Length ? text[Position] : '\0';
            private void Expect(char c) { if (Peek() != c) throw new FormatException($"Expected '{c}' at {Position}"); Position += 1; }
            public object? Value()
            {
                var c = Peek();
                if (c == '{')
                {
                    Position += 1;
                    var record = new JsObject();
                    Space();
                    if (Peek() == '}') { Position += 1; return record; }
                    while (true)
                    {
                        Space();
                        var key = String();
                        Space();
                        Expect(':');
                        Space();
                        record.Set(key, Value());
                        Space();
                        if (Peek() == ',') { Position += 1; continue; }
                        Expect('}');
                        return record;
                    }
                }
                if (c == '[')
                {
                    Position += 1;
                    var array = new JsArray();
                    Space();
                    if (Peek() == ']') { Position += 1; return array; }
                    while (true)
                    {
                        Space();
                        array.Add(Value());
                        Space();
                        if (Peek() == ',') { Position += 1; continue; }
                        Expect(']');
                        return array;
                    }
                }
                if (c == '"') return String();
                if (Literal("true")) return true;
                if (Literal("false")) return false;
                if (Literal("null")) return null;
                var start = Position;
                if (Peek() == '-') Position += 1;
                while (Position < text.Length && "0123456789+-.eE".IndexOf(text[Position]) >= 0) Position += 1;
                if (start == Position) throw new FormatException($"Unexpected character at {Position}");
                return double.Parse(text.Substring(start, Position - start), NumberStyles.Float, CultureInfo.InvariantCulture);
            }
            private bool Literal(string word)
            {
                if (string.CompareOrdinal(text, Position, word, 0, word.Length) != 0) return false;
                Position += word.Length;
                return true;
            }
            private string String()
            {
                Expect('"');
                var builder = new StringBuilder();
                while (true)
                {
                    if (Position >= text.Length) throw new FormatException("Unterminated string");
                    var c = text[Position++];
                    if (c == '"') return builder.ToString();
                    if (c != '\\') { builder.Append(c); continue; }
                    var escape = text[Position++];
                    switch (escape)
                    {
                        case '"': builder.Append('"'); break;
                        case '\\': builder.Append('\\'); break;
                        case '/': builder.Append('/'); break;
                        case 'b': builder.Append('\b'); break;
                        case 'f': builder.Append('\f'); break;
                        case 'n': builder.Append('\n'); break;
                        case 'r': builder.Append('\r'); break;
                        case 't': builder.Append('\t'); break;
                        case 'u': builder.Append((char)int.Parse(text.Substring(Position, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture)); Position += 4; break;
                        default: throw new FormatException("Invalid escape");
                    }
                }
            }
        }
    }
}
