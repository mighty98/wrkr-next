// The build-time half of the .NET module guest. After `dotnet publish`, it
// reads the admitted cuts, finds each cut's anchored lines in the compiled
// assemblies through their portable PDB sequence points, and installs the cut:
//  - a cut whose anchors include a DI registration of its service type
//    (AddSingleton/AddScoped/AddTransient<IFoo, ...>, TryAdd*, or the typeof
//    forms) is a dependency-injection cut; the startup hook replaces the
//    registered service at host build time, so its call sites stay as they are;
//  - any other cut is a call-site cut: every call/callvirt at its anchored
//    lines to one of its operations on its type is redirected to a static
//    bridge method added to that assembly, which hands the call to the guest.
// Only System.Reflection.Metadata is used. The assembly gets a new metadata
// block (the old one stays in place, unused) in a new PE section, together
// with the bridge method bodies; each call instruction is patched in place
// to `call <bridge>`, so no other IL moves and the PDB still maps it.
// Whatever cannot be installed exactly is refused with a reason, never guessed.
#nullable enable
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Security.Cryptography;
using System.Text;

namespace Worlds.ModuleGuest
{
    public static class Program
    {
        /// <summary>`rewrite &lt;cuts.json&gt; &lt;app directory&gt;`: installs the cuts and writes the rewrite manifest next to the app.</summary>
        public static int Main(string[] args)
        {
            if (args.Length != 3 || args[0] != "rewrite") { Console.Error.WriteLine("usage: rewrite <cuts.json> <app directory>"); return 2; }
            var cuts = Json.Parse(File.ReadAllText(args[1])) as JsArray ?? throw new InvalidDataException("cuts must be a JSON array");
            var manifest = Rewriter.Rewrite(cuts, args[2]);
            File.WriteAllText(Path.Combine(args[2], Rewriter.ManifestName), Json.Stringify(manifest));
            foreach (var cut in (JsArray)manifest.Get("cuts")!)
            {
                var item = (JsObject)cut!;
                Console.WriteLine($"{item.Get("candidateId")}: {(item.Get("refused") is string reason ? "refused: " + reason : item.Get("method") + " (" + ((JsArray)item.Get("sites")!).Count + " sites)")}");
            }
            return 0;
        }
    }

    internal sealed class Refusal : Exception { public Refusal(string message) : base(message) { } }

    public static class Rewriter
    {
        public const string ManifestName = "worlds-module-rewrite.json";
        public const string GuestAssembly = "Worlds.ModuleGuest";
        private static readonly HashSet<string> Registrations = new HashSet<string>(StringComparer.Ordinal) { "AddSingleton", "AddScoped", "AddTransient", "TryAddSingleton", "TryAddScoped", "TryAddTransient" };
        private static readonly HashSet<string> RegistrationOwners = new HashSet<string>(StringComparer.Ordinal) { "Microsoft.Extensions.DependencyInjection.ServiceCollectionServiceExtensions", "Microsoft.Extensions.DependencyInjection.Extensions.ServiceCollectionDescriptorExtensions" };

        public static JsObject Rewrite(JsArray cuts, string directory, string guestAssembly = GuestAssembly, string bridgeNamespace = "Worlds.ModuleGuest", bool authenticateAnchors = false)
        {
            var images = new List<Image>();
            foreach (var file in Directory.GetFiles(directory, "*.dll").OrderBy(item => item, StringComparer.Ordinal))
            {
                var image = Image.Open(file);
                if (image != null) { image.BridgeAssembly = guestAssembly; image.BridgeNamespace = bridgeNamespace; images.Add(image); }
            }
            var results = new JsArray();
            var site = 0;
            foreach (var value in cuts)
            {
                var cut = (JsObject)value!;
                var result = new JsObject().Set("candidateId", cut.Get("candidateId")).Set("coordinate", Json.Clone(cut.Get("coordinate"))).Set("operations", Json.Clone(cut.Get("operations"))).Set("anchors", Json.Clone(cut.Get("anchors")));
                try
                {
                    var planned = Plan(cut, images, ref site, authenticateAnchors);
                    result.Set("method", planned.Method).Set("refused", null).Set("sites", planned.Sites);
                    foreach (var patch in planned.Patches) patch.Image.Patches.Add(patch);
                }
                catch (Refusal refusal) { result.Set("method", null).Set("refused", refusal.Message).Set("sites", new JsArray()); }
                results.Add(result);
            }
            foreach (var image in images.Where(item => item.Patches.Count > 0))
            {
                string? failure = null;
                try { image.Write(); }
                catch (Exception error) { failure = $"the assembly {image.Name} could not be rewritten: {error.Message}"; }
                if (failure == null) continue;
                foreach (var item in results)
                {
                    var record = (JsObject)item!;
                    if (record.Get("sites") is JsArray sites && sites.Any(entry => (entry as JsObject)?.Get("assembly") as string == image.Name))
                        record.Set("method", null).Set("refused", failure).Set("sites", new JsArray());
                }
            }
            var assemblies = new JsObject();
            foreach (var image in images.Where(item => item.Patches.Count > 0 && item.WrittenMvid != null)) assemblies.Set(image.Name, image.WrittenMvid);
            foreach (var image in images) image.Dispose();
            return new JsObject().Set("kind", "WorldsDotnetModuleRewrite").Set("version", 1.0).Set("assemblies", assemblies).Set("cuts", results);
        }

        private sealed class Planned
        {
            public string Method = "";
            public JsArray Sites = new JsArray();
            public List<Patch> Patches = new List<Patch>();
        }

        private static Planned Plan(JsObject cut, List<Image> images, ref int site, bool authenticateAnchors)
        {
            var coordinate = (JsObject)cut.Get("coordinate")!;
            var specifier = (string)coordinate.Get("specifier")!;
            var operations = new HashSet<string>(((JsArray)cut.Get("operations")!).Select(item => (string)item!), StringComparer.Ordinal);
            var anchors = ((JsArray)cut.Get("anchors")!).Select(item => (JsObject)item!).ToList();
            var hits = anchors.Select(anchor => Find(images, (string)anchor.Get("path")!, (int)(double)anchor.Get("startLine")!, (int)(double)anchor.Get("endLine")!, specifier, operations, authenticateAnchors ? (string)anchor.Get("sourceDigest")! : null)).ToList();
            for (var index = 0; index < anchors.Count; index += 1)
                if (hits[index] == null) throw new Refusal($"no compiled method has sequence points for {anchors[index].Get("path")} lines {anchors[index].Get("startLine")}-{anchors[index].Get("endLine")} (is a portable PDB published?)");
            var planned = new Planned();
            if (hits.Any(list => list!.Any(hit => hit.Kind == HitKind.Registration)))
            {
                for (var index = 0; index < anchors.Count; index += 1)
                    if (hits[index]!.Count == 0) throw new Refusal($"the anchored line {anchors[index].Get("path")}:{anchors[index].Get("startLine")} neither registers {specifier} nor calls it");
                planned.Method = "di-override";
                return planned;
            }
            var seen = new HashSet<(Image, int)>();
            for (var index = 0; index < anchors.Count; index += 1)
            {
                var where = $"{anchors[index].Get("path")}:{anchors[index].Get("startLine")}";
                var list = hits[index]!;
                if (list.Any(hit => hit.Kind == HitKind.Delegate)) throw new Refusal($"{where} takes {specifier} operation {list.First(hit => hit.Kind == HitKind.Delegate).Name} as a delegate value; a delegate call cannot be redirected");
                var calls = list.Where(hit => hit.Kind == HitKind.Call).ToList();
                if (calls.Count == 0) throw new Refusal($"no call to {specifier} ({string.Join(", ", operations.OrderBy(item => item, StringComparer.Ordinal))}) is compiled at {where}");
                foreach (var call in calls)
                {
                    if (!seen.Add((call.Image, call.Offset))) continue;
                    var bridge = call.Image.PlanBridge(call, images, where);
                    var id = site++;
                    planned.Patches.Add(new Patch(call.Image, call.Offset, id, bridge));
                    planned.Sites.Add(new JsObject().Set("site", (double)id).Set("assembly", call.Image.Name).Set("token", (double)call.Token).Set("operation", call.Name)
                        .Set("instance", bridge.Instance).Set("mode", bridge.Async ? "async" : "sync").Set("path", anchors[index].Get("path")).Set("line", anchors[index].Get("startLine")));
                }
            }
            planned.Method = "call-site-redirect";
            return planned;
        }

