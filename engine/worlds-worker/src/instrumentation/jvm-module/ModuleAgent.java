package worlds.module;

import java.io.IOException;
import java.io.InputStream;
import java.lang.instrument.ClassFileTransformer;
import java.lang.instrument.Instrumentation;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Proxy;
import java.lang.reflect.Type;
import java.lang.reflect.TypeVariable;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.security.ProtectionDomain;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.WeakHashMap;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Future;

/**
 * Worlds module guest for the JVM: a java agent on the boot class path
 * that installs the module cuts of an admitted plan (mechanism
 * bytecode-redirect) and answers them from the control runtime.
 *
 * For each cut it rewrites, as the classes load, exactly the anchored call
 * sites: an invoke whose owner is the cut's type (or, for a Kotlin top-level
 * function, a file facade of its package), whose method is called at the
 * anchored lines of the importer, in a class compiled from the importer
 * (its SourceFile and package, inner and lambda classes included). Each
 * becomes a call of a bridge (see ClassFile) into {@link #call}. When the
 * application is a Spring Boot application, a context initializer replaces
 * the one registered bean of a cut's interface with a proxy answering from
 * the same port, so calls the discovery could not see (other beans,
 * framework code) reach the control too.
 *
 * Every other call of a cut operation (an invoke whose owner the cut owns
 * and whose name is one of its operations, or a LambdaMetafactory method
 * reference to it) in an application class (not the JDK, the Kotlin
 * standard library or the guest) becomes a call of an escape bridge: it
 * counts one escape of the cut, unless the receiver is null or a guest
 * proxy, and then performs exactly the original instruction. That covers
 * non-anchored lines of the importer, other repository classes and the
 * anchored sites of a cut refused for their signature. Not observed:
 * reflection, MethodHandles, serializable method references, calls on an
 * implementing class's own type or through super, and classes the guest
 * cannot rewrite.
 *
 * The audit file is rewritten, by atomic rename, after every change. A cut
 * is refused, with the reason, when an anchored site's signature cannot be
 * honoured (mode mismatch, a Kotlin suspend function, a reactive type), when
 * its class cannot be rewritten, when Spring registers several beans of its
 * type, and, at exit, when a loaded class holds an anchored line but no
 * matching call at it or when no site of the cut was loaded at all. Without
 * WORLDS_MODULE_PLAN the agent does nothing.
 */
public final class ModuleAgent {
  private ModuleAgent() {}
  private static String classDigest(byte[] bytes) { try { StringBuilder out=new StringBuilder("sha256:"); for(byte b:java.security.MessageDigest.getInstance("SHA-256").digest(bytes))out.append(String.format("%02x",b)); return out.toString(); } catch(java.security.NoSuchAlgorithmException failure) { throw new IllegalStateException(failure); } }

  static final String SPRING_INITIALIZER = "worlds.spring.WorldsBeanOverride";
  private static final String SPRING_DELEGATE = "org/springframework/boot/context/config/DelegatingApplicationContextInitializer";

