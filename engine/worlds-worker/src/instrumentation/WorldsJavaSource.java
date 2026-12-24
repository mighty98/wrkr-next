import java.nio.file.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import javax.tools.*;
import java.util.zip.*;
import java.util.jar.Manifest;
import java.security.MessageDigest;
import javax.lang.model.element.*;
import javax.lang.model.type.*;
import javax.lang.model.util.*;
import com.sun.source.tree.*;
import com.sun.source.util.*;
/** Worker-owned parser/attributor. No target code or annotation processor executes. */
public final class WorldsJavaSource {
 static String descriptor(TypeMirror type, Types types, Elements elements) {
  TypeMirror erased=types.erasure(type);
  return switch(erased.getKind()) {
   case BOOLEAN -> "Z"; case BYTE -> "B"; case SHORT -> "S"; case INT -> "I";
   case LONG -> "J"; case CHAR -> "C"; case FLOAT -> "F"; case DOUBLE -> "D"; case VOID -> "V";
   case ARRAY -> "["+descriptor(((ArrayType)erased).getComponentType(),types,elements);
   case DECLARED -> "L"+elements.getBinaryName((TypeElement)((DeclaredType)erased).asElement()).toString().replace('.','/')+";";
   default -> throw new IllegalStateException("Unresolved compiler method descriptor");
  };
 }
 static String methodDescriptor(ExecutableElement method, Types types, Elements elements) {
  StringBuilder out=new StringBuilder("(");
  for(VariableElement parameter:method.getParameters())out.append(descriptor(parameter.asType(),types,elements));
  return out.append(')').append(descriptor(method.getReturnType(),types,elements)).toString();
 }
 static String q(String s){StringBuilder b=new StringBuilder("\"");for(char c:s.toCharArray()){if(c=='"'||c=='\\')b.append('\\').append(c);else if(c<32)b.append(String.format("\\u%04x",(int)c));else b.append(c);}return b.append('"').toString();}
 static String sha(byte[] bytes)throws Exception{return "sha256:"+HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));}
 static List<String> artifacts=new ArrayList<>();
 static String ordering="measured-gradle-runtime-classpath";
 static String classpath()throws Exception{
  Path supplied=Path.of("/work/classpath.txt");if(Files.exists(supplied))return Files.readString(supplied,StandardCharsets.UTF_8);
  Path jar=Path.of("/work/application.jar");if(!Files.exists(jar))throw new IllegalStateException("Declared compiler classpath is absent");
  List<String> cp=new ArrayList<>();long total=0;int count=0;boolean bootClasses=false;Map<String,String> libraries=new LinkedHashMap<>();
  try(ZipFile zip=new ZipFile(jar.toFile())){Set<String> names=new HashSet<>();var entries=zip.entries();while(entries.hasMoreElements()){
   ZipEntry e=entries.nextElement();String name=e.getName();if(names.size()>=100000)throw new IllegalStateException("Archive entry bound exceeded");if(!names.add(name))throw new IllegalStateException("Duplicate archive member");
   boolean library=name.startsWith("BOOT-INF/lib/")&&name.endsWith(".jar");
   boolean applicationClass=name.startsWith("BOOT-INF/classes/")&&name.endsWith(".class");
   if(!library&&!applicationClass)continue;
   if(++count>512)throw new IllegalStateException("Classpath member bound exceeded");
   byte[] bytes;try(var in=zip.getInputStream(e)){bytes=in.readNBytes(32*1024*1024+1);}total+=bytes.length;if(bytes.length>32*1024*1024||total>256*1024*1024)throw new IllegalStateException("Classpath byte bound exceeded");
   String target;
   if(applicationClass){String relative=name.substring("BOOT-INF/classes/".length());if(relative.contains("\\")||Arrays.stream(relative.split("/",-1)).anyMatch(part->part.isEmpty()||part.equals(".")||part.equals("..")))throw new IllegalStateException("Invalid application class member");target="/work/application-classes/"+relative;Files.createDirectories(Path.of(target).getParent());bootClasses=true;}
   else{target="/work/dependency-"+count+".jar";cp.add(target);libraries.put(name,target);}
   Files.write(Path.of(target),bytes);artifacts.add("{\"path\":"+q(name)+",\"digest\":"+q(sha(bytes))+",\"bytes\":"+bytes.length+"}");
  }
   if(bootClasses||!libraries.isEmpty()){
    ZipEntry manifest=zip.getEntry("META-INF/MANIFEST.MF");if(manifest==null)throw new IllegalStateException("Boot launcher manifest absent");
    String launcher;try(var in=zip.getInputStream(manifest)){launcher=new Manifest(in).getMainAttributes().getValue("Main-Class");}
    if(!Set.of("org.springframework.boot.loader.launch.JarLauncher","org.springframework.boot.loader.JarLauncher").contains(launcher))throw new IllegalStateException("Custom Boot launcher ordering is not supported");
    ZipEntry index=zip.getEntry("BOOT-INF/classpath.idx");
    if(index!=null){String text;try(var in=zip.getInputStream(index)){byte[] bytes=in.readNBytes(65537);if(bytes.length>65536)throw new IllegalStateException("Classpath index bound exceeded");text=new String(bytes,StandardCharsets.UTF_8);}List<String> ordered=new ArrayList<>();Set<String> seen=new HashSet<>();for(String line:text.split("\\R")){if(line.isEmpty())continue;if(!line.startsWith("- \"")||!line.endsWith("\""))throw new IllegalStateException("Invalid Boot classpath index");String name=line.substring(3,line.length()-1);if(!seen.add(name)||!libraries.containsKey(name))throw new IllegalStateException("Boot classpath index differs from archive");ordered.add(libraries.get(name));}if(seen.size()!=libraries.size())throw new IllegalStateException("Boot classpath index is incomplete");cp=ordered;ordering="boot-classpath-index";}
    else ordering="boot-archive-order";
   }else{ordering="plain-jar";ZipEntry manifest=zip.getEntry("META-INF/MANIFEST.MF");if(manifest!=null)try(var in=zip.getInputStream(manifest)){if(new Manifest(in).getMainAttributes().getValue("Class-Path")!=null)throw new IllegalStateException("External manifest classpath is not admitted");}}

  }
  if(bootClasses)cp.add(0,"/work/application-classes");
  // A plain JAR is itself its dependency artifact; Boot JARs contain nested libraries.
  if(cp.isEmpty()){if(Files.size(jar)>256*1024*1024)throw new IllegalStateException("JAR byte bound exceeded");byte[] bytes=Files.readAllBytes(jar);cp.add(jar.toString());artifacts.add("{\"path\":\"application.jar\",\"digest\":"+q(sha(bytes))+",\"bytes\":"+bytes.length+"}");}
  return String.join(":",cp);
 }
 public static void main(String[] args)throws Exception{
  JavaCompiler compiler=ToolProvider.getSystemJavaCompiler();
  DiagnosticCollector<JavaFileObject> diagnostics=new DiagnosticCollector<>();
  try(StandardJavaFileManager fm=compiler.getStandardFileManager(diagnostics,Locale.ROOT,StandardCharsets.UTF_8)){
   List<Path> files=Arrays.stream(args).map(Path::of).toList();
   JavacTask task=(JavacTask)compiler.getTask(null,fm,diagnostics,List.of("-proc:none","-implicit:none","-encoding","UTF-8","-classpath",classpath(),"-sourcepath","/work/empty","-Xmaxerrs","128"),null,fm.getJavaFileObjectsFromPaths(files));
   List<CompilationUnitTree> units=new ArrayList<>();task.parse().forEach(units::add);
   Trees trees=Trees.instance(task);SourcePositions positions=trees.getSourcePositions();
   List<String> rows=new ArrayList<>();
   // Capture positions before attribution inserts synthetic constructors/trees.
   for(CompilationUnitTree unit:units){String file=Path.of(unit.getSourceFile().toUri()).toString();new TreePathScanner<Void,Void>(){
    public Void scan(Tree tree,Void unused){if(tree!=null){long start=positions.getStartPosition(unit,tree),end=positions.getEndPosition(unit,tree);String kind=tree.getKind().name();if(start>=0&&end>=start&&(tree instanceof ClassTree||tree instanceof MethodTree||tree instanceof VariableTree||tree instanceof MethodInvocationTree||tree instanceof NewClassTree||tree instanceof ImportTree)){
     String name=tree instanceof ClassTree t?t.getSimpleName().toString():tree instanceof MethodTree t?t.getName().toString():tree instanceof VariableTree t?t.getName().toString():tree instanceof MethodInvocationTree t?t.getMethodSelect().toString():tree instanceof NewClassTree t?t.getIdentifier().toString():((ImportTree)tree).getQualifiedIdentifier().toString();
     if(rows.size()>=4096)throw new IllegalStateException("Compiler fact bound exceeded");rows.add("{\"file\":"+q(file)+",\"kind\":"+q(kind)+",\"name\":"+q(name)+",\"start\":"+start+",\"end\":"+end+"}");
    }}return super.scan(tree,unused);}
   }.scan(unit,null);}
   task.analyze();
   List<String> symbols=new ArrayList<>();
   for(CompilationUnitTree unit:units)new TreePathScanner<Void,Void>(){
    public Void visitMethodInvocation(MethodInvocationTree tree,Void unused){Element e=trees.getElement(getCurrentPath());long start=positions.getStartPosition(unit,tree),end=positions.getEndPosition(unit,tree);if(e instanceof ExecutableElement && e.getKind()==ElementKind.METHOD && start>=0 && end>=start && e.getEnclosingElement().asType().getKind()!=TypeKind.ERROR){if(symbols.size()>=4096)throw new IllegalStateException("Symbol bound exceeded");symbols.add("{\"file\":"+q(Path.of(unit.getSourceFile().toUri()).toString())+",\"start\":"+start+",\"end\":"+end+",\"owner\":"+q(e.getEnclosingElement().toString())+",\"signature\":"+q(e.toString())+",\"binaryOwner\":"+q(task.getElements().getBinaryName((TypeElement)e.getEnclosingElement()).toString().replace('.','/'))+",\"methodName\":"+q(e.getSimpleName().toString())+",\"descriptor\":"+q(methodDescriptor((ExecutableElement)e,task.getTypes(),task.getElements()))+",\"line\":"+unit.getLineMap().getLineNumber(start)+"}");}return super.visitMethodInvocation(tree,unused);}
   }.scan(unit,null);
   List<String> ds=new ArrayList<>();for(Diagnostic<? extends JavaFileObject> d:diagnostics.getDiagnostics()){if(ds.size()>=128)break;ds.add("{\"kind\":"+q(d.getKind().name())+",\"code\":"+q(d.getCode())+"}");}
   System.out.println("{\"javaVersion\":"+q(System.getProperty("java.runtime.version"))+",\"classpathOrder\":"+q(ordering)+",\"classpath\":["+String.join(",",artifacts)+"],\"symbols\":["+String.join(",",symbols)+"],\"facts\":["+String.join(",",rows)+"],\"diagnostics\":["+String.join(",",ds)+"]}");
  }
 }
}