        internal enum HitKind { Call, Registration, Delegate }

        internal sealed class Hit
        {
            public Image Image = null!;
            public HitKind Kind;
            public int Offset;       // file offset of the instruction's opcode
            public int OpCode;
            public int Prefix;       // the prefix opcode right before it, or 0
            public int Token;
            public string Name = "";
        }

        /// <summary>The instructions at the anchored lines that call, register or take one of the cut's operations; null when no method maps the lines.</summary>
        private static List<Hit>? Find(List<Image> images, string path, int startLine, int endLine, string specifier, HashSet<string> operations, string? sourceDigest)
        {
            List<Hit>? hits = null;
            foreach (var image in images)
            {
                var pdb = image.Pdb;
                if (pdb == null) continue;
                var documents = new HashSet<DocumentHandle>();
                foreach (var handle in pdb.Documents)
                {
                    var name = pdb.GetString(pdb.GetDocument(handle).Name).Replace('\\', '/');
                    if (name == path || name.EndsWith("/" + path, StringComparison.Ordinal))
                    {
                        if (sourceDigest != null)
                        {
                            var document = pdb.GetDocument(handle);
                            var id = new BlobContentId(pdb.DebugMetadataHeader!.Id);
                            if (!image.PE.ReadDebugDirectory().Any(entry => entry.Type == DebugDirectoryEntryType.CodeView
                                && image.PE.ReadCodeViewDebugDirectoryData(entry).Guid == id.Guid && entry.Stamp == id.Stamp))
                                throw new Refusal($"{image.Name} portable PDB identity does not match its assembly");
                            if (pdb.GetGuid(document.HashAlgorithm) != new Guid("8829d00f-11b8-4213-878b-770e8597ac16")
                                || "sha256:" + Convert.ToHexString(pdb.GetBlobBytes(document.Hash)).ToLowerInvariant() != sourceDigest)
                                throw new Refusal($"{path} portable PDB source checksum differs from the committed anchor");
                        }
                        documents.Add(handle);
                    }
                }
                if (documents.Count == 0) continue;
                foreach (var method in image.Metadata.MethodDefinitions)
                {
                    // A prior owned rewrite appends bridge methods without
                    // source sequence points; only original rows have PDB entries.
                    if (MetadataTokens.GetRowNumber(method) > pdb.GetTableRowCount(TableIndex.MethodDebugInformation)) continue;
                    var debug = pdb.GetMethodDebugInformation(method.ToDebugInformationHandle());
                    if (debug.SequencePointsBlob.IsNil) continue;
                    var points = debug.GetSequencePoints().ToList();
                    bool Covers(SequencePoint point) => !point.IsHidden && documents.Contains(point.Document) && point.StartLine <= endLine && point.EndLine >= startLine;
                    if (!points.Any(Covers)) continue;
                    hits ??= new List<Hit>();
                    var definition = image.Metadata.GetMethodDefinition(method);
                    var instructions = image.Instructions(definition.RelativeVirtualAddress);
                    var tokens = new List<string>();
                    var registrationCalls = new List<Hit>();
                    for (var at = 0; at < instructions.Count; at += 1)
                    {
                        var instruction = instructions[at];
                        SequencePoint? current = null;
                        foreach (var point in points) { if (point.Offset <= instruction.IlOffset) current = point; else break; }
                        if (current == null || !Covers(current.Value)) continue;
                        if (instruction.OpCode == 0xD0) { tokens.Add(image.TypeName(EntityFromToken(instruction.Token)) ?? ""); continue; }
                        if (instruction.OpCode != 0x28 && instruction.OpCode != 0x6F && instruction.OpCode != 0xFE06 && instruction.OpCode != 0xFE07) continue;
                        var target = image.Target(instruction.Token);
                        if (target == null) continue;
                        var hit = new Hit { Image = image, Offset = instruction.FileOffset, OpCode = instruction.OpCode, Prefix = at > 0 && instructions[at - 1].IsPrefix ? instructions[at - 1].OpCode : 0, Token = instruction.Token, Name = target.Name };
                        if (target.Declaring == specifier && operations.Contains(target.Name))
                        {
                            hit.Kind = instruction.OpCode == 0xFE06 || instruction.OpCode == 0xFE07 ? HitKind.Delegate : HitKind.Call;
                            hits.Add(hit);
                        }
                        else if (instruction.OpCode == 0x28 && Registrations.Contains(target.Name) && RegistrationOwners.Contains(target.Declaring ?? ""))
                        {
                            hit.Kind = HitKind.Registration;
                            if (target.FirstTypeArgument == specifier) hits.Add(hit); else if (target.FirstTypeArgument == null) registrationCalls.Add(hit);
                        }
                    }
                    if (registrationCalls.Count > 0 && tokens.Count > 0 && tokens[0] == specifier) hits.AddRange(registrationCalls);
                }
            }
            return hits;
        }

        internal static EntityHandle EntityFromToken(int token) => MetadataTokens.EntityHandle(token);
    }

    internal sealed class Patch
    {
        public Patch(Image image, int offset, int site, BridgePlan bridge) { Image = image; Offset = offset; Site = site; Bridge = bridge; }
        public Image Image { get; }
        public int Offset { get; }
        public int Site { get; }
        public BridgePlan Bridge { get; }
    }

    internal sealed class BridgePlan
    {
        public bool Instance;
        public bool Async;
        public byte[] Signature = new byte[0];
        public int ParameterCount;       // including the receiver
        public TypeOperand?[] Boxes = new TypeOperand?[0];   // per parameter: the type to box, or null for a reference
        public string ReturnAction = "none";   // none | pop | unbox | cast
        public TypeOperand? Return;
    }

    /// <summary>A type an IL instruction names: a TypeDef/TypeRef token, a TypeSpec blob, or a System primitive by name.</summary>
    internal sealed class TypeOperand
    {
        public int? Token;
        public byte[]? Spec;
        public string? Primitive;
    }

    internal sealed class Target
    {
        public string Name = "";
        public string? Declaring;
        public string? FirstTypeArgument;
        public bool MethodSpec;
        public EntityHandle Parent;
        public BlobHandle Signature;
    }