  /** One admitted cut and what the agent installed for it. */
  static final class Cut {
    final String candidateId, controlId, specifier, exportName, importer, sourceFile, packagePath;
    final Map<String, Object> coordinate;
    final Set<String> operations = new HashSet<>();
    final boolean typeCut;
    final List<int[]> anchors = new ArrayList<>();
    final List<Map<?, ?>> compilerSelectors = new ArrayList<>();
    final Set<Integer> found = new HashSet<>();
    int sites, beans;
    long escapes;
    String refusal;
    Cut(Map<String, Object> cut) {
      for(Object selector : (List<?>)cut.getOrDefault("compilerSelectors", List.of())) compilerSelectors.add((Map<?, ?>)selector);
      candidateId = (String) cut.get("candidateId");
      controlId = (String) cut.get("controlId");
      @SuppressWarnings("unchecked") Map<String, Object> coordinate = (Map<String, Object>) cut.get("coordinate");
      this.coordinate = coordinate;
      for (Object operation : (List<?>) cut.get("operations")) operations.add((String) operation);
      specifier = (String) coordinate.get("specifier");
      exportName = (String) coordinate.get("exportName");
      importer = (String) coordinate.get("importer");
      typeCut = specifier.equals(exportName) || specifier.endsWith("." + exportName);
      sourceFile = importer.substring(importer.lastIndexOf('/') + 1);
      packagePath = importer.contains("/") ? importer.substring(0, importer.lastIndexOf('/')) : "";
      for (Object anchor : (List<?>) cut.get("anchors")) {
        @SuppressWarnings("unchecked") Map<String, Object> a = (Map<String, Object>) anchor;
        if (importer.equals(a.get("path"))) anchors.add(new int[] {((Double) a.get("startLine")).intValue(), ((Double) a.get("endLine")).intValue()});
      }
    }
    boolean anchored(int line) { for (int[] a : anchors) if (line >= a[0] && line <= a[1]) return true; return false; }
    /** A class compiled from the importer: its source file name, and a package matching the importer's directory. */
    boolean compiledFrom(ClassFile file) {
      if (!sourceFile.equals(file.sourceFile)) return false;
      String pkg = file.name.contains("/") ? file.name.substring(0, file.name.lastIndexOf('/')) : "";
      return pkg.isEmpty() || packagePath.equals(pkg) || packagePath.endsWith("/" + pkg);
    }
    boolean owns(ClassFile.Invoke invoke) { return owns(invoke.owner, invoke.opcode, invoke.name); }
    boolean owns(String internalOwner, int opcode, String name) {
      String owner = internalOwner.replace('/', '.').replace('$', '.');
      if (typeCut) return owner.equals(specifier);
      int dot = owner.lastIndexOf('.');
      return opcode == ClassFile.INVOKESTATIC && name.equals(exportName) && dot > 0 && owner.substring(0, dot).equals(specifier);
    }
    /** A call of one of the cut's operations: the cut's type (or file facade) and an operation's name. */
    boolean crosses(String internalOwner, int opcode, String name) { return operations.contains(name) && owns(internalOwner, opcode, name); }
  }

  /** One redirected call site. */
  static final class Site {
    final Cut cut;
    final ClassFile.Invoke invoke;
    volatile Resolved resolved;
    Site(Cut cut, ClassFile.Invoke invoke) { this.cut = cut; this.invoke = invoke; }
  }

  /** One escape site: a call of a cut operation the guest does not answer, which it counts and then performs. */
  static final class Escape {
    final Cut cut;
    final boolean instance;
    Escape(Cut cut, boolean instance) { this.cut = cut; this.instance = instance; }
  }

  /** What a site's declared signature says the product receives. */
  static final class Resolved {
    final Type returns;
    final Class<?> raw;
    final Class<?>[] exceptions;
    final Map<TypeVariable<?>, Type> bindings;
    Resolved(Type returns, Class<?> raw, Class<?>[] exceptions, Map<TypeVariable<?>, Type> bindings) { this.returns = returns; this.raw = raw; this.exceptions = exceptions; this.bindings = bindings; }
  }

  private static Controls controls;
  private static Path auditPath;
  private static String planDigest;
  private static final List<Cut> cuts = new ArrayList<>();
  private static final List<Site> sites = new ArrayList<>();
  private static final List<Escape> escapeSites = new ArrayList<>();
  private static final List<Cut> escaped = new ArrayList<>();
  private static final Set<String> mentioned = new HashSet<>();
  private static final Map<String, Set<Integer>> loadedLines = new HashMap<>();
  private static final Set<String> importerFiles = new HashSet<>();
  private static final Map<ClassLoader, Boolean> springLoaders = Collections.synchronizedMap(new WeakHashMap<>());
  private static Map<String, Object> controlPlan;

