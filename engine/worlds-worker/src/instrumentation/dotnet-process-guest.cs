// Redirects admitted application Guid.NewGuid calls. Framework diagnostics keep
// their own entropy; scheduling a tracing thread cannot advance this stream.
#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Linq;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Security.Cryptography;
using System.Reflection.PortableExecutable;
using System.Runtime.Loader;
using System.Threading;
using Worlds.ModuleGuest;

internal static class StartupHook
{
    public static void Initialize() => Worlds.ProcessGuest.Bridge.Start();
}

namespace Worlds.ProcessGuest
{
    public static class Program
    {
        public const string AssemblyName = "Worlds.ProcessGuest";
        public const string ManifestName = "dotnet-process-rewrite.json";
        public static int Main(string[] args)
        {
            if (args.Length != 3 || args[0] != "rewrite") throw new InvalidDataException("Expected rewrite, cuts and assembly directory");
            var cuts = Json.Parse(File.ReadAllText(args[1])) as JsArray ?? throw new InvalidDataException("Invalid process cuts");
            foreach (var cut in cuts.Cast<JsObject>())
                if ((cut.Get("coordinate") as JsObject)?.Get("specifier") as string != "System.Guid"
                    || cut.Get("operations") is not JsArray operations || operations.Count != 1 || operations[0] as string != "NewGuid")
                    throw new InvalidDataException("Only admitted Guid.NewGuid calls are rewritten");
            var modulePath = Path.Combine(args[2], Rewriter.ManifestName);
            JsObject? module = null;
            string? previousModuleDigest = null;
            if (File.Exists(modulePath))
            {
                var original = File.ReadAllBytes(modulePath);
                previousModuleDigest = Convert.ToHexString(SHA256.HashData(original)).ToLowerInvariant();
                module = Json.Parse(System.Text.Encoding.UTF8.GetString(original)) as JsObject ?? throw new InvalidDataException("Invalid module rewrite manifest");
                if (module.Get("kind") as string != "WorldsDotnetModuleRewrite" || module.Get("assemblies") is not JsObject installed)
                    throw new InvalidDataException("Wrong module rewrite manifest");
                var identities = new Dictionary<string, string>();
                foreach (var file in Directory.GetFiles(args[2], "*.dll"))
                {
                    using var stream = File.OpenRead(file);
                    using var pe = new PEReader(stream);
                    if (!pe.HasMetadata) continue;
                    var metadata = pe.GetMetadataReader();
                    identities.Add(metadata.GetString(metadata.GetAssemblyDefinition().Name), metadata.GetGuid(metadata.GetModuleDefinition().Mvid).ToString("D"));
                }
                foreach (var name in installed.Keys)
                    if (!identities.TryGetValue(name, out var actual) || actual != installed.Get(name) as string)
                        throw new InvalidDataException("An existing module rewrite identity does not match its assembly");
            }
            var manifest = Rewriter.Rewrite(cuts, args[2], AssemblyName, "Worlds.ProcessGuest", authenticateAnchors: true);
            foreach (var cut in ((JsArray)manifest.Get("cuts")!).Cast<JsObject>())
                if (cut.Get("refused") is string || cut.Get("method") as string != "call-site-redirect")
                    throw new InvalidDataException("A process GUID cut could not be installed: " + cut.Get("refused"));
            var files = new JsObject();
            var hashes = new JsObject();
            foreach (var file in Directory.GetFiles(args[2], "*.dll"))
            {
                using var stream = File.OpenRead(file);
                using var pe = new PEReader(stream);
                if (!pe.HasMetadata) continue;
                var metadata = pe.GetMetadataReader();
                var name = metadata.GetString(metadata.GetAssemblyDefinition().Name);
                files.Set(name, Path.GetFileName(file));
                hashes.Set(name, Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(file))).ToLowerInvariant());
                foreach (var cut in ((JsArray)manifest.Get("cuts")!).Cast<JsObject>())
                    foreach (var site in ((JsArray)cut.Get("sites")!).Cast<JsObject>().Where(site => site.Get("assembly") as string == name))
                    {
                        var token = checked((int)(double)site.Get("token")!);
                        var handle = MetadataTokens.EntityHandle(token);
                        if (handle.Kind != HandleKind.MemberReference) throw new InvalidDataException("GUID target is not a framework member reference");
                        var member = metadata.GetMemberReference((MemberReferenceHandle)handle);
                        if (member.Parent.Kind != HandleKind.TypeReference) throw new InvalidDataException("GUID target is not a framework type reference");
                        var owner = metadata.GetTypeReference((TypeReferenceHandle)member.Parent);
                        if (metadata.GetString(owner.Namespace) != "System" || metadata.GetString(owner.Name) != "Guid" || owner.ResolutionScope.Kind != HandleKind.AssemblyReference)
                            throw new InvalidDataException("GUID target does not resolve to System.Guid");
                        var scope = metadata.GetAssemblyReference((AssemblyReferenceHandle)owner.ResolutionScope);
                        if (!new[] {"System.Runtime", "System.Private.CoreLib", "mscorlib"}.Contains(metadata.GetString(scope.Name)))
                            throw new InvalidDataException("GUID target does not name a framework assembly");
                        var signature = metadata.GetBlobReader(member.Signature);
                        if (metadata.GetString(member.Name) != "NewGuid" || signature.ReadByte() != 0 || signature.ReadCompressedInteger() != 0
                            || signature.ReadByte() != 0x11 || signature.ReadTypeHandle() != member.Parent || signature.RemainingBytes != 0)
                            throw new InvalidDataException("GUID target signature differs from static Guid.NewGuid()");
                    }
            }
            if (module != null)
            {
                var installed = (JsObject)module.Get("assemblies")!;
                var rewritten = (JsObject)manifest.Get("assemblies")!;
                foreach (var name in rewritten.Keys)
                    if (installed.Keys.Contains(name)) installed.Set(name, rewritten.Get(name));
                File.WriteAllText(modulePath, Json.Stringify(module));
                manifest.Set("modulePreparation", new JsObject().Set("path", Rewriter.ManifestName).Set("previousDigest", previousModuleDigest)
                    .Set("digest", Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(modulePath))).ToLowerInvariant()));
            }
            manifest.Set("kind", "WorldsDotnetProcessRewrite").Set("files", files).Set("fileDigests", hashes);
            File.WriteAllText(Path.Combine(args[2], ManifestName), Json.Stringify(manifest));
            return 0;
        }
    }

    public static unsafe class Bridge
    {
        private static readonly object Sync = new object();
        private static readonly HashSet<int> Sites = new HashSet<int>();
        private static MemoryMappedFile? mapping;
        private static MemoryMappedViewAccessor? view;
        private static byte* state;
        private static ulong seed;
        private static MemoryMappedFile? guidMapping;
        private static MemoryMappedViewAccessor? guidView;
        private static byte* guidState;
        private static volatile bool started;

        public static void Start()
        {
            lock (Sync)
            {
                if (started) return;
                var root = Path.GetDirectoryName(typeof(Bridge).Assembly.Location)!;
                var manifest = Json.Parse(File.ReadAllText(Path.Combine(root, Program.ManifestName))) as JsObject ?? throw new InvalidDataException("Missing process rewrite manifest");
                if (manifest.Get("kind") as string != "WorldsDotnetProcessRewrite") throw new InvalidDataException("Wrong process rewrite manifest");
                var app = manifest.Get("applicationDirectory") as string ?? throw new InvalidDataException("Missing application directory");
                if (manifest.Get("modulePreparation") is JsObject modulePreparation)
                {
                    if (modulePreparation.Get("path") as string != Rewriter.ManifestName
                        || Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(Path.Combine(app, Rewriter.ManifestName)))).ToLowerInvariant() != modulePreparation.Get("digest") as string)
                        throw new InvalidDataException("Coordinated module manifest differs from the process preparation");
                }
                var assemblies = (JsObject)manifest.Get("assemblies")!;
                var files = (JsObject)manifest.Get("files")!;
                var hashes = (JsObject)manifest.Get("fileDigests")!;
                foreach (var name in assemblies.Keys)
                {
                    var filename = files.Get(name) as string ?? throw new InvalidDataException("Missing rewritten assembly");
                    if (Path.GetFileName(filename) != filename) throw new InvalidDataException("Invalid rewritten assembly path");
                    var bytes = File.ReadAllBytes(Path.Combine(app, filename));
                    if (Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant() != hashes.Get(name) as string)
                        throw new InvalidDataException("Rewritten assembly bytes differ from the process manifest");
                    using var input = new MemoryStream(bytes);
                    using var pe = new PEReader(input);
                    var metadata = pe.GetMetadataReader();
                    if (metadata.GetGuid(metadata.GetModuleDefinition().Mvid).ToString("D") != assemblies.Get(name) as string)
                        throw new InvalidDataException("Rewritten assembly identity differs from the process manifest");
                }
                foreach (var cut in ((JsArray)manifest.Get("cuts")!).Cast<JsObject>())
                {
                    if (cut.Get("refused") is string || cut.Get("method") as string != "call-site-redirect") throw new InvalidDataException("Uninstalled process cut");
                    foreach (var site in ((JsArray)cut.Get("sites")!).Cast<JsObject>())
                    {
                        if (site.Get("operation") as string != "NewGuid" || site.Get("instance") is not false) throw new InvalidDataException("Invalid process call site");
                        if (!Sites.Add(checked((int)(double)site.Get("site")!))) throw new InvalidDataException("Duplicate process call site");
                    }
                }
                if (Sites.Count == 0 || !uint.TryParse(Environment.GetEnvironmentVariable("WORLDS_RANDOM_SEED"), out var selectedSeed)) throw new InvalidDataException("Missing admitted random seed");
                var statePath = Environment.GetEnvironmentVariable("WORLDS_PROCESS_STATE") ?? throw new InvalidDataException("Missing process state");
                using (var input = File.OpenRead(statePath))
                {
                    var header = new byte[16];
                    if (input.Length != 136 || input.Read(header, 0, header.Length) != header.Length
                        || System.Text.Encoding.ASCII.GetString(header, 0, 8) != "PWPROC01" || BitConverter.ToUInt64(header, 8) != 1)
                        throw new InvalidDataException("Invalid process state");
                }
                mapping = MemoryMappedFile.CreateFromFile(statePath, FileMode.Open, null, 136, MemoryMappedFileAccess.ReadWrite);
                view = mapping.CreateViewAccessor(0, 136, MemoryMappedFileAccess.ReadWrite);
                view.SafeMemoryMappedViewHandle.AcquirePointer(ref state);
                var guidPath = Path.Combine(root, "dotnet-guid-state");
                if (new FileInfo(guidPath).Length != 8) throw new InvalidDataException("Invalid application GUID state");
                guidMapping = MemoryMappedFile.CreateFromFile(guidPath, FileMode.Open, null, 8, MemoryMappedFileAccess.ReadWrite);
                guidView = guidMapping.CreateViewAccessor(0, 8, MemoryMappedFileAccess.ReadWrite);
                guidView.SafeMemoryMappedViewHandle.AcquirePointer(ref guidState);
                // A distinct deterministic stream for application GUIDs, independent of
                // runtime thread creation and its diagnostics RNG initialization.
                seed = selectedSeed ^ 0x5057475549440001UL;
                AssemblyLoadContext.Default.Resolving += (context, name) => name.Name == Program.AssemblyName ? typeof(Bridge).Assembly : null;
                Interlocked.Increment(ref *(long*)(state + 96));
                started = true;
            }
        }

        public static object Invoke(int site, object?[] args)
        {
            if (!started || !Sites.Contains(site) || args.Length != 0) throw new InvalidOperationException("Unadmitted GUID call");
            var offset = unchecked((ulong)(Interlocked.Increment(ref *(long*)guidState) - 1) * 16UL);
            var bytes = new byte[16];
            for (ulong i = 0; i < 16; i++)
            {
                var at = offset + i;
                var z = unchecked(seed + (at / 8 + 1) * 0x9e3779b97f4a7c15UL);
                z = unchecked((z ^ (z >> 30)) * 0xbf58476d1ce4e5b9UL);
                z = unchecked((z ^ (z >> 27)) * 0x94d049bb133111ebUL);
                bytes[i] = (byte)((z ^ (z >> 31)) >> (int)((at % 8) * 8));
            }
            bytes[7] = (byte)((bytes[7] & 15) | 64);
            bytes[8] = (byte)((bytes[8] & 63) | 128);
            Interlocked.Increment(ref *(long*)(state + 56));
            Interlocked.Add(ref *(long*)(state + 72), 16);
            return new Guid(bytes);
        }
    }
}