    internal sealed class Instruction
    {
        public int IlOffset;
        public int FileOffset;
        public int OpCode;
        public int Token;
        public bool IsPrefix;
    }

    internal sealed class Image : IDisposable
    {
        private static readonly Dictionary<int, OpCode> OpCodesByValue = typeof(OpCodes).GetFields().Select(field => field.GetValue(null)).OfType<OpCode>().ToDictionary(code => (int)(ushort)code.Value);
        public string Path = "";
        public string Name = "";
        public string BridgeAssembly = Rewriter.GuestAssembly;
        public string BridgeNamespace = "Worlds.ModuleGuest";
        public byte[] Bytes = new byte[0];
        public PEReader PE = null!;
        public MetadataReader Metadata = null!;
        public MetadataReader? Pdb;
        private MetadataReaderProvider? pdbProvider;
        public List<Patch> Patches = new List<Patch>();
        public string? WrittenMvid;

        public static Image? Open(string path)
        {
            var bytes = File.ReadAllBytes(path);
            var pe = new PEReader(new MemoryStream(bytes));
            if (!pe.HasMetadata) { pe.Dispose(); return null; }
            var image = new Image { Path = path, Bytes = bytes, PE = pe, Metadata = pe.GetMetadataReader() };
            if (!image.Metadata.IsAssembly) { pe.Dispose(); return null; }
            image.Name = image.Metadata.GetString(image.Metadata.GetAssemblyDefinition().Name);
            if (image.Name == Rewriter.GuestAssembly) { pe.Dispose(); return null; }
            var sibling = System.IO.Path.ChangeExtension(path, ".pdb");
            try
            {
                var embedded = pe.ReadDebugDirectory().FirstOrDefault(entry => entry.Type == DebugDirectoryEntryType.EmbeddedPortablePdb);
                if (embedded.DataSize > 0) image.pdbProvider = pe.ReadEmbeddedPortablePdbDebugDirectoryData(embedded);
                else if (File.Exists(sibling)) image.pdbProvider = MetadataReaderProvider.FromPortablePdbStream(new MemoryStream(File.ReadAllBytes(sibling)));
                image.Pdb = image.pdbProvider?.GetMetadataReader();
            }
            catch (BadImageFormatException) { image.Pdb = null; }
            return image;
        }

        public void Dispose() { PE.Dispose(); pdbProvider?.Dispose(); }

        private int Offset(int rva)
        {
            foreach (var section in PE.PEHeaders.SectionHeaders)
                if (rva >= section.VirtualAddress && rva < section.VirtualAddress + Math.Max(section.VirtualSize, section.SizeOfRawData))
                    return rva - section.VirtualAddress + section.PointerToRawData;
            throw new BadImageFormatException("RVA outside every section");
        }

        public List<Instruction> Instructions(int rva)
        {
            var list = new List<Instruction>();
            if (rva == 0) return list;
            var start = Offset(rva);
            int header, size;
            if ((Bytes[start] & 3) == 2) { header = 1; size = Bytes[start] >> 2; }
            else { header = (BitConverter.ToUInt16(Bytes, start) >> 12) * 4; size = BitConverter.ToInt32(Bytes, start + 4); }
            var code = start + header;
            var at = 0;
            while (at < size)
            {
                var value = (int)Bytes[code + at];
                var length = 1;
                if (value == 0xFE) { value = 0xFE00 | Bytes[code + at + 1]; length = 2; }
                if (!OpCodesByValue.TryGetValue(value, out var opcode)) throw new BadImageFormatException($"unknown IL opcode 0x{value:x}");
                var instruction = new Instruction { IlOffset = at, FileOffset = code + at, OpCode = value, IsPrefix = opcode.OpCodeType == OpCodeType.Prefix };
                var operand = code + at + length;
                switch (opcode.OperandType)
                {
                    case OperandType.InlineNone: break;
                    case OperandType.ShortInlineBrTarget: case OperandType.ShortInlineI: case OperandType.ShortInlineVar: length += 1; break;
                    case OperandType.InlineVar: length += 2; break;
                    case OperandType.InlineI8: case OperandType.InlineR: length += 8; break;
                    case OperandType.InlineSwitch: length += 4 + 4 * BitConverter.ToInt32(Bytes, operand); break;
                    case OperandType.InlineMethod: case OperandType.InlineTok: case OperandType.InlineType: case OperandType.InlineField:
                        instruction.Token = BitConverter.ToInt32(Bytes, operand); length += 4; break;
                    default: length += 4; break;
                }
                list.Add(instruction);
                at += length;
            }
            return list;
        }

        public string? TypeName(EntityHandle handle)
        {
            switch (handle.Kind)
            {
                case HandleKind.TypeReference:
                {
                    var reference = Metadata.GetTypeReference((TypeReferenceHandle)handle);
                    var name = Metadata.GetString(reference.Name);
                    if (reference.ResolutionScope.Kind == HandleKind.TypeReference) return TypeName(reference.ResolutionScope) + "." + name;
                    var ns = Metadata.GetString(reference.Namespace);
                    return ns.Length == 0 ? name : ns + "." + name;
                }
                case HandleKind.TypeDefinition:
                {
                    var definition = Metadata.GetTypeDefinition((TypeDefinitionHandle)handle);
                    var name = Metadata.GetString(definition.Name);
                    var declaring = definition.GetDeclaringType();
                    if (!declaring.IsNil) return TypeName(declaring) + "." + name;
                    var ns = Metadata.GetString(definition.Namespace);
                    return ns.Length == 0 ? name : ns + "." + name;
                }
                case HandleKind.TypeSpecification:
                {
                    var reader = Metadata.GetBlobReader(Metadata.GetTypeSpecification((TypeSpecificationHandle)handle).Signature);
                    if (reader.ReadByte() != 0x15) return null;
                    reader.ReadByte();
                    return TypeName(reader.ReadTypeHandle());
                }
                default: return null;
            }
        }

        public Target? Target(int token)
        {
            var handle = MetadataTokens.EntityHandle(token);
            var target = new Target();
            if (handle.Kind == HandleKind.MethodSpecification)
            {
                var spec = Metadata.GetMethodSpecification((MethodSpecificationHandle)handle);
                var inner = Target(MetadataTokens.GetToken(spec.Method));
                if (inner == null) return null;
                inner.MethodSpec = true;
                var reader = Metadata.GetBlobReader(spec.Signature);
                if (reader.ReadByte() == 0x0A && reader.ReadCompressedInteger() >= 1)
                {
                    var element = reader.ReadByte();
                    if (element == 0x12 || element == 0x11) inner.FirstTypeArgument = TypeName(reader.ReadTypeHandle());
                }
                return inner;
            }
            if (handle.Kind == HandleKind.MemberReference)
            {
                var member = Metadata.GetMemberReference((MemberReferenceHandle)handle);
                if (member.GetKind() != MemberReferenceKind.Method) return null;
                target.Name = Metadata.GetString(member.Name);
                target.Parent = member.Parent;
                target.Declaring = TypeName(member.Parent);
                target.Signature = member.Signature;
                return target;
            }
            if (handle.Kind == HandleKind.MethodDefinition)
            {
                var method = Metadata.GetMethodDefinition((MethodDefinitionHandle)handle);
                target.Name = Metadata.GetString(method.Name);
                target.Parent = method.GetDeclaringType();
                target.Declaring = TypeName(target.Parent);
                target.Signature = method.Signature;
                return target;
            }
            return null;
        }