  public static void premain(String arguments, Instrumentation instrumentation) throws Exception {
    String planFile = System.getenv("WORLDS_MODULE_PLAN"), auditFile = System.getenv("WORLDS_MODULE_AUDIT");
    if (planFile == null || planFile.isEmpty() || auditFile == null || auditFile.isEmpty()) return;
    auditPath = Paths.get(auditFile);
    @SuppressWarnings("unchecked") Map<String, Object> plan = (Map<String, Object>) Json.parse(new String(Files.readAllBytes(Paths.get(planFile)), StandardCharsets.UTF_8));
    planDigest = (String) plan.get("planDigest");
    @SuppressWarnings("unchecked") Map<String, Object> controlValue = (Map<String, Object>) plan.get("controls");
    controlPlan = controlValue;
    controls = new Controls(controlValue, null, new TurnLoop(), System::currentTimeMillis);
    synchronized (controls) {
      for (Object cut : (List<?>) plan.get("cuts")) {
        @SuppressWarnings("unchecked") Cut parsed = new Cut((Map<String, Object>) cut);
        cuts.add(parsed);
        importerFiles.add(parsed.sourceFile);
        mentioned.add(parsed.sourceFile);
        // A call names its owner's class constant: a cut type's binary names, or for a file facade the function's name.
        if (parsed.typeCut) mentioned.addAll(binaryNames(parsed.specifier, '/'));
        else mentioned.add(parsed.exportName);
        if (!"WorldsModuleGuestPlan".equals(plan.get("kind")) || !"bytecode-redirect".equals(plan.get("mechanism"))) parsed.refusal = "the plan's mechanism is not bytecode-redirect";
      }
      controls.onChange(ModuleAgent::writeAudit);
      writeAudit();
    }
    // The context initializer is defined into Spring's own class loader when Spring Boot loads; the property names it.
    if (cuts.stream().anyMatch(cut -> cut.compilerSelectors.isEmpty())) {
      String initializers = System.getProperty("context.initializer.classes");
      System.setProperty("context.initializer.classes", initializers == null || initializers.isEmpty() ? SPRING_INITIALIZER : initializers + "," + SPRING_INITIALIZER);
    }
    instrumentation.redefineModule(Object.class.getModule(), Set.of(), Map.of(), Map.of("java.lang", Set.of(ModuleAgent.class.getModule())), Set.of(), Map.of());
    instrumentation.addTransformer(new Redirects(), false);
    Runtime.getRuntime().addShutdownHook(new Thread(ModuleAgent::finish, "worlds-module-audit"));
  }

