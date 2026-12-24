package worlds.module;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;

/**
 * Just enough of the class-file format to redirect call sites, with no
 * bytecode library.
 *
 * A redirect replaces one invoke instruction in place with an invokestatic
 * of a bridge method the rewriter appends to the same class, so no code
 * offset, exception range, stack map frame or line entry moves:
 * invokestatic and invokevirtual keep their three bytes; invokeinterface's
 * five bytes become invokestatic and two nops. A bridge takes exactly what
 * the original instruction took (the receiver first, typed Object) and
 * returns what it returned, so the verifier sees the same stack. Its code
 * is straight-line (no branches, so it needs no stack map): it boxes the
 * arguments into an Object[] and calls ModuleAgent.call with the class, the
 * site number and the receiver, then unboxes or casts the answer. An
 * escape bridge takes the receiver typed as the invoke's owner, calls
 * ModuleAgent.escaped and then executes the original instruction with the
 * original constant. A method reference is redirected by giving its
 * LambdaMetafactory bootstrap an invokestatic handle of an escape bridge.
 */
final class ClassFile {
  static final int INVOKEVIRTUAL = 0xb6, INVOKESTATIC = 0xb8, INVOKEINTERFACE = 0xb9;

  /** A method reference: the implementation method handle a LambdaMetafactory bootstrap is given, by its offset in BootstrapMethods. */
  static final class Reference {
    final int argument, kind, ref;
    final String owner, name, descriptor;
    Reference(int argument, int kind, int ref, String owner, String name, String descriptor) {
      this.argument = argument; this.kind = kind; this.ref = ref; this.owner = owner; this.name = name; this.descriptor = descriptor;
    }
    /** The invoke instruction the handle performs: invokevirtual, invokestatic or invokeinterface. */
    int opcode() { return kind == 5 ? INVOKEVIRTUAL : kind == 6 ? INVOKESTATIC : INVOKEINTERFACE; }
  }

  /** One rewrite: an invoke redirected to a bridge answering from the port, or an invoke or method reference redirected to an escape bridge. */
  static final class Rewrite {
    final Invoke invoke;
    final Reference reference;
    final boolean escape;
    final int number;
    Rewrite(Invoke invoke, Reference reference, boolean escape, int number) { this.invoke = invoke; this.reference = reference; this.escape = escape; this.number = number; }
  }

  /** One invoke instruction of a method, with the source line it belongs to. */
  static final class Invoke {
    final int offset, opcode, line;
    final String owner, name, descriptor, castAfter;
    Invoke(int offset, int opcode, int line, String owner, String name, String descriptor, String castAfter) {
      this.offset = offset; this.opcode = opcode; this.line = line; this.owner = owner; this.name = name; this.descriptor = descriptor; this.castAfter = castAfter;
    }
  }

  final byte[] bytes;
  final int major, count, poolEnd, accessFlags, thisClass, methodsCount, methodsCountOffset, methodsEnd;
  final int[] offsets, tags;
  final String name, sourceFile;
  final boolean sourceDebugExtension;
  final TreeSet<Integer> lines = new TreeSet<>();
  final List<Invoke> invokes = new ArrayList<>();
  final List<Reference> references = new ArrayList<>();