        private bool? IsValueType(EntityHandle type, List<Image> images)
        {
            if (type.Kind == HandleKind.TypeDefinition)
            {
                var definition = Metadata.GetTypeDefinition((TypeDefinitionHandle)type);
                if ((definition.Attributes & System.Reflection.TypeAttributes.Interface) != 0) return false;
                var baseName = definition.BaseType.IsNil ? null : TypeName(definition.BaseType);
                return baseName == "System.ValueType" || baseName == "System.Enum";
            }
            if (type.Kind == HandleKind.TypeReference)
            {
                var name = TypeName(type);
                foreach (var image in images)
                    foreach (var handle in image.Metadata.TypeDefinitions)
                        if (image.TypeName(handle) == name) return image.IsValueType(handle, images);
            }
            return null;
        }

        /// <summary>The bridge that replaces one call instruction, or a refusal saying why the call cannot be redirected exactly.</summary>
        public BridgePlan PlanBridge(Rewriter.Hit call, List<Image> images, string where)
        {
            if (call.Prefix != 0) throw new Refusal($"the call at {where} carries an IL prefix (constrained, tail or readonly) and cannot be redirected");
            var target = Target(call.Token)!;
            if (target.MethodSpec) throw new Refusal($"the call at {where} instantiates the generic method {target.Name}; generic methods are not redirected");
            if (target.Parent.Kind == HandleKind.TypeSpecification) throw new Refusal($"the call at {where} is on a generic type instance; generic types are not redirected");
            var reader = Metadata.GetBlobReader(target.Signature);
            var header = reader.ReadByte();
            if ((header & 0x10) != 0 || (header & 0x40) != 0 || (header & 0x0F) != 0) throw new Refusal($"the call at {where} uses a generic, explicit-this or vararg signature");
            var instance = (header & 0x20) != 0;
            var count = reader.ReadCompressedInteger();
            var signature = Metadata.GetBlobBytes(target.Signature);
            var position = reader.Offset;
            var returnType = ReadType(signature, ref position, where, true);
            var parameters = new List<(int Start, int End)>();
            for (var index = 0; index < count; index += 1) parameters.Add(ReadType(signature, ref position, where, false));
            var bridge = new BridgePlan { Instance = instance, ParameterCount = count + (instance ? 1 : 0) };
            var blob = new List<byte> { 0x00 };
            WriteCompressed(blob, bridge.ParameterCount);
            blob.AddRange(signature.Skip(returnType.Start).Take(returnType.End - returnType.Start));
            var boxes = new List<TypeOperand?>();
            if (instance)
            {
                if (call.OpCode == 0x28 && IsValueType(target.Parent, images) != false) throw new Refusal($"the call at {where} is a non-virtual call on a receiver that may be a value type; it is not redirected");
                blob.Add(0x12);
                WriteCompressed(blob, CodedTypeDefOrRef(target.Parent));
                boxes.Add(null);
            }
            foreach (var parameter in parameters)
            {
                blob.AddRange(signature.Skip(parameter.Start).Take(parameter.End - parameter.Start));
                var (operand, value) = Classify(signature, parameter.Start);
                boxes.Add(value ? operand : null);
            }
            bridge.Signature = blob.ToArray();
            bridge.Boxes = boxes.ToArray();
            var first = SkipModifiers(signature, returnType.Start);
            if (signature[first] == 0x01) bridge.ReturnAction = "pop";
            else if (signature[first] == 0x1C) bridge.ReturnAction = "none";
            else
            {
                var (operand, value) = Classify(signature, returnType.Start);
                bridge.ReturnAction = value ? "unbox" : "cast";
                bridge.Return = operand;
            }
            bridge.Async = IsAwaitable(signature, first);
            return bridge;
        }

        private bool IsAwaitable(byte[] signature, int at)
        {
            var element = signature[at];
            var position = at + 1;
            if (element == 0x15) { element = signature[position]; position += 1; }
            if (element != 0x12 && element != 0x11) return false;
            var name = TypeName(DecodeTypeDefOrRef(signature, ref position));
            return name == "System.Threading.Tasks.Task" || name == "System.Threading.Tasks.ValueTask" || name == "System.Threading.Tasks.Task`1" || name == "System.Threading.Tasks.ValueTask`1";
        }

        private static int SkipModifiers(byte[] signature, int at)
        {
            while (signature[at] == 0x1F || signature[at] == 0x20) { at += 1; DecodeCompressed(signature, ref at); }
            return at;
        }

        private static readonly Dictionary<byte, string> Primitives = new Dictionary<byte, string>
        {
            [0x02] = "Boolean", [0x03] = "Char", [0x04] = "SByte", [0x05] = "Byte", [0x06] = "Int16", [0x07] = "UInt16", [0x08] = "Int32", [0x09] = "UInt32",
            [0x0A] = "Int64", [0x0B] = "UInt64", [0x0C] = "Single", [0x0D] = "Double", [0x0E] = "String", [0x18] = "IntPtr", [0x19] = "UIntPtr", [0x1C] = "Object",
        };

        /// <summary>The type operand of a signature type and whether it is a value type.</summary>
        private static (TypeOperand Operand, bool Value) Classify(byte[] signature, int start)
        {
            var at = SkipModifiers(signature, start);
            var element = signature[at];
            var end = at;
            ReadTypeExtent(signature, ref end);
            if (element == 0x11 || element == 0x12)
            {
                var position = at + 1;
                return (new TypeOperand { Token = MetadataTokens.GetToken(DecodeTypeDefOrRef(signature, ref position)) }, element == 0x11);
            }
            if (Primitives.TryGetValue(element, out var primitive)) return (new TypeOperand { Primitive = primitive }, element != 0x0E && element != 0x1C);
            return (new TypeOperand { Spec = signature.Skip(at).Take(end - at).ToArray() }, element == 0x15 && signature[at + 1] == 0x11);
        }

        private (int Start, int End) ReadType(byte[] signature, ref int position, string where, bool isReturn)
        {
            var start = position;
            position = SkipModifiers(signature, position);
            var element = signature[position];
            if (element == 0x10) throw new Refusal($"the call at {where} passes or returns by reference (ref, out or in); it is not redirected");
            if (element == 0x16 || element == 0x0F || element == 0x1B || element == 0x41) throw new Refusal($"the call at {where} uses a pointer, typed reference or sentinel; it is not redirected");
            if (element == 0x01 && !isReturn) throw new BadImageFormatException("void parameter");
            ReadTypeExtent(signature, ref position, where);
            return (start, position);
        }