  private static final class Redirects implements ClassFileTransformer {
    @Override
    public byte[] transform(ClassLoader loader, String name, Class<?> redefining, ProtectionDomain domain, byte[] bytes) {
      if (name == null || loader == null) return null;
      if (name.equals(SPRING_DELEGATE)) { if(cuts.stream().anyMatch(cut -> cut.compilerSelectors.isEmpty())) defineSpringInitializer(loader); return null; }
      if (!application(name) || !ClassFile.mentions(bytes, mentioned)) return null;
      ClassFile file;
      try { file = ClassFile.parse(bytes); } catch (RuntimeException failure) { return null; }
      final String originalClassDigest = classDigest(bytes);
      synchronized (controls) {
        List<Cut> owners = new ArrayList<>();
        for (Cut cut : cuts) if (cut.compiledFrom(file)) owners.add(cut);
        for (Cut cut : owners) loadedLines.computeIfAbsent(cut.candidateId, k -> new HashSet<>()).addAll(file.lines);
        List<ClassFile.Rewrite> rewrites = new ArrayList<>();
        List<Site> added = new ArrayList<>();
        List<Escape> escapes = new ArrayList<>();
        for (ClassFile.Invoke invoke : file.invokes) {
          Site site = null;
          for (Cut cut : owners) {
            if (!cut.operations.contains(invoke.name) || !cut.owns(invoke) || !cut.anchored(invoke.line)) continue;
            if (!cut.compilerSelectors.isEmpty() && cut.compilerSelectors.stream().noneMatch(selector -> invoke.owner.equals(selector.get("owner")) && invoke.name.equals(selector.get("name")) && invoke.descriptor.equals(selector.get("descriptor")) && invoke.line == ((Double)selector.get("line")).intValue() && (!selector.containsKey("caller") || (file.name.equals(selector.get("caller")) && invoke.offset == ((Double)selector.get("offset")).intValue() && originalClassDigest.equals(selector.get("classDigest")))))) { refuse(cut, "compiled invocation differs from the source compiler selector"); continue; }
            String refusal = signatureRefusal(cut, invoke);
            if (refusal != null) { refuse(cut, refusal); continue; }
            site = new Site(cut, invoke);
            break;
          }
          if (site != null) {
            rewrites.add(new ClassFile.Rewrite(invoke, null, false, sites.size() + added.size()));
            added.add(site);
            continue;
          }
          Cut crossed = crossed(owners, invoke.owner, invoke.opcode, invoke.name);
          if (crossed == null) continue;
          rewrites.add(new ClassFile.Rewrite(invoke, null, true, escapeSites.size() + escapes.size()));
          escapes.add(new Escape(crossed, invoke.opcode != ClassFile.INVOKESTATIC));
        }
        for (ClassFile.Reference reference : file.references) {
          Cut crossed = crossed(owners, reference.owner, reference.opcode(), reference.name);
          if (crossed == null) continue;
          rewrites.add(new ClassFile.Rewrite(null, reference, true, escapeSites.size() + escapes.size()));
          escapes.add(new Escape(crossed, reference.opcode() != ClassFile.INVOKESTATIC));
        }
        if (rewrites.isEmpty()) { if (!owners.isEmpty()) writeAudit(); return null; }
        String unsupported = file.unsupported();
        byte[] rewritten = null;
        try { if (unsupported == null) rewritten = file.redirect(rewrites); }
        catch (RuntimeException failure) { unsupported = "the class could not be rewritten: " + failure.getClass().getSimpleName(); }
        if (rewritten == null) {
          // Its escapes go unobserved; its anchored sites refuse their cuts.
          for (Site site : added) refuse(site.cut, "the anchored call in " + file.name + " cannot be redirected: " + unsupported);
          writeAudit();
          return null;
        }
        for (Site site : added) { sites.add(site); site.cut.sites++; for (int[] a : site.cut.anchors) if (site.invoke.line >= a[0] && site.invoke.line <= a[1]) site.cut.found.add(a[0]); }
        escapeSites.addAll(escapes);
        writeAudit();
        return rewritten;
      }
    }
  }

  /** Classes the program brings: not the JDK, the Kotlin standard library or the guest. */
  private static boolean application(String name) {
    for (String prefix : new String[] {"worlds/", "java/", "javax/", "jdk/", "sun/", "com/sun/", "kotlin/", "kotlinx/"}) if (name.startsWith(prefix)) return false;
    return true;
  }

  /** The cut a call of `owner.name` crosses without being answered: preferably one whose importer the class is compiled from. */
  private static Cut crossed(List<Cut> owners, String owner, int opcode, String name) {
    for (Cut cut : owners) if (cut.crosses(owner, opcode, name)) return cut;
    for (Cut cut : cuts) if (cut.crosses(owner, opcode, name)) return cut;
    return null;
  }

  /** Why a site's signature cannot be answered by its port, or null. */
  private static String signatureRefusal(Cut cut, ClassFile.Invoke invoke) {
    String descriptor = invoke.descriptor, returns = descriptor.substring(descriptor.indexOf(')') + 1);
    if (descriptor.endsWith("Lkotlin/coroutines/Continuation;)Ljava/lang/Object;")) return "the call of " + invoke.name + " is a Kotlin suspend function, which the guest cannot answer";
    if (returns.startsWith("Lreactor/core/publisher/") || returns.startsWith("Lio/reactivex/") || returns.startsWith("Lkotlinx/coroutines/")) return "the call of " + invoke.name + " returns a reactive type, which the guest cannot answer";
    return modeRefusal(cut, invoke.name, async(returns));
  }

