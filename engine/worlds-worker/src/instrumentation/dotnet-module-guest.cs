// The .NET module guest: a startup hook (DOTNET_STARTUP_HOOKS) that installs
// the admitted module cuts of a process world and answers them from the
// control plan through the guest control runtime (dotnet-module-controls.cs).
//  - di-override: when the program builds its generic host, the hook (which
//    listens to the "Microsoft.Extensions.Hosting" DiagnosticListener the way
//    WebApplicationFactory does) replaces every registration of the cut's
//    service interface with a DispatchProxy that answers from the cut's port.
//  - call-site-redirect: the build rewrote the anchored call sites to bridges
//    (dotnet-module-rewriter.cs); a bridge call lands in Bridge.Invoke here.
// Without WORLDS_MODULE_PLAN and WORLDS_MODULE_AUDIT it installs
// nothing and every bridge calls the real method. It writes the audit file
// after every change, by atomic rename, so an abrupt exit leaves it current.
#nullable enable
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.PortableExecutable;
using System.Runtime.ExceptionServices;
using System.Runtime.Loader;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Worlds.ModuleGuest;

internal class StartupHook
{
    public static void Initialize() => Guest.Start();
}

namespace Worlds.ModuleGuest
{
    internal sealed class CutState
    {
        public string CandidateId = "";
        public string ControlId = "";
        public string Specifier = "";
        public JsObject Coordinate = new JsObject();
        public HashSet<string> Operations = new HashSet<string>(StringComparer.Ordinal);
        public string? Method;
        public bool Installed;
        public int Sites;
        public string? Refused;
        public string? Pending;
        public int Escapes;
    }

    internal sealed class SiteState
    {
        public int Site;
        public string CandidateId = "";
        public string Assembly = "";
        public int Token;
        public string Operation = "";
        public bool Instance;
        public CutState? Cut;
        public MethodBase? Target;
    }

    public static class Guest
    {
        private static readonly object Sync = new object();
        private static readonly Dictionary<int, SiteState> Sites = new Dictionary<int, SiteState>();
        private static readonly List<CutState> Cuts = new List<CutState>();
        private static ControlRuntime? runtime;
        private static string? auditPath;
        private static string planDigest = "";
        private static object? planControls;
        private static bool listening;

        internal static readonly JsonSerializerOptions Options = CreateOptions();

        private static JsonSerializerOptions CreateOptions()
        {
            var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
            options.Converters.Add(new JsonStringEnumConverter());
            return options;
        }