  private ClassFile(byte[] bytes) {
    this.bytes = bytes;
    if (u4(0) != 0xCAFEBABEL) throw new IllegalArgumentException("not a class file");
    major = u2(6);
    count = u2(8);
    offsets = new int[count];
    tags = new int[count];
    int at = 10;
    for (int index = 1; index < count; index++) {
      offsets[index] = at;
      int tag = bytes[at] & 0xff;
      tags[index] = tag;
      switch (tag) {
        case 1: at += 3 + u2(at + 1); break;
        case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: at += 5; break;
        case 5: case 6: at += 9; index++; break;
        case 7: case 8: case 16: case 19: case 20: at += 3; break;
        case 15: at += 4; break;
        default: throw new IllegalArgumentException("unknown constant pool tag " + tag);
      }
    }
    poolEnd = at;
    accessFlags = u2(at);
    thisClass = u2(at + 2);
    name = className(thisClass);
    at += 6;
    at += 2 + 2 * u2(at);
    int fields = u2(at);
    at += 2;
    for (int i = 0; i < fields; i++) at = skipMember(at);
    methodsCountOffset = at;
    methodsCount = u2(at);
    at += 2;
    List<int[]> codes = new ArrayList<>();
    for (int i = 0; i < methodsCount; i++) {
      int attributes = u2(at + 6);
      int a = at + 8;
      for (int j = 0; j < attributes; j++) {
        if ("Code".equals(utf8(u2(a)))) codes.add(new int[] {a});
        a += 6 + (int) u4(a + 2);
      }
      at = a;
    }
    methodsEnd = at;
    String source = null;
    boolean debugExtension = false;
    int attributes = u2(at);
    at += 2;
    for (int j = 0; j < attributes; j++) {
      String attribute = utf8(u2(at));
      if ("SourceDebugExtension".equals(attribute)) debugExtension = true;
      if ("SourceFile".equals(attribute)) source = utf8(u2(at + 6));
      if ("BootstrapMethods".equals(attribute)) scanBootstraps(at + 6);
      at += 6 + (int) u4(at + 2);
    }
    sourceFile = source;
    sourceDebugExtension = debugExtension;
    for (int[] code : codes) scanCode(code[0]);
  }

  static ClassFile parse(byte[] bytes) { return new ClassFile(bytes); }

  /** True when the constant pool holds one of `texts` as a Utf8 entry (a cheap check before parsing a class). */
  static boolean mentions(byte[] bytes, java.util.Set<String> texts) {
    try {
      int count = ((bytes[8] & 0xff) << 8) | (bytes[9] & 0xff), at = 10;
      for (int index = 1; index < count; index++) {
        int tag = bytes[at] & 0xff;
        switch (tag) {
          case 1: {
            int length = ((bytes[at + 1] & 0xff) << 8) | (bytes[at + 2] & 0xff);
            if (texts.contains(new String(bytes, at + 3, length, StandardCharsets.UTF_8))) return true;
            at += 3 + length;
            break;
          }
          case 3: case 4: case 9: case 10: case 11: case 12: case 17: case 18: at += 5; break;
          case 5: case 6: at += 9; index++; break;
          case 7: case 8: case 16: case 19: case 20: at += 3; break;
          case 15: at += 4; break;
          default: return true;
        }
      }
      return false;
    } catch (RuntimeException e) { return true; }
  }

  boolean isInterface() { return (accessFlags & 0x0200) != 0; }

  private int skipMember(int at) {
    int attributes = u2(at + 6);
    at += 8;
    for (int j = 0; j < attributes; j++) at += 6 + (int) u4(at + 2);
    return at;
  }

  private void scanCode(int attribute) {
    int codeLength = (int) u4(attribute + 10);
    int code = attribute + 14;
    int exceptions = u2(code + codeLength);
    int at = code + codeLength + 2 + 8 * exceptions;
    int attributes = u2(at);
    at += 2;
    List<int[]> table = new ArrayList<>();
    for (int j = 0; j < attributes; j++) {
      if ("LineNumberTable".equals(utf8(u2(at)))) {
        int entries = u2(at + 6);
        for (int k = 0; k < entries; k++) table.add(new int[] {u2(at + 8 + 4 * k), u2(at + 10 + 4 * k)});
      }
      at += 6 + (int) u4(at + 2);
    }
    table.sort((a, b) -> Integer.compare(a[0], b[0]));
    for (int[] entry : table) lines.add(entry[1]);
    for (int pc = 0; pc < codeLength; ) {
      int opcode = bytes[code + pc] & 0xff;
      int length = length(code, pc, opcode);
      if (opcode == INVOKEVIRTUAL || opcode == INVOKESTATIC || opcode == INVOKEINTERFACE) {
        int ref = u2(code + pc + 1);
        int tag = tags[ref];
        if (tag == 10 || tag == 11) {
          int nameAndType = offsets[u2(offsets[ref] + 3)];
          String castAfter = null;
          if (pc + length < codeLength && (bytes[code + pc + length] & 0xff) == 0xc0) castAfter = className(u2(code + pc + length + 1));
          invokes.add(new Invoke(code + pc, opcode, line(table, pc), className(u2(offsets[ref] + 1)), utf8(u2(nameAndType + 1)), utf8(u2(nameAndType + 3)), castAfter));
        }
      }
      pc += length;
    }
  }