  @SuppressWarnings("unchecked")
  private static String modeRefusal(Cut cut, String operation, boolean async) {
    for (Object port : (List<Object>) controlPlan.getOrDefault("ports", List.of())) {
      Map<String, Object> p = (Map<String, Object>) port;
      if (!cut.controlId.equals(p.get("id"))) continue;
      Map<String, Object> operations = (Map<String, Object>) p.get("operations");
      Object entry = operations == null ? null : operations.get(operation);
      if (!(entry instanceof Map)) return null;
      String mode = String.valueOf(((Map<String, Object>) entry).get("mode"));
      if (mode.equals("async") != async) return "the operation " + operation + " is " + mode + " in the plan but its signature is " + (async ? "async" : "sync");
    }
    return null;
  }

  private static boolean async(String returns) {
    return returns.equals("Ljava/util/concurrent/CompletableFuture;") || returns.equals("Ljava/util/concurrent/CompletionStage;") || returns.equals("Ljava/util/concurrent/Future;");
  }

  private static void refuse(Cut cut, String reason) {
    if (cut.refusal == null) cut.refusal = reason.length() > 500 ? reason.substring(0, 500) : reason;
  }

  // ---------------------------------------------------------------- answering

  /** The bridge of every redirected call site. */
  public static Object call(Class<?> importer, int number, Object receiver, Object[] args) throws Throwable {
    Site site;
    synchronized (controls) { site = sites.get(number); }
    if (site.invoke.opcode != ClassFile.INVOKESTATIC && receiver == null) throw new NullPointerException("Cannot invoke \"" + site.invoke.owner.replace('/', '.') + "." + site.invoke.name + "()\" because the receiver is null");
    Resolved resolved = site.resolved;
    if (resolved == null) site.resolved = resolved = resolve(importer, site.invoke);
    Controls.Reference operation = controls.reference(site.cut.controlId).get(site.invoke.name);
    return answer(operation, resolved, args);
  }

  /**
   * The first instruction of every escape bridge: counts one crossing of the
   * cut to its real code, unless the receiver is null (the call fails before
   * it) or one of the guest's own proxies (a Spring bean override or a
   * returned reference), whose call is a call of the control.
   */
  public static void escaped(Object receiver, int number) {
    Escape site;
    synchronized (controls) { site = escapeSites.get(number); }
    if (site.instance) {
      if (receiver == null) return;
      if (Proxy.isProxyClass(receiver.getClass()) && Proxy.getInvocationHandler(receiver).getClass().getName().startsWith("worlds.module.")) return;
    }
    synchronized (controls) {
      if (site.cut.escapes++ == 0) escaped.add(site.cut);
      writeAudit();
    }
  }

  /** A bean-override or returned-reference proxy method: the same answer for the interface's method. */
  static Object answer(Controls.Reference operation, Method method, Object[] args, Map<TypeVariable<?>, Type> bindings) throws Throwable {
    return answer(operation, new Resolved(method.getGenericReturnType(), method.getReturnType(), method.getExceptionTypes(), bindings), args);
  }

  private static Object answer(Controls.Reference operation, Resolved resolved, Object[] args) throws Throwable {
    boolean async = resolved.raw == CompletableFuture.class || resolved.raw == CompletionStage.class || resolved.raw == Future.class;
    Type value = async ? (resolved.returns instanceof ParameterizedType ? ((ParameterizedType) resolved.returns).getActualTypeArguments()[0] : Object.class) : resolved.returns;
    Controls.Converter converter = outcome -> Convert.fromJson(outcome, value, resolved.bindings);
    Object result;
    try { result = operation.call(Convert.arguments(args), converter); }
    catch (Controls.ControlFailure | Convert.Unconvertible failure) { throw natural(failure, resolved.exceptions); }
    if (result instanceof Controls.Pending) {
      Controls.Pending pending = (Controls.Pending) result;
      CompletableFuture<Object> future = new CompletableFuture<>();
      pending.then(() -> {
        if (pending.rejected()) future.completeExceptionally(natural(pending.error(), resolved.exceptions));
        else future.complete(pending.value());
      });
      if (async) return future;
      try { return future.get(); } catch (java.util.concurrent.ExecutionException failure) { throw failure.getCause(); }
    }
    return async ? CompletableFuture.completedFuture(result) : result;
  }