        public static void Start()
        {
            AssemblyLoadContext.Default.Resolving += (context, name) => name.Name == Rewriter.GuestAssembly ? typeof(Guest).Assembly : null;
            var manifest = ReadManifest();
            var planPath = Environment.GetEnvironmentVariable("WORLDS_MODULE_PLAN");
            auditPath = Environment.GetEnvironmentVariable("WORLDS_MODULE_AUDIT");
            if (string.IsNullOrEmpty(planPath) || string.IsNullOrEmpty(auditPath)) return;
            var plan = Json.Parse(File.ReadAllText(planPath)) as JsObject ?? throw new InvalidDataException("The module plan is not a JSON object");
            if (plan.Get("kind") as string != "WorldsModuleGuestPlan") throw new InvalidDataException("The module plan has the wrong kind");
            planDigest = plan.Get("planDigest") as string ?? "";
            planControls = plan.Get("controls");
            lock (Sync)
            {
                runtime = new ControlRuntime(plan.Get("controls"), new ThreadPoolTurns(), null, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                runtime.Changed += WriteAudit;
                var built = manifest?.Get("cuts") as JsArray ?? new JsArray();
                foreach (var value in plan.Get("cuts") as JsArray ?? new JsArray())
                {
                    var item = (JsObject)value!;
                    var coordinate = item.Get("coordinate") as JsObject ?? new JsObject();
                    var cut = new CutState { CandidateId = item.Get("candidateId") as string ?? "", ControlId = item.Get("controlId") as string ?? "", Coordinate = coordinate, Specifier = coordinate.Get("specifier") as string ?? "" };
                    foreach (var operation in item.Get("operations") as JsArray ?? new JsArray()) if (operation is string name) cut.Operations.Add(name);
                    Cuts.Add(cut);
                    foreach (var site in Sites.Values.Where(site => site.CandidateId == cut.CandidateId)) site.Cut = cut;
                    var entry = built.OfType<JsObject>().FirstOrDefault(candidate => candidate.Get("candidateId") as string == cut.CandidateId);
                    if (entry == null) { cut.Refused = "this image was not built with the .NET module guest for this cut"; continue; }
                    if (Identity(entry) != Identity(item)) { cut.Refused = "this image was built for a different cut with the same id"; continue; }
                    if (entry.Get("refused") is string reason) { cut.Refused = reason; continue; }
                    cut.Method = entry.Get("method") as string;
                    if (cut.Method == "di-override") { Listen(); continue; }
                    if (cut.Method != "call-site-redirect") { cut.Refused = "the build recorded no install method for this cut"; continue; }
                    var sites = (entry.Get("sites") as JsArray ?? new JsArray()).OfType<JsObject>().ToList();
                    var mismatch = sites.FirstOrDefault(site => Mode(cut, site.Get("operation") as string ?? "") != site.Get("mode") as string);
                    if (sites.Count == 0) { cut.Refused = "the build redirected no call site"; continue; }
                    if (mismatch != null) { cut.Refused = $"operation {mismatch.Get("operation")} is {mismatch.Get("mode")} in the program but {Mode(cut, mismatch.Get("operation") as string ?? "") ?? "undeclared"} in the plan"; continue; }
                    var stale = sites.Select(site => site.Get("assembly") as string ?? "").Distinct().FirstOrDefault(name => Mvid(name) != (manifest!.Get("assemblies") as JsObject)?.Get(name) as string);
                    if (stale != null) { cut.Refused = $"the assembly {stale} is not the one the build rewrote"; continue; }
                    cut.Installed = true;
                    cut.Sites = sites.Count;
                }
                WriteAudit();
            }
            AppDomain.CurrentDomain.ProcessExit += (sender, args) =>
            {
                lock (Sync)
                {
                    foreach (var cut in Cuts.Where(cut => cut.Method == "di-override" && !cut.Installed && cut.Refused == null))
                        cut.Refused = cut.Pending ?? "the program never built a generic host, so the registered service was never replaced";
                    WriteAudit();
                }
            };
        }

        private static JsObject? ReadManifest()
        {
            var path = Path.Combine(AppContext.BaseDirectory, Rewriter.ManifestName);
            if (!File.Exists(path)) return null;
            var manifest = Json.Parse(File.ReadAllText(path)) as JsObject;
            foreach (var cut in (manifest?.Get("cuts") as JsArray ?? new JsArray()).OfType<JsObject>())
                foreach (var site in (cut.Get("sites") as JsArray ?? new JsArray()).OfType<JsObject>())
                {
                    var id = (int)(double)site.Get("site")!;
                    Sites[id] = new SiteState { Site = id, CandidateId = cut.Get("candidateId") as string ?? "", Assembly = site.Get("assembly") as string ?? "", Token = (int)(double)site.Get("token")!, Operation = site.Get("operation") as string ?? "", Instance = site.Get("instance") is bool instance && instance };
                }
            return manifest;
        }

        private static string Identity(JsObject cut)
        {
            var anchors = new JsArray();
            foreach (var anchor in (cut.Get("anchors") as JsArray ?? new JsArray()).OfType<JsObject>())
                anchors.Add(new JsObject().Set("path", anchor.Get("path")).Set("startLine", anchor.Get("startLine")).Set("endLine", anchor.Get("endLine")));
            return Json.Canonical(new JsObject().Set("coordinate", cut.Get("coordinate")).Set("operations", cut.Get("operations")).Set("anchors", anchors));
        }

        private static string? Mvid(string assembly)
        {
            try
            {
                using var reader = new PEReader(File.OpenRead(Path.Combine(AppContext.BaseDirectory, assembly + ".dll")));
                var metadata = System.Reflection.Metadata.PEReaderExtensions.GetMetadataReader(reader);
                return metadata.GetGuid(metadata.GetModuleDefinition().Mvid).ToString("D");
            }
            catch (Exception) { return null; }
        }

        /// <summary>The mode the plan declares for one of a cut's operations.</summary>
        internal static string? Mode(CutState cut, string operation)
        {
            var ports = (planControls as JsObject)?.Get("ports") as JsArray;
            var port = ports?.OfType<JsObject>().FirstOrDefault(item => item.Get("id") as string == cut.ControlId);
            return ((port?.Get("operations") as JsObject)?.Get(operation) as JsObject)?.Get("mode") as string;
        }

        private static void Listen()
        {
            if (listening) return;
            listening = true;
            DiagnosticListener.AllListeners.Subscribe(new HostingListeners());
        }

        internal static void HostBuilding(object builder)
        {
            lock (Sync)
            {
                var pending = Cuts.Where(cut => cut.Method == "di-override" && cut.Refused == null).ToList();
                if (pending.Count == 0) return;
                try { DependencyInjection.Install(builder, pending); }
                catch (Exception error)
                {
                    foreach (var cut in pending.Where(cut => !cut.Installed)) cut.Refused = Bounded($"the registered service could not be replaced: {error.GetType().Name}: {error.Message}");
                }
                WriteAudit();
            }
        }

        internal static void Installed(CutState cut, int sites)
        {
            lock (Sync)
            {
                cut.Installed = true;
                cut.Sites += sites;
                WriteAudit();
            }
        }

        private static string Bounded(string text) => text.Length > 500 ? text.Substring(0, 500) : text;

        private static void WriteAudit()
        {
            lock (Sync)
            {
                if (runtime == null || auditPath == null) return;
                var installed = new JsArray();
                var refused = new JsArray();
                var escapes = new JsArray();
                foreach (var cut in Cuts)
                {
                    if (cut.Refused != null) refused.Add(new JsObject().Set("candidateId", cut.CandidateId).Set("reason", Bounded(cut.Refused)));
                    else if (cut.Installed && cut.Sites > 0) installed.Add(new JsObject().Set("candidateId", cut.CandidateId).Set("sites", (double)cut.Sites).Set("method", cut.Method));
                    // A registration not replaced yet is not installed: should the program end here, the cut is refused.
                    else refused.Add(new JsObject().Set("candidateId", cut.CandidateId).Set("reason", Bounded(cut.Pending ?? "the program has not built a generic host yet, so the registered service is not replaced")));
                    if (cut.Escapes > 0) escapes.Add(new JsObject().Set("coordinate", Json.Clone(cut.Coordinate)).Set("attempts", (double)cut.Escapes));
                }
                var audit = new JsObject().Set("kind", "WorldsModuleGuestAudit").Set("version", 1.0).Set("planDigest", planDigest)
                    .Set("guest", new JsObject().Set("language", "dotnet").Set("mechanism", "startup-hook").Set("runtime", "dotnet-" + Environment.Version))
                    .Set("installed", installed).Set("refused", refused).Set("audit", runtime.Audit()).Set("escapes", escapes);
                var temporary = auditPath + ".tmp-" + Environment.ProcessId;
                File.WriteAllText(temporary, Json.Stringify(audit));
                File.Move(temporary, auditPath, true);
            }
        }

        /// <summary>A redirected call site: answer it from the cut's port, or call the real method when its cut is not installed.</summary>
        internal static object? Redirected(int site, object?[] args)
        {
            SiteState state;
            lock (Sync)
            {
                if (!Sites.TryGetValue(site, out state!)) throw new InvalidOperationException($"Redirected call site {site} is not in the module rewrite manifest");
                state.Target ??= System.Reflection.Assembly.Load(new AssemblyName(state.Assembly)).ManifestModule.ResolveMethod(state.Token);
                // A cut of this world that is not installed lets the call reach the real method: an escape.
                if (runtime != null && state.Cut != null && !state.Cut.Installed) { state.Cut.Escapes += 1; WriteAudit(); }
            }
            if (state.Cut == null || !state.Cut.Installed || runtime == null)
            {
                try { return state.Target!.Invoke(state.Instance ? args[0] : null, state.Instance ? args.Skip(1).ToArray() : args); }
                catch (TargetInvocationException error) when (error.InnerException != null) { ExceptionDispatchInfo.Capture(error.InnerException).Throw(); throw; }
            }
            return Call(state.Cut, state.Operation, (MethodInfo)state.Target!, state.Instance ? args.Skip(1).ToArray() : args);
        }

        internal static string TypeName(Type type) => (type.FullName ?? type.Name).Replace('+', '.');

        /// <summary>One controlled call: the arguments as JSON, the outcome converted to the method's declared return type.</summary>
        internal static object? Call(CutState cut, string operation, MethodInfo method, object?[] args)
        {
            var parameters = method.GetParameters();
            var values = new JsArray();
            for (var index = 0; index < args.Length; index += 1)
            {
                var type = index < parameters.Length ? parameters[index].ParameterType : typeof(object);
                if (type == typeof(CancellationToken)) continue;
                values.Add(ToJson(args[index]));
            }
            var (async, resultType) = Shape(method.ReturnType);
            Func<object?, object?> apply = value => resultType == typeof(void) ? null : FromJson(value, resultType);
            var result = runtime!.Invoke(cut.ControlId, operation, values, new Bound("execute", new JsArray()), apply);
            if (!async) return result;
            return Awaitable(method.ReturnType, resultType, (Task<object?>)result!);
        }

        /// <summary>Whether a return type is awaitable (Task, Task&lt;T&gt;, ValueTask, ValueTask&lt;T&gt;) and the type of its result.</summary>
        internal static (bool Async, Type Result) Shape(Type type)
        {
            if (type == typeof(Task) || type == typeof(ValueTask)) return (true, typeof(void));
            if (type.IsGenericType && (type.GetGenericTypeDefinition() == typeof(Task<>) || type.GetGenericTypeDefinition() == typeof(ValueTask<>))) return (true, type.GetGenericArguments()[0]);
            return (false, type);
        }

        private static object? ToJson(object? value)
        {
            if (value == null) return null;
            try { return Json.Parse(JsonSerializer.Serialize(value, value.GetType(), Options)); }
            catch (Exception) { return JsUndefined.Value; }
        }

        private static object? FromJson(object? value, Type type)
        {
            var text = Json.Stringify(value) ?? throw new ControlException($"The controlled outcome is not a JSON value a {type.Name} can be made from.");
            return JsonSerializer.Deserialize(text, type, Options);
        }

        private static object Awaitable(Type returnType, Type resultType, Task<object?> task)
        {
            if (returnType == typeof(Task)) return Completion(task);
            if (returnType == typeof(ValueTask)) return new ValueTask(Completion(task));
            var helper = typeof(Guest).GetMethod(returnType.GetGenericTypeDefinition() == typeof(Task<>) ? nameof(AsTask) : nameof(AsValueTask), BindingFlags.NonPublic | BindingFlags.Static)!;
            return helper.MakeGenericMethod(resultType).Invoke(null, new object[] { task })!;
        }

        private static async Task Completion(Task<object?> task) => await task.ConfigureAwait(false);
        private static async Task<T> AsTask<T>(Task<object?> task) => (T)(await task.ConfigureAwait(false))!;
        private static ValueTask<T> AsValueTask<T>(Task<object?> task) => new ValueTask<T>(AsTask<T>(task));
    }