        private static void ReadTypeExtent(byte[] signature, ref int position, string? where = null)
        {
            position = SkipModifiers(signature, position);
            var element = signature[position++];
            switch (element)
            {
                case 0x01: case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08: case 0x09: case 0x0A: case 0x0B: case 0x0C: case 0x0D: case 0x0E: case 0x18: case 0x19: case 0x1C: return;
                case 0x11: case 0x12: DecodeCompressed(signature, ref position); return;
                case 0x1D: ReadTypeExtent(signature, ref position, where); return;
                case 0x14:
                {
                    ReadTypeExtent(signature, ref position, where);
                    DecodeCompressed(signature, ref position);
                    var sizes = DecodeCompressed(signature, ref position);
                    for (var index = 0; index < sizes; index += 1) DecodeCompressed(signature, ref position);
                    var bounds = DecodeCompressed(signature, ref position);
                    for (var index = 0; index < bounds; index += 1) DecodeCompressed(signature, ref position);
                    return;
                }
                case 0x15:
                {
                    position += 1;
                    DecodeCompressed(signature, ref position);
                    var arguments = DecodeCompressed(signature, ref position);
                    for (var index = 0; index < arguments; index += 1) ReadTypeExtent(signature, ref position, where);
                    return;
                }
                case 0x13: case 0x1E: throw new Refusal($"the call at {where ?? "an anchored line"} has a generic parameter type; it is not redirected");
                default: throw new Refusal($"the call at {where ?? "an anchored line"} has a signature element 0x{element:x2} the bridge cannot carry");
            }
        }

        private static int DecodeCompressed(byte[] bytes, ref int position)
        {
            var b = bytes[position];
            if ((b & 0x80) == 0) { position += 1; return b; }
            if ((b & 0xC0) == 0x80) { var value = ((b & 0x3F) << 8) | bytes[position + 1]; position += 2; return value; }
            var wide = ((b & 0x1F) << 24) | (bytes[position + 1] << 16) | (bytes[position + 2] << 8) | bytes[position + 3];
            position += 4;
            return wide;
        }

        private static EntityHandle DecodeTypeDefOrRef(byte[] signature, ref int position)
        {
            var coded = DecodeCompressed(signature, ref position);
            var row = coded >> 2;
            return (coded & 3) switch
            {
                0 => MetadataTokens.TypeDefinitionHandle(row),
                1 => MetadataTokens.TypeReferenceHandle(row),
                _ => MetadataTokens.TypeSpecificationHandle(row),
            };
        }

        private static int CodedTypeDefOrRef(EntityHandle handle)
        {
            var row = MetadataTokens.GetRowNumber(handle);
            return handle.Kind switch
            {
                HandleKind.TypeDefinition => row << 2,
                HandleKind.TypeReference => (row << 2) | 1,
                _ => (row << 2) | 2,
            };
        }

        internal static void WriteCompressed(List<byte> blob, int value)
        {
            if (value < 0x80) blob.Add((byte)value);
            else if (value < 0x4000) { blob.Add((byte)(0x80 | (value >> 8))); blob.Add((byte)value); }
            else { blob.Add((byte)(0xC0 | (value >> 24))); blob.Add((byte)(value >> 16)); blob.Add((byte)(value >> 8)); blob.Add((byte)value); }
        }

        /// <summary>Writes the rewritten assembly over the original file.</summary>
        public void Write()
        {
            var corHeader = PE.PEHeaders.CorHeader ?? throw new BadImageFormatException("no CLI header");
            if ((corHeader.Flags & CorFlags.ILOnly) == 0) throw new Refusal("it is not an IL-only assembly");
            if (corHeader.ManagedNativeHeaderDirectory.Size != 0) throw new Refusal("it is a ReadyToRun image whose precompiled code would bypass the IL");
            var bytes = (byte[])Bytes.Clone();
            var rewriter = new MetadataRewriter(this);
            var pe = new PeEditor(bytes);
            var sectionRva = pe.NextSectionRva();
            // Bridge bodies come first in the section; their RVAs are fixed before the tables are encoded.
            var section = rewriter.Build(out var metadataOffset, out var metadataSize, sectionRva);
            var output = pe.AppendSection(".pwmod", section, out var shift);
            pe.SetMetadata(sectionRva + metadataOffset, metadataSize);
            foreach (var patch in Patches)
            {
                var at = patch.Offset + shift;
                if (output[at] != 0x28 && output[at] != 0x6F) throw new BadImageFormatException("patched instruction is not a call");
                output[at] = 0x28;
                BitConverter.GetBytes(0x06000000 | rewriter.BridgeRow(patch.Site)).CopyTo(output, at + 1);
            }
            using (var check = new PEReader(new MemoryStream(output)))
            {
                var reader = check.GetMetadataReader();
                foreach (var method in reader.MethodDefinitions) { var definition = reader.GetMethodDefinition(method); if (definition.RelativeVirtualAddress != 0) check.GetMethodBody(definition.RelativeVirtualAddress); }
                foreach (var member in reader.MemberReferences) reader.GetString(reader.GetMemberReference(member).Name);
                if (reader.GetModuleDefinition().Mvid.IsNil) throw new BadImageFormatException("rewritten module has no MVID");
                WrittenMvid = reader.GetGuid(reader.GetModuleDefinition().Mvid).ToString("D");
            }
            File.WriteAllBytes(Path, output);
        }
    }

    /// <summary>Re-encodes the metadata tables with the bridge rows appended; heaps only grow, so every existing row, offset and token stays valid.</summary>
    internal sealed class MetadataRewriter
    {
        private const int U2 = 1, U4 = 2, Str = 3, Guid = 4, Blob = 5;
        private static int T(int table) => 0x100 + table;
        private static int K(int coded) => 0x200 + coded;
        private static readonly int[][] Coded =
        {
            new[] { 0x02, 0x01, 0x1B }, new[] { 0x04, 0x08, 0x17 },
            new[] { 0x06, 0x04, 0x01, 0x02, 0x08, 0x09, 0x0A, 0x00, 0x0E, 0x17, 0x14, 0x11, 0x1A, 0x1B, 0x20, 0x23, 0x26, 0x27, 0x28, 0x2A, 0x2C, 0x2B },
            new[] { 0x04, 0x08 }, new[] { 0x02, 0x06, 0x20 }, new[] { 0x02, 0x01, 0x1A, 0x06, 0x1B }, new[] { 0x14, 0x17 }, new[] { 0x06, 0x0A }, new[] { 0x04, 0x06 },
            new[] { 0x26, 0x23, 0x27 }, new[] { -1, -1, 0x06, 0x0A, -1 }, new[] { 0x00, 0x1A, 0x23, 0x01 }, new[] { 0x02, 0x06 },
        };
        private static readonly int[] CodedBits = { 2, 2, 5, 1, 2, 3, 1, 1, 1, 2, 3, 2, 1 };
        private static readonly int[][] Columns =
        {
            new[] { U2, Str, Guid, Guid, Guid }, new[] { K(11), Str, Str }, new[] { U4, Str, Str, K(0), T(0x04), T(0x06) }, new[] { T(0x04) }, new[] { U2, Str, Blob }, new[] { T(0x06) },
            new[] { U4, U2, U2, Str, Blob, T(0x08) }, new[] { T(0x08) }, new[] { U2, U2, Str }, new[] { T(0x02), K(0) }, new[] { K(5), Str, Blob }, new[] { U2, K(1), Blob },
            new[] { K(2), K(10), Blob }, new[] { K(3), Blob }, new[] { U2, K(4), Blob }, new[] { U2, U4, T(0x02) }, new[] { U4, T(0x04) }, new[] { Blob }, new[] { T(0x02), T(0x14) },
            new[] { T(0x14) }, new[] { U2, Str, K(0) }, new[] { T(0x02), T(0x17) }, new[] { T(0x17) }, new[] { U2, Str, Blob }, new[] { U2, T(0x06), K(6) }, new[] { T(0x02), K(7), K(7) },
            new[] { Str }, new[] { Blob }, new[] { U2, K(8), Str, T(0x1A) }, new[] { U4, T(0x04) }, new[] { U4, U4 }, new[] { U4 }, new[] { U4, U2, U2, U2, U2, U4, Blob, Str, Str }, new[] { U4 },
            new[] { U4, U4, U4 }, new[] { U2, U2, U2, U2, U4, Blob, Str, Str, Blob }, new[] { U4, T(0x23) }, new[] { U4, U4, U4, T(0x23) }, new[] { U4, Str, Blob },
            new[] { U4, U4, Str, Str, K(9) }, new[] { U4, U4, Str, K(9) }, new[] { T(0x02), T(0x02) }, new[] { U2, U2, K(12), Str }, new[] { K(7), Blob }, new[] { T(0x2A), K(0) },
        };