  /** The product's natural failure carrying exactly the outcome's message: a declared checked exception when there is one, else RuntimeException. */
  private static Throwable natural(Throwable failure, Class<?>[] exceptions) {
    if (!(failure instanceof Controls.ControlFailure || failure instanceof Convert.Unconvertible)) return failure;
    for (Class<?> type : exceptions) {
      if (!Exception.class.isAssignableFrom(type) || RuntimeException.class.isAssignableFrom(type)) continue;
      try {
        Constructor<?> constructor = type.getConstructor(String.class);
        return (Throwable) constructor.newInstance(failure.getMessage());
      } catch (ReflectiveOperationException ignored) {
        // the next declared exception
      }
    }
    return new RuntimeException(failure.getMessage());
  }

  private static Resolved resolve(Class<?> importer, ClassFile.Invoke invoke) {
    ClassLoader loader = importer.getClassLoader();
    try {
      Class<?> owner = Class.forName(invoke.owner.replace('/', '.'), false, loader);
      Method method = find(owner, invoke.name, invoke.descriptor);
      if (method != null) {
        Type returns = method.getGenericReturnType();
        Class<?> raw = method.getReturnType();
        if (invoke.castAfter != null && raw == Object.class) { raw = Class.forName(invoke.castAfter.replace('/', '.'), false, loader); returns = raw; }
        return new Resolved(returns, raw, method.getExceptionTypes(), Convert.bindings(owner));
      }
    } catch (ClassNotFoundException | LinkageError ignored) {
      // fall back to the descriptor
    }
    Class<?> raw = descriptorClass(invoke.descriptor.substring(invoke.descriptor.indexOf(')') + 1), loader);
    return new Resolved(raw, raw, new Class<?>[0], new HashMap<>());
  }

  private static Method find(Class<?> owner, String name, String descriptor) {
    List<Class<?>> queue = new ArrayList<>();
    queue.add(owner);
    for (int i = 0; i < queue.size(); i++) {
      Class<?> type = queue.get(i);
      for (Method method : type.getDeclaredMethods()) if (method.getName().equals(name) && descriptor(method).equals(descriptor)) return method;
      if (type.getSuperclass() != null) queue.add(type.getSuperclass());
      Collections.addAll(queue, type.getInterfaces());
    }
    return null;
  }

  private static String descriptor(Method method) {
    StringBuilder out = new StringBuilder("(");
    for (Class<?> type : method.getParameterTypes()) out.append(descriptor(type));
    return out.append(')').append(descriptor(method.getReturnType())).toString();
  }

  private static String descriptor(Class<?> type) {
    if (type.isArray()) return type.getName().replace('.', '/');
    if (type == void.class) return "V";
    if (type.isPrimitive()) return String.valueOf("ZBCSIJFD".charAt(java.util.Arrays.asList(boolean.class, byte.class, char.class, short.class, int.class, long.class, float.class, double.class).indexOf(type)));
    return "L" + type.getName().replace('.', '/') + ";";
  }

  private static Class<?> descriptorClass(String descriptor, ClassLoader loader) {
    switch (descriptor.charAt(0)) {
      case 'V': return void.class;
      case 'Z': return boolean.class;
      case 'B': return byte.class;
      case 'C': return char.class;
      case 'S': return short.class;
      case 'I': return int.class;
      case 'J': return long.class;
      case 'F': return float.class;
      case 'D': return double.class;
      default:
        try { return Class.forName(descriptor.startsWith("L") ? descriptor.substring(1, descriptor.length() - 1).replace('/', '.') : descriptor.replace('/', '.'), false, loader); }
        catch (ClassNotFoundException e) { return Object.class; }
    }
  }