    /// <summary>The target of every rewritten call site.</summary>
    public static class Bridge
    {
        public static object? Invoke(int site, object?[] args) => Guest.Redirected(site, args);
    }

    /// <summary>Answers every call on a replaced service interface from the cut's port.</summary>
    public class ControlProxy : DispatchProxy
    {
        internal CutState? Cut;
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => Guest.Call(Cut!, targetMethod!.Name, targetMethod, args ?? new object?[0]);
    }

    internal sealed class HostingListeners : IObserver<DiagnosticListener>
    {
        public void OnNext(DiagnosticListener listener) { if (listener.Name == "Microsoft.Extensions.Hosting") listener.Subscribe(new HostingEvents()); }
        public void OnCompleted() { }
        public void OnError(Exception error) { }
    }

    internal sealed class HostingEvents : IObserver<KeyValuePair<string, object?>>
    {
        public void OnNext(KeyValuePair<string, object?> value) { if (value.Key == "HostBuilding" && value.Value != null) Guest.HostBuilding(value.Value); }
        public void OnCompleted() { }
        public void OnError(Exception error) { }
    }

    /// <summary>The only code that touches Microsoft.Extensions types; it runs only when the program builds a host.</summary>
    internal static class DependencyInjection
    {
        public static void Install(object builder, List<CutState> cuts)
        {
            if (builder.GetType().GetProperty("Services")?.GetValue(builder) is IServiceCollection services) Replace(services, cuts);
            else if (builder is IHostBuilder host) host.ConfigureServices((context, collection) => Replace(collection, cuts));
            else throw new InvalidOperationException($"the host builder {builder.GetType().FullName} exposes no service collection");
        }