  /**
   * The method references of a class: every LambdaMetafactory bootstrap
   * (metafactory, or altMetafactory without FLAG_SERIALIZABLE, whose
   * deserialization names the implementation) whose implementation is an
   * invokevirtual, invokestatic or invokeinterface handle.
   */
  private void scanBootstraps(int at) {
    int entries = u2(at);
    at += 2;
    for (int i = 0; i < entries; i++) {
      int handle = u2(at), arguments = u2(at + 2), first = at + 4;
      at = first + 2 * arguments;
      String[] bootstrap = handleMember(handle);
      if (bootstrap == null || !"java/lang/invoke/LambdaMetafactory".equals(bootstrap[0]) || arguments < 3) continue;
      if ("altMetafactory".equals(bootstrap[1])) {
        int flags = arguments > 3 ? u2(first + 6) : 0;
        if (flags == 0 || tags[flags] != 3 || (u4(offsets[flags] + 1) & 1) != 0) continue;
      } else if (!"metafactory".equals(bootstrap[1])) continue;
      int implementation = u2(first + 2);
      if (implementation <= 0 || implementation >= count || tags[implementation] != 15) continue;
      int kind = bytes[offsets[implementation] + 1] & 0xff;
      String[] member = handleMember(implementation);
      if (member != null && (kind == 5 || kind == 6 || kind == 9)) references.add(new Reference(first + 2, kind, u2(offsets[implementation] + 2), member[0], member[1], member[2]));
    }
  }

  /** The owner, name and descriptor a MethodHandle constant refers to, or null. */
  private String[] handleMember(int handle) {
    if (handle <= 0 || handle >= count || tags[handle] != 15) return null;
    int ref = u2(offsets[handle] + 2);
    if (ref <= 0 || ref >= count || (tags[ref] != 10 && tags[ref] != 11)) return null;
    int nameAndType = offsets[u2(offsets[ref] + 3)];
    return new String[] {className(u2(offsets[ref] + 1)), utf8(u2(nameAndType + 1)), utf8(u2(nameAndType + 3))};
  }

  private static int line(List<int[]> table, int pc) {
    int line = -1;
    for (int[] entry : table) { if (entry[0] <= pc) line = entry[1]; else break; }
    return line;
  }

  private int length(int code, int pc, int opcode) {
    if (opcode == 0xaa || opcode == 0xab) {
      int pad = (4 - ((pc + 1) % 4)) % 4;
      int base = code + pc + 1 + pad;
      if (opcode == 0xaa) return 1 + pad + 12 + 4 * ((int) s4(base + 8) - (int) s4(base + 4) + 1);
      return 1 + pad + 8 + 8 * (int) s4(base + 4);
    }
    if (opcode == 0xc4) return (bytes[code + pc + 1] & 0xff) == 0x84 ? 6 : 4;
    return LENGTHS[opcode];
  }

  private static final int[] LENGTHS = new int[256];
  static {
    for (int op = 0; op < 256; op++) LENGTHS[op] = 1;
    LENGTHS[0x10] = 2; LENGTHS[0x11] = 3; LENGTHS[0x12] = 2; LENGTHS[0x13] = 3; LENGTHS[0x14] = 3;
    for (int op = 0x15; op <= 0x19; op++) LENGTHS[op] = 2;
    for (int op = 0x36; op <= 0x3a; op++) LENGTHS[op] = 2;
    LENGTHS[0x84] = 3;
    for (int op = 0x99; op <= 0xa8; op++) LENGTHS[op] = 3;
    LENGTHS[0xa9] = 2;
    for (int op = 0xb2; op <= 0xb8; op++) LENGTHS[op] = 3;
    LENGTHS[0xb9] = 5; LENGTHS[0xba] = 5; LENGTHS[0xbb] = 3; LENGTHS[0xbc] = 2; LENGTHS[0xbd] = 3; LENGTHS[0xc0] = 3; LENGTHS[0xc1] = 3;
    LENGTHS[0xc5] = 4; LENGTHS[0xc6] = 3; LENGTHS[0xc7] = 3; LENGTHS[0xc8] = 5; LENGTHS[0xc9] = 5;
  }