  // ---------------------------------------------------------------- Spring

  private static void defineSpringInitializer(ClassLoader loader) {
    if (springLoaders.put(loader, Boolean.TRUE) != null) return;
    try (InputStream stream = ClassLoader.getSystemResourceAsStream("worlds/spring/WorldsBeanOverride.bytes")) {
      if (stream == null) return;
      byte[] bytes = stream.readAllBytes();
      Method define = ClassLoader.class.getDeclaredMethod("defineClass", String.class, byte[].class, int.class, int.class);
      define.setAccessible(true);
      define.invoke(loader, SPRING_INITIALIZER, bytes, 0, bytes.length);
    } catch (IOException | ReflectiveOperationException | RuntimeException | LinkageError failure) {
      synchronized (controls) { for (Cut cut : cuts) if (cut.typeCut && cut.refusal == null) refuse(cut, "the Spring bean override could not be defined: " + failure.getClass().getSimpleName()); writeAudit(); }
    }
  }

  /** The cuts a Spring bean override may replace: those of a type, as binary-name guesses for the class loader. */
  public static List<String[]> springCuts() {
    List<String[]> out = new ArrayList<>();
    synchronized (controls) {
      for (int i = 0; i < cuts.size(); i++) {
        Cut cut = cuts.get(i);
        if (!cut.typeCut || !cut.compilerSelectors.isEmpty()) continue;
        List<String> names = binaryNames(cut.specifier, '.');
        names.add(0, String.valueOf(i));
        out.add(names.toArray(new String[0]));
      }
    }
    return out;
  }

  /** The binary names a source-level type name may have (each trailing dot may be a nesting $), with `separator` between packages. */
  private static List<String> binaryNames(String specifier, char separator) {
    List<String> names = new ArrayList<>();
    String name = specifier;
    names.add(name.replace('.', separator));
    for (int at = name.lastIndexOf('.'); at > 0; at = name.lastIndexOf('.', at - 1)) {
      name = name.substring(0, at) + "$" + name.substring(at + 1);
      String packaged = name.substring(0, at).replace('.', separator) + name.substring(at);
      names.add(packaged);
    }
    return names;
  }

  /** Called by the Spring initializer before it replaces the one bean of cut `index`'s interface; returns why it must not, or null. */
  public static String beanRefusal(int index, Class<?> type, int beans) {
    Cut cut;
    synchronized (controls) { cut = cuts.get(index); }
    String reason = null;
    if (beans > 1) reason = "the application context registers " + beans + " beans of " + type.getName() + "; which one is injected depends on qualifiers the guest cannot see";
    for (Method method : type.getMethods()) {
      if (reason != null || java.lang.reflect.Modifier.isStatic(method.getModifiers())) continue;
      Class<?>[] parameters = method.getParameterTypes();
      if (parameters.length > 0 && parameters[parameters.length - 1].getName().equals("kotlin.coroutines.Continuation")) reason = "the bean method " + method.getName() + " is a Kotlin suspend function, which the guest cannot answer";
      else reason = modeRefusal(cut, method.getName(), method.getReturnType() == CompletableFuture.class || method.getReturnType() == CompletionStage.class || method.getReturnType() == Future.class);
    }
    synchronized (controls) { if (reason != null) { refuse(cut, reason); writeAudit(); } }
    return reason;
  }

  /** Refuses cut `index` for a reason the Spring initializer found. */
  public static void refuseBean(int index, String reason) {
    synchronized (controls) { refuse(cuts.get(index), reason); writeAudit(); }
  }