        private static void Replace(IServiceCollection services, List<CutState> cuts)
        {
            foreach (var cut in cuts.Where(cut => cut.Refused == null))
            {
                var matches = new List<int>();
                for (var index = 0; index < services.Count; index += 1)
                {
                    var descriptor = services[index];
                    var keyed = descriptor.GetType().GetProperty("IsKeyedService")?.GetValue(descriptor) is bool flag && flag;
                    if (!keyed && Guest.TypeName(descriptor.ServiceType) == cut.Specifier) matches.Add(index);
                }
                if (matches.Count == 0) { cut.Pending = $"the host's service collection registers no {cut.Specifier}"; continue; }
                var serviceType = services[matches[0]].ServiceType;
                var refusal = Check(serviceType, cut);
                if (refusal != null) { cut.Refused = refusal; continue; }
                var create = typeof(DispatchProxy).GetMethods().First(method => method.Name == nameof(DispatchProxy.Create) && method.IsGenericMethodDefinition).MakeGenericMethod(serviceType, typeof(ControlProxy));
                var proxy = create.Invoke(null, null)!;
                ((ControlProxy)proxy).Cut = cut;
                foreach (var index in matches) services[index] = ServiceDescriptor.Describe(serviceType, provider => proxy, services[index].Lifetime);
                Guest.Installed(cut, matches.Count);
            }
        }

        private static string? Check(Type serviceType, CutState cut)
        {
            if (!serviceType.IsInterface) return $"{cut.Specifier} is registered as a class; only a service interface can be replaced";
            if (serviceType.ContainsGenericParameters) return $"{cut.Specifier} is an open generic service";
            var methods = serviceType.GetMethods().Concat(serviceType.GetInterfaces().SelectMany(item => item.GetMethods())).ToList();
            foreach (var operation in cut.Operations.OrderBy(item => item, StringComparer.Ordinal))
            {
                var named = methods.Where(method => method.Name == operation).ToList();
                if (named.Count == 0) return $"{cut.Specifier} has no method {operation}";
                var planned = Guest.Mode(cut, operation);
                foreach (var method in named)
                {
                    var mode = Guest.Shape(method.ReturnType).Async ? "async" : "sync";
                    if (mode != planned) return $"operation {operation} is {mode} in the program but {planned ?? "undeclared"} in the plan";
                    if (method.GetParameters().Any(parameter => parameter.ParameterType.IsByRef)) return $"operation {operation} takes a ref, out or in parameter";
                }
            }
            return null;
        }
    }
}