  /** Whether a bridge method can be added to this class (ldc of a class needs version 49; a private interface method 53). */
  String unsupported() {
    if (major < 49) return "class file version " + major + " predates class constants";
    if (isInterface() && major < 52) return "an interface of class file version " + major + " cannot hold a static bridge";
    return null;
  }

  /**
   * Applies `rewrites` and returns the new class bytes. A redirected invoke
   * becomes an invokestatic of its bridge in place; a redirected method
   * reference gets a new invokestatic handle of its escape bridge, written
   * over the bootstrap argument (an index of the same width).
   */
  byte[] redirect(List<Rewrite> rewrites) {
    Pool pool = new Pool(count);
    int agent = pool.classRef("worlds/module/ModuleAgent");
    int call = pool.member(10, agent, "call", "(Ljava/lang/Class;ILjava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object;");
    int escaped = pool.member(10, agent, "escaped", "(Ljava/lang/Object;I)V");
    int objectClass = pool.classRef("java/lang/Object");
    int codeName = pool.utf8("Code");
    byte[] out = bytes.clone();
    ByteArrayOutputStream methods = new ByteArrayOutputStream();
    for (Rewrite rewrite : rewrites) {
      int opcode = rewrite.invoke != null ? rewrite.invoke.opcode : rewrite.reference.opcode();
      String original = rewrite.invoke != null ? rewrite.invoke.descriptor : rewrite.reference.descriptor;
      String owner = rewrite.invoke != null ? rewrite.invoke.owner : rewrite.reference.owner;
      boolean instance = opcode != INVOKESTATIC;
      String descriptor = !instance ? original : "(" + (rewrite.escape ? "L" + owner + ";" : "Ljava/lang/Object;") + original.substring(1);
      String bridgeName = (rewrite.escape ? "worlds$escape$" : "worlds$bridge$") + rewrite.number;
      int ref = pool.member(isInterface() ? 11 : 10, thisClass, bridgeName, descriptor);
      if (rewrite.invoke != null) {
        int at = rewrite.invoke.offset;
        out[at] = (byte) INVOKESTATIC;
        out[at + 1] = (byte) (ref >> 8);
        out[at + 2] = (byte) ref;
        if (opcode == INVOKEINTERFACE) { out[at + 3] = 0; out[at + 4] = 0; }
      } else {
        int handle = pool.methodHandle(6, ref);
        out[rewrite.reference.argument] = (byte) (handle >> 8);
        out[rewrite.reference.argument + 1] = (byte) handle;
      }
      if (rewrite.escape) writeEscape(methods, pool, bridgeName, descriptor, instance, rewrite.number, opcode, rewrite.invoke != null ? u2(rewrite.invoke.offset + 1) : rewrite.reference.ref, escaped, codeName);
      else writeBridge(methods, pool, bridgeName, descriptor, instance, rewrite.number, agent, call, objectClass, codeName);
    }
    if (pool.next > 0xffff) throw new IllegalStateException("constant pool overflow");
    ByteArrayOutputStream result = new ByteArrayOutputStream(bytes.length + pool.bytes.size() + methods.size() + 16);
    result.write(out, 0, 8);
    result.write(pool.next >> 8);
    result.write(pool.next);
    result.write(out, 10, poolEnd - 10);
    result.write(pool.bytes.toByteArray(), 0, pool.bytes.size());
    result.write(out, poolEnd, methodsCountOffset - poolEnd);
    int total = methodsCount + rewrites.size();
    result.write(total >> 8);
    result.write(total);
    result.write(out, methodsCountOffset + 2, methodsEnd - methodsCountOffset - 2);
    result.write(methods.toByteArray(), 0, methods.size());
    result.write(out, methodsEnd, out.length - methodsEnd);
    return result.toByteArray();
  }