  /** The proxy that replaces the bean of cut `index`'s interface; records the override. */
  public static Object beanProxy(int index, Class<?> type) {
    Cut cut;
    synchronized (controls) { cut = cuts.get(index); }
    Map<TypeVariable<?>, Type> bindings = Convert.bindings(type);
    InvocationHandler handler = (self, method, args) -> {
      if (method.getDeclaringClass() == Object.class) {
        switch (method.getName()) {
          case "equals": return self == args[0];
          case "hashCode": return System.identityHashCode(self);
          default: return type.getName() + " controlled by " + cut.controlId;
        }
      }
      return answer(controls.reference(cut.controlId).get(method.getName()), method, args == null ? new Object[0] : args, bindings);
    };
    Object proxy = Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, handler);
    synchronized (controls) { cut.beans++; writeAudit(); }
    return proxy;
  }

  // ---------------------------------------------------------------- audit

  private static void finish() {
    synchronized (controls) {
      for (Cut cut : cuts) {
        Set<Integer> lines = loadedLines.getOrDefault(cut.candidateId, Set.of());
        for (int[] anchor : cut.anchors) {
          if (cut.found.contains(anchor[0])) continue;
          boolean loaded = false;
          for (int line = anchor[0]; line <= anchor[1]; line++) loaded |= lines.contains(line);
          if (loaded) refuse(cut, "the anchored call at " + cut.importer + ":" + anchor[0] + " was not found in the loaded bytecode");
        }
        if (cut.sites + cut.beans == 0) refuse(cut, "no anchored call site of this cut was loaded into the program");
      }
      writeAudit();
    }
  }

  /** Writes the audit atomically; called holding the controls lock after every change. */
  private static void writeAudit() {
    List<Object> installed = new ArrayList<>(), refused = new ArrayList<>();
    for (Cut cut : cuts) {
      if (cut.refusal != null) refused.add(Json.object("candidateId", cut.candidateId, "reason", cut.refusal));
      else if (cut.sites + cut.beans > 0) installed.add(Json.object("candidateId", cut.candidateId, "sites", (double) (cut.sites + cut.beans), "method", cut.beans > 0 ? "bean-override" : "call-site-redirect"));
    }
    String runtime = (System.getProperty("java.vm.name", "jvm") + "-" + System.getProperty("java.version", "unknown")).replaceAll("[^\\x21-\\x7e]", "-");
    Map<String, Object> audit = new LinkedHashMap<>();
    audit.put("kind", "WorldsModuleGuestAudit");
    audit.put("version", 1.0);
    audit.put("planDigest", planDigest);
    audit.put("guest", Json.object("language", "jvm", "mechanism", "bytecode-redirect", "runtime", runtime.length() > 128 ? runtime.substring(0, 128) : runtime));
    audit.put("installed", installed);
    audit.put("refused", refused);
    audit.put("audit", controls.audit());
    List<Object> escapes = new ArrayList<>();
    for (Cut cut : escaped) escapes.add(Json.object("coordinate", cut.coordinate, "attempts", (double) cut.escapes));
    audit.put("escapes", escapes);
    try {
      Path temporary = auditPath.resolveSibling(auditPath.getFileName() + ".tmp");
      Files.write(temporary, Json.stringify(audit).getBytes(StandardCharsets.UTF_8));
      Files.move(temporary, auditPath, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    } catch (IOException failure) {
      System.err.println("worlds: the module audit could not be written: " + failure.getMessage());
    }
  }

  /**
   * The guest's host loop: a turn runs, on one daemon thread, every immediate
   * queued before it; a microtask runs at once. Async outcomes therefore
   * complete in tick order and, within a tick, in call order.
   */
  private static final class TurnLoop implements Controls.Loop {
    private List<Runnable> queue = new ArrayList<>();
    private Thread thread;
    @Override public synchronized void immediate(Runnable task) {
      queue.add(task);
      if (thread == null) { thread = new Thread(this::run, "worlds-module-turns"); thread.setDaemon(true); thread.start(); }
      notifyAll();
    }
    @Override public void microtask(Runnable task) { task.run(); }
    private void run() {
      while (true) {
        List<Runnable> turn;
        synchronized (this) {
          while (queue.isEmpty()) { try { wait(); } catch (InterruptedException e) { return; } }
          turn = queue;
          queue = new ArrayList<>();
        }
        for (Runnable task : turn) task.run();
      }
    }
  }
}