        private readonly Image image;
        private readonly List<uint[]>[] rows = new List<uint[]>[64];
        private readonly string version;
        private readonly byte[] strings, userStrings, guids, blobs;
        private readonly ulong sorted;
        private readonly byte heapSizes;
        private readonly Dictionary<int, int> bridgeRows = new Dictionary<int, int>();

        public MetadataRewriter(Image image)
        {
            this.image = image;
            var block = image.PE.GetMetadata().GetContent().ToArray();
            if (BitConverter.ToUInt32(block, 0) != 0x424A5342) throw new BadImageFormatException("metadata signature");
            var versionLength = BitConverter.ToInt32(block, 12);
            version = Encoding.ASCII.GetString(block, 16, versionLength).TrimEnd('\0');
            var at = 16 + versionLength + 2;
            var streams = BitConverter.ToUInt16(block, at);
            at += 2;
            byte[]? tables = null, s = null, us = null, g = null, b = null;
            for (var index = 0; index < streams; index += 1)
            {
                var offset = BitConverter.ToInt32(block, at);
                var size = BitConverter.ToInt32(block, at + 4);
                at += 8;
                var end = Array.IndexOf(block, (byte)0, at);
                var name = Encoding.ASCII.GetString(block, at, end - at);
                at = (end + 4) & ~3;
                var content = block.Skip(offset).Take(size).ToArray();
                switch (name)
                {
                    case "#~": tables = content; break;
                    case "#Strings": s = content; break;
                    case "#US": us = content; break;
                    case "#GUID": g = content; break;
                    case "#Blob": b = content; break;
                    default: throw new Refusal($"its metadata has a {name} stream the rewriter does not carry");
                }
            }
            if (tables == null) throw new Refusal("its metadata is not compressed (#~)");
            strings = s ?? new byte[] { 0 };
            userStrings = us ?? new byte[] { 0 };
            guids = g ?? new byte[0];
            blobs = b ?? new byte[] { 0 };
            heapSizes = tables[6];
            if ((heapSizes & ~0x07) != 0) throw new Refusal("its metadata tables carry extra data");
            var valid = BitConverter.ToUInt64(tables, 8);
            sorted = BitConverter.ToUInt64(tables, 16);
            var counts = new int[64];
            at = 24;
            for (var table = 0; table < 64; table += 1) if ((valid & (1UL << table)) != 0) { counts[table] = BitConverter.ToInt32(tables, at); at += 4; }
            for (var table = 0; table < 64; table += 1)
            {
                rows[table] = new List<uint[]>();
                if (counts[table] == 0) continue;
                if (table >= Columns.Length || table == 0x03 || table == 0x05 || table == 0x07 || table == 0x13 || table == 0x16 || table == 0x1E || table == 0x1F)
                    throw new Refusal($"its metadata has table 0x{table:x2}, which the rewriter does not carry");
                var widths = Columns[table].Select(column => Width(column, counts, heapSizes)).ToArray();
                for (var row = 0; row < counts[table]; row += 1)
                {
                    var values = new uint[widths.Length];
                    for (var column = 0; column < widths.Length; column += 1)
                    {
                        values[column] = widths[column] == 2 ? BitConverter.ToUInt16(tables, at) : BitConverter.ToUInt32(tables, at);
                        at += widths[column];
                    }
                    rows[table].Add(values);
                }
            }
        }

        public int BridgeRow(int site) => bridgeRows[site];

        private static int Width(int column, int[] counts, byte heapSizes)
        {
            switch (column)
            {
                case U2: return 2;
                case U4: return 4;
                case Str: return (heapSizes & 1) != 0 ? 4 : 2;
                case Guid: return (heapSizes & 2) != 0 ? 4 : 2;
                case Blob: return (heapSizes & 4) != 0 ? 4 : 2;
            }
            if (column >= 0x200)
            {
                var coded = column - 0x200;
                var max = Coded[coded].Select(table => table < 0 ? 0 : counts[table]).Max();
                return max < (1 << (16 - CodedBits[coded])) ? 2 : 4;
            }
            return counts[column - 0x100] < 0x10000 ? 2 : 4;
        }