  /**
   * An escape bridge: ModuleAgent.escaped(receiver or null, number), then
   * exactly the original instruction (its own constant, so the same
   * resolution, receiver, arguments, result and exceptions), straight-line.
   */
  private void writeEscape(ByteArrayOutputStream methods, Pool pool, String bridgeName, String descriptor, boolean instance, int number, int opcode, int original, int escaped, int codeName) {
    List<String> parameters = parameters(descriptor);
    String returns = descriptor.substring(descriptor.indexOf(')') + 1);
    Code code = new Code();
    if (instance) code.op(0x2a); else code.op(0x01);
    code.op(0x13).u2(pool.integer(number));
    code.op(0xb8).u2(escaped);
    int slot = 0;
    for (String type : parameters) {
      char kind = type.charAt(0);
      int load = kind == 'J' ? 0x16 : kind == 'F' ? 0x17 : kind == 'D' ? 0x18 : kind == 'L' || kind == '[' ? 0x19 : 0x15;
      if (slot <= 0xff) code.op(load).op(slot); else code.op(0xc4).op(load).u2(slot);
      slot += kind == 'J' || kind == 'D' ? 2 : 1;
    }
    code.op(opcode).u2(original);
    if (opcode == INVOKEINTERFACE) code.op(slot).op(0);
    char kind = returns.charAt(0);
    code.op(kind == 'V' ? 0xb1 : kind == 'L' || kind == '[' ? 0xb0 : kind == 'J' ? 0xad : kind == 'F' ? 0xae : kind == 'D' ? 0xaf : 0xac);
    writeMethod(methods, pool, bridgeName, descriptor, code, Math.max(slot, 2) + 2, Math.max(slot, 1), codeName);
  }

  private void writeMethod(ByteArrayOutputStream methods, Pool pool, String bridgeName, String descriptor, Code code, int maxStack, int maxLocals, int codeName) {
    int access = 0x1000 | 0x0008 | (isInterface() && major < 53 ? 0x0001 : 0x0002);
    byte[] body = code.out.toByteArray();
    Code method = new Code();
    method.u2(access).u2(pool.utf8(bridgeName)).u2(pool.utf8(descriptor)).u2(1);
    method.u2(codeName).u4(12 + body.length).u2(maxStack).u2(maxLocals).u4(body.length);
    method.out.write(body, 0, body.length);
    method.u2(0).u2(0);
    methods.write(method.out.toByteArray(), 0, method.out.size());
  }

  private void writeBridge(ByteArrayOutputStream methods, Pool pool, String bridgeName, String descriptor, boolean instance, int number, int agent, int call, int objectClass, int codeName) {
    List<String> parameters = parameters(descriptor);
    String returns = descriptor.substring(descriptor.indexOf(')') + 1);
    Code code = new Code();
    code.op(0x13).u2(thisClass);
    code.op(0x13).u2(pool.integer(number));
    if (instance) code.op(0x2a); else code.op(0x01);
    int arguments = parameters.size() - (instance ? 1 : 0);
    code.op(0x11).u2(arguments);
    code.op(0xbd).u2(objectClass);
    int slot = instance ? 1 : 0;
    for (int i = instance ? 1 : 0; i < parameters.size(); i++) {
      String type = parameters.get(i);
      code.op(0x59).op(0x11).u2(i - (instance ? 1 : 0));
      char kind = type.charAt(0);
      int load = kind == 'J' ? 0x16 : kind == 'F' ? 0x17 : kind == 'D' ? 0x18 : kind == 'L' || kind == '[' ? 0x19 : 0x15;
      if (slot <= 0xff) code.op(load).op(slot); else code.op(0xc4).op(load).u2(slot);
      String box = box(kind);
      if (box != null) code.op(0xb8).u2(pool.member(10, pool.classRef(box), "valueOf", "(" + kind + ")L" + box + ";"));
      code.op(0x53);
      slot += kind == 'J' || kind == 'D' ? 2 : 1;
    }
    code.op(0xb8).u2(call);
    char kind = returns.charAt(0);
    if (kind == 'V') code.op(0x57).op(0xb1);
    else if (kind == 'L' || kind == '[') {
      String type = kind == 'L' ? returns.substring(1, returns.length() - 1) : returns;
      code.op(0xc0).u2(pool.classRef(type)).op(0xb0);
    } else {
      String box = box(kind);
      code.op(0xc0).u2(pool.classRef(box));
      code.op(0xb6).u2(pool.member(10, pool.classRef(box), UNBOX.get(kind), "()" + kind));
      code.op(kind == 'J' ? 0xad : kind == 'F' ? 0xae : kind == 'D' ? 0xaf : 0xac);
    }
    writeMethod(methods, pool, bridgeName, descriptor, code, 8, Math.max(slot, 1), codeName);
  }

  private static final Map<Character, String> UNBOX = new HashMap<>();
  static {
    UNBOX.put('Z', "booleanValue"); UNBOX.put('B', "byteValue"); UNBOX.put('C', "charValue"); UNBOX.put('S', "shortValue");
    UNBOX.put('I', "intValue"); UNBOX.put('J', "longValue"); UNBOX.put('F', "floatValue"); UNBOX.put('D', "doubleValue");
  }

  private static String box(char kind) {
    switch (kind) {
      case 'Z': return "java/lang/Boolean";
      case 'B': return "java/lang/Byte";
      case 'C': return "java/lang/Character";
      case 'S': return "java/lang/Short";
      case 'I': return "java/lang/Integer";
      case 'J': return "java/lang/Long";
      case 'F': return "java/lang/Float";
      case 'D': return "java/lang/Double";
      default: return null;
    }
  }

  /** The parameter type descriptors of a method descriptor. */
  static List<String> parameters(String descriptor) {
    List<String> out = new ArrayList<>();
    int at = 1;
    while (descriptor.charAt(at) != ')') {
      int start = at;
      while (descriptor.charAt(at) == '[') at++;
      if (descriptor.charAt(at) == 'L') at = descriptor.indexOf(';', at);
      at++;
      out.add(descriptor.substring(start, at));
    }
    return out;
  }

  /** Constant-pool entries appended after the existing ones. */
  private static final class Pool {
    final ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    final Map<String, Integer> known = new HashMap<>();
    int next;
    Pool(int count) { next = count; }
    private int add(String key, byte[] entry) {
      Integer found = known.get(key);
      if (found != null) return found;
      int index = next++;
      bytes.write(entry, 0, entry.length);
      known.put(key, index);
      return index;
    }
    int utf8(String text) {
      byte[] data = text.getBytes(StandardCharsets.UTF_8);
      byte[] entry = new byte[3 + data.length];
      entry[0] = 1; entry[1] = (byte) (data.length >> 8); entry[2] = (byte) data.length;
      System.arraycopy(data, 0, entry, 3, data.length);
      return add("u:" + text, entry);
    }
    int classRef(String name) { int n = utf8(name); return add("c:" + name, new byte[] {7, (byte) (n >> 8), (byte) n}); }
    int methodHandle(int kind, int ref) { return add("h:" + kind + ":" + ref, new byte[] {15, (byte) kind, (byte) (ref >> 8), (byte) ref}); }
    int integer(int value) { return add("i:" + value, new byte[] {3, (byte) (value >> 24), (byte) (value >> 16), (byte) (value >> 8), (byte) value}); }
    int member(int tag, int owner, String name, String descriptor) {
      int n = utf8(name), d = utf8(descriptor);
      int nt = add("n:" + name + ":" + descriptor, new byte[] {12, (byte) (n >> 8), (byte) n, (byte) (d >> 8), (byte) d});
      return add("m:" + tag + ":" + owner + ":" + name + ":" + descriptor, new byte[] {(byte) tag, (byte) (owner >> 8), (byte) owner, (byte) (nt >> 8), (byte) nt});
    }
  }

  private static final class Code {
    final ByteArrayOutputStream out = new ByteArrayOutputStream();
    Code op(int value) { out.write(value); return this; }
    Code u2(int value) { out.write(value >> 8); out.write(value); return this; }
    Code u4(int value) { u2(value >>> 16); return u2(value & 0xffff); }
  }

  private String className(int index) { return tags[index] == 7 ? utf8(u2(offsets[index] + 1)) : null; }
  String utf8(int index) {
    if (index <= 0 || index >= count || tags[index] != 1) return null;
    int at = offsets[index];
    return new String(bytes, at + 3, u2(at + 1), StandardCharsets.UTF_8);
  }
  private int u2(int at) { return ((bytes[at] & 0xff) << 8) | (bytes[at + 1] & 0xff); }
  private long u4(int at) { return ((long) u2(at) << 16) | u2(at + 2); }
  private long s4(int at) { return (int) u4(at); }
}