        /// <summary>The new section: bridge bodies, then the metadata block. `rva` is where the section will be mapped.</summary>
        public byte[] Build(out int metadataOffset, out int metadataSize, int rva)
        {
            var tables = rows.Select(list => list.Select(row => (uint[])row.Clone()).ToList()).ToArray();
            var newStrings = new List<byte>(strings);
            var newBlobs = new List<byte>(blobs);
            var newGuids = new List<byte>(guids);
            uint AddString(string text) { var offset = (uint)newStrings.Count; newStrings.AddRange(Encoding.UTF8.GetBytes(text)); newStrings.Add(0); return offset; }
            uint AddBlob(byte[] data) { var offset = (uint)newBlobs.Count; var length = new List<byte>(); Image.WriteCompressed(length, data.Length); newBlobs.AddRange(length); newBlobs.AddRange(data); return offset; }
            int Add(int table, params uint[] values) { tables[table].Add(values); return tables[table].Count; }

            var objectRef = 0;
            for (var row = 0; row < tables[0x01].Count; row += 1)
            {
                var reference = image.Metadata.GetTypeReference(MetadataTokens.TypeReferenceHandle(row + 1));
                if (image.Metadata.GetString(reference.Namespace) == "System" && image.Metadata.GetString(reference.Name) == "Object" && reference.ResolutionScope.Kind == HandleKind.AssemblyReference) { objectRef = row + 1; break; }
            }
            if (objectRef == 0) throw new Refusal("it does not reference System.Object");
            var assemblyRef = Add(0x23, 0, 0, 0, 0, 0, 0, AddString(image.BridgeAssembly), 0, 0);
            var bridgeRef = Add(0x01, (uint)((assemblyRef << 2) | 2), AddString("Bridge"), AddString(image.BridgeNamespace));
            var invokeSignature = new byte[] { 0x00, 0x02, 0x1C, 0x08, 0x1D, 0x1C };
            var invoke = Add(0x0A, (uint)((bridgeRef << 3) | 1), AddString("Invoke"), AddBlob(invokeSignature));
            var specs = new Dictionary<string, int>(StringComparer.Ordinal);
            int Spec(byte[] blob) { var key = Convert.ToHexString(blob); if (!specs.TryGetValue(key, out var row)) specs[key] = row = Add(0x1B, AddBlob(blob)); return 0x1B000000 | row; }
            var objectScope = tables[0x01][objectRef - 1][0];
            var primitiveRefs = new Dictionary<string, int>(StringComparer.Ordinal);
            for (var row = 0; row < image.Metadata.GetTableRowCount(TableIndex.TypeRef); row += 1)
            {
                var reference = image.Metadata.GetTypeReference(MetadataTokens.TypeReferenceHandle(row + 1));
                if (image.Metadata.GetString(reference.Namespace) == "System" && reference.ResolutionScope.Kind == HandleKind.AssemblyReference && tables[0x01][row][0] == objectScope)
                    primitiveRefs[image.Metadata.GetString(reference.Name)] = row + 1;
            }
            int Operand(TypeOperand operand)
            {
                if (operand.Token is int token) return token;
                if (operand.Spec != null) return Spec(operand.Spec);
                if (!primitiveRefs.TryGetValue(operand.Primitive!, out var row)) primitiveRefs[operand.Primitive!] = row = Add(0x01, objectScope, AddString(operand.Primitive!), AddString("System"));
                return 0x01000000 | row;
            }

            var body = new List<byte>();
            var bodyOffsets = new Dictionary<int, int>();
            var firstMethod = tables[0x06].Count + 1;
            var paramList = (uint)(tables[0x08].Count + 1);
            foreach (var patch in image.Patches.OrderBy(item => item.Site))
            {
                var bridge = patch.Bridge;
                var code = new List<byte>();
                void Op(byte value) => code.Add(value);
                void I4(int value) => code.AddRange(BitConverter.GetBytes(value));
                Op(0x20); I4(patch.Site);
                Op(0x20); I4(bridge.ParameterCount);
                Op(0x8D); I4(0x01000000 | objectRef);
                for (var index = 0; index < bridge.ParameterCount; index += 1)
                {
                    Op(0x25);
                    Op(0x20); I4(index);
                    Op(0xFE); Op(0x09); code.AddRange(BitConverter.GetBytes((ushort)index));
                    if (bridge.Boxes[index] is TypeOperand box) { Op(0x8C); I4(Operand(box)); }
                    Op(0xA2);
                }
                Op(0x28); I4(0x0A000000 | invoke);
                if (bridge.ReturnAction == "pop") Op(0x26);
                else if (bridge.ReturnAction == "unbox" || bridge.ReturnAction == "cast")
                {
                    Op(bridge.ReturnAction == "unbox" ? (byte)0xA5 : (byte)0x74);
                    I4(Operand(bridge.Return!));
                }
                Op(0x2A);
                while (body.Count % 4 != 0) body.Add(0);
                bodyOffsets[patch.Site] = body.Count;
                body.AddRange(BitConverter.GetBytes((ushort)0x3003));
                body.AddRange(BitConverter.GetBytes((ushort)8));
                body.AddRange(BitConverter.GetBytes(code.Count));
                body.AddRange(BitConverter.GetBytes(0));
                body.AddRange(code);
                bridgeRows[patch.Site] = Add(0x06, (uint)(rva + bodyOffsets[patch.Site]), 0, 0x0096, AddString("<pw>site" + patch.Site), AddBlob(bridge.Signature), paramList);
            }
            Add(0x02, 0x00000180, AddString(image.BridgeAssembly == Rewriter.GuestAssembly ? "<WorldsModuleBridges>" : "<WorldsProcessBridges>"), AddString(""), (uint)((objectRef << 2) | 1), (uint)(tables[0x04].Count + 1), (uint)firstMethod);
            // A new module version id: the rewritten module is a different module.
            var mvidIndex = (int)tables[0x00][0][2];
            var oldMvid = mvidIndex > 0 ? guids.Skip((mvidIndex - 1) * 16).Take(16).ToArray() : new byte[16];
            var seed = new List<byte>(oldMvid);
            foreach (var patch in image.Patches.OrderBy(item => item.Site)) { seed.AddRange(BitConverter.GetBytes(patch.Site)); seed.AddRange(BitConverter.GetBytes(patch.Offset)); }
            newGuids.AddRange(SHA256.HashData(seed.ToArray()).Take(16));
            tables[0x00][0][2] = (uint)(newGuids.Count / 16);

            while (newStrings.Count % 4 != 0) newStrings.Add(0);
            while (newBlobs.Count % 4 != 0) newBlobs.Add(0);
            var counts = tables.Select(list => list.Count).ToArray();
            var sizes = (byte)((newStrings.Count >= 0x10000 || (heapSizes & 1) != 0 ? 1 : 0) | (newGuids.Count / 16 >= 0x10000 || (heapSizes & 2) != 0 ? 2 : 0) | (newBlobs.Count >= 0x10000 || (heapSizes & 4) != 0 ? 4 : 0));
            var stream = new List<byte>();
            stream.AddRange(BitConverter.GetBytes(0));
            stream.Add(2); stream.Add(0); stream.Add(sizes); stream.Add(1);
            ulong valid = 0;
            for (var table = 0; table < 64; table += 1) if (counts[table] > 0) valid |= 1UL << table;
            stream.AddRange(BitConverter.GetBytes(valid));
            stream.AddRange(BitConverter.GetBytes(sorted));
            for (var table = 0; table < 64; table += 1) if (counts[table] > 0) stream.AddRange(BitConverter.GetBytes(counts[table]));
            for (var table = 0; table < Columns.Length; table += 1)
            {
                if (counts[table] == 0) continue;
                var widths = Columns[table].Select(column => Width(column, counts, sizes)).ToArray();
                foreach (var row in tables[table])
                    for (var column = 0; column < widths.Length; column += 1)
                    {
                        if (widths[column] == 2) { if (row[column] > 0xFFFF) throw new BadImageFormatException("narrow column overflow"); stream.AddRange(BitConverter.GetBytes((ushort)row[column])); }
                        else stream.AddRange(BitConverter.GetBytes(row[column]));
                    }
            }
            while (stream.Count % 4 != 0) stream.Add(0);

            var heaps = new List<(string Name, byte[] Content)> { ("#~", stream.ToArray()), ("#Strings", newStrings.ToArray()), ("#US", Pad(userStrings)), ("#GUID", newGuids.ToArray()), ("#Blob", newBlobs.ToArray()) };
            var root = new List<byte>();
            root.AddRange(BitConverter.GetBytes(0x424A5342u));
            root.AddRange(BitConverter.GetBytes((ushort)1)); root.AddRange(BitConverter.GetBytes((ushort)1));
            root.AddRange(BitConverter.GetBytes(0));
            var versionBytes = Encoding.ASCII.GetBytes(version).ToList();
            versionBytes.Add(0);
            while (versionBytes.Count % 4 != 0) versionBytes.Add(0);
            root.AddRange(BitConverter.GetBytes(versionBytes.Count));
            root.AddRange(versionBytes);
            root.AddRange(BitConverter.GetBytes((ushort)0));
            root.AddRange(BitConverter.GetBytes((ushort)heaps.Count));
            var headerSize = root.Count + heaps.Sum(heap => 8 + ((heap.Name.Length + 4) & ~3));
            var offset = headerSize;
            foreach (var heap in heaps)
            {
                root.AddRange(BitConverter.GetBytes(offset));
                root.AddRange(BitConverter.GetBytes(heap.Content.Length));
                var name = Encoding.ASCII.GetBytes(heap.Name).ToList();
                name.Add(0);
                while (name.Count % 4 != 0) name.Add(0);
                root.AddRange(name);
                offset += heap.Content.Length;
            }
            foreach (var heap in heaps) root.AddRange(heap.Content);
            while (body.Count % 4 != 0) body.Add(0);
            metadataOffset = body.Count;
            metadataSize = root.Count;
            body.AddRange(root);
            return body.ToArray();
        }

        private static byte[] Pad(byte[] heap)
        {
            var list = new List<byte>(heap);
            while (list.Count % 4 != 0) list.Add(0);
            return list.ToArray();
        }
    }

    /// <summary>Appends one read-only section to a PE image and repoints its CLI metadata directory.</summary>
    internal sealed class PeEditor
    {
        private byte[] bytes;
        private readonly int peHeader, optionalHeader, sectionTable;
        private readonly bool pe32Plus;

        public PeEditor(byte[] bytes)
        {
            this.bytes = bytes;
            peHeader = BitConverter.ToInt32(bytes, 0x3C);
            if (BitConverter.ToUInt32(bytes, peHeader) != 0x00004550) throw new BadImageFormatException("PE signature");
            optionalHeader = peHeader + 24;
            pe32Plus = BitConverter.ToUInt16(bytes, optionalHeader) == 0x20B;
            sectionTable = optionalHeader + BitConverter.ToUInt16(bytes, peHeader + 20);
            if (Directory(4).Size != 0) throw new Refusal("it carries an Authenticode signature, which a rewrite would break");
        }

        private int Sections => BitConverter.ToUInt16(bytes, peHeader + 6);
        private int SectionAlignment => BitConverter.ToInt32(bytes, optionalHeader + 32);
        private int FileAlignment => BitConverter.ToInt32(bytes, optionalHeader + 36);
        private int DirectoryOffset(int index) => optionalHeader + (pe32Plus ? 112 : 96) + 8 * index;
        private (int Rva, int Size) Directory(int index) => (BitConverter.ToInt32(bytes, DirectoryOffset(index)), BitConverter.ToInt32(bytes, DirectoryOffset(index) + 4));
        private static int Align(int value, int alignment) => (value + alignment - 1) / alignment * alignment;

        private int Offset(int rva)
        {
            for (var index = 0; index < Sections; index += 1)
            {
                var header = sectionTable + 40 * index;
                var va = BitConverter.ToInt32(bytes, header + 12);
                var size = Math.Max(BitConverter.ToInt32(bytes, header + 8), BitConverter.ToInt32(bytes, header + 16));
                if (rva >= va && rva < va + size) return rva - va + BitConverter.ToInt32(bytes, header + 20);
            }
            throw new BadImageFormatException("RVA outside every section");
        }

        public int NextSectionRva()
        {
            var last = sectionTable + 40 * (Sections - 1);
            return Align(BitConverter.ToInt32(bytes, last + 12) + Math.Max(BitConverter.ToInt32(bytes, last + 8), 1), SectionAlignment);
        }

        /// <summary>Appends the section; `shift` is how far existing section data moved in the file (when the headers had to grow).</summary>
        public byte[] AppendSection(string name, byte[] data, out int shift)
        {
            var count = Sections;
            var headersEnd = sectionTable + 40 * (count + 1);
            var sizeOfHeaders = BitConverter.ToInt32(bytes, optionalHeader + 60);
            var firstRaw = int.MaxValue;
            var firstVa = int.MaxValue;
            for (var index = 0; index < count; index += 1)
            {
                var header = sectionTable + 40 * index;
                var raw = BitConverter.ToInt32(bytes, header + 20);
                if (raw != 0) firstRaw = Math.Min(firstRaw, raw);
                firstVa = Math.Min(firstVa, BitConverter.ToInt32(bytes, header + 12));
            }
            shift = 0;
            if (headersEnd > sizeOfHeaders || headersEnd > firstRaw)
            {
                var newSize = Align(headersEnd, FileAlignment);
                if (newSize > firstVa) throw new Refusal("its PE headers have no room for another section");
                shift = newSize - firstRaw;
                var grown = new byte[bytes.Length + shift];
                Array.Copy(bytes, 0, grown, 0, firstRaw);
                Array.Copy(bytes, firstRaw, grown, newSize, bytes.Length - firstRaw);
                bytes = grown;
                BitConverter.GetBytes(newSize).CopyTo(bytes, optionalHeader + 60);
                for (var index = 0; index < count; index += 1)
                {
                    var header = sectionTable + 40 * index;
                    var raw = BitConverter.ToInt32(bytes, header + 20);
                    if (raw != 0) BitConverter.GetBytes(raw + shift).CopyTo(bytes, header + 20);
                }
                var debug = Directory(6);
                if (debug.Size > 0)
                {
                    var at = Offset(debug.Rva);
                    for (var entry = 0; entry < debug.Size / 28; entry += 1)
                    {
                        var pointer = BitConverter.ToInt32(bytes, at + 28 * entry + 24);
                        if (pointer != 0) BitConverter.GetBytes(pointer + shift).CopyTo(bytes, at + 28 * entry + 24);
                    }
                }
            }
            var rva = NextSectionRva();
            var fileOffset = Align(bytes.Length, FileAlignment);
            var rawSize = Align(data.Length, FileAlignment);
            var output = new byte[fileOffset + rawSize];
            Array.Copy(bytes, output, bytes.Length);
            Array.Copy(data, 0, output, fileOffset, data.Length);
            var section = sectionTable + 40 * count;
            Array.Clear(output, section, 40);
            Encoding.ASCII.GetBytes(name.PadRight(8, '\0').Substring(0, 8)).CopyTo(output, section);
            BitConverter.GetBytes(data.Length).CopyTo(output, section + 8);
            BitConverter.GetBytes(rva).CopyTo(output, section + 12);
            BitConverter.GetBytes(rawSize).CopyTo(output, section + 16);
            BitConverter.GetBytes(fileOffset).CopyTo(output, section + 20);
            BitConverter.GetBytes(0x40000040).CopyTo(output, section + 36);
            BitConverter.GetBytes((ushort)(count + 1)).CopyTo(output, peHeader + 6);
            BitConverter.GetBytes(Align(rva + data.Length, SectionAlignment)).CopyTo(output, optionalHeader + 56);
            BitConverter.GetBytes(BitConverter.ToInt32(output, optionalHeader + 8) + rawSize).CopyTo(output, optionalHeader + 8);
            BitConverter.GetBytes(0).CopyTo(output, optionalHeader + 64);
            bytes = output;
            return bytes;
        }

        public void SetMetadata(int rva, int size)
        {
            var cli = Offset(Directory(14).Rva);
            BitConverter.GetBytes(rva).CopyTo(bytes, cli + 8);
            BitConverter.GetBytes(size).CopyTo(bytes, cli + 12);
        }
    }
}
