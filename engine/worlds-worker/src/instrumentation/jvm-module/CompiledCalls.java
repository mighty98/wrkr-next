package worlds.module;
import java.nio.file.*;
import java.util.*;
import java.util.zip.*;
import java.security.MessageDigest;
/** Reads compiler-produced invokes. Never resolves Kotlin syntax or executes target classes. */
public final class CompiledCalls {
 private CompiledCalls() {}
 static String q(String s){return "\""+s.replace("\\","\\\\").replace("\"","\\\"")+"\"";}
 static String sha(byte[] b)throws Exception{StringBuilder s=new StringBuilder("sha256:");for(byte x:MessageDigest.getInstance("SHA-256").digest(b))s.append(String.format("%02x",x));return s.toString();}
 static List<String> rows=new ArrayList<>(), unmapped=new ArrayList<>();static int count;static long total;
 static void read(byte[] bytes,String[] args)throws Exception{
  if(++count>65536||(total+=bytes.length)>256L*1024*1024||bytes.length>32*1024*1024)throw new IllegalStateException("Compiled class bounds exceeded");
  ClassFile f=ClassFile.parse(bytes);if(f.sourceFile==null)return;
  String pkg=f.name.contains("/")?f.name.substring(0,f.name.lastIndexOf('/')):"";
  String selected=null;
  for(String arg:args){int split=arg.indexOf('=');String original=arg.substring(split+1);String suffix=(pkg.isEmpty()?"":pkg+"/")+f.sourceFile;if(original.equals(suffix)||original.endsWith("/"+suffix)){if(selected!=null)throw new IllegalStateException("Ambiguous source filename mapping");selected=arg.substring(0,split);}}
  if(selected==null)return;
  if(f.sourceDebugExtension)throw new IllegalStateException("Kotlin SMAP or inlined source mapping is not admitted");
  for(ClassFile.Invoke x:f.invokes){if(x.name.startsWith("<"))continue;if(rows.size()+unmapped.size()>=4096)throw new IllegalStateException("Compiled invocation bounds exceeded");(x.line<1?unmapped:rows).add("{\"file\":"+q(selected)+",\"caller\":"+q(f.name)+",\"classDigest\":"+q(sha(bytes))+",\"owner\":"+q(x.owner)+",\"name\":"+q(x.name)+",\"descriptor\":"+q(x.descriptor)+",\"offset\":"+x.offset+",\"line\":"+(x.line<1?"null":String.valueOf(x.line))+",\"sourceDebugExtension\":false}");}
 }
 public static void main(String[] args)throws Exception{
  Class<?> extractor=Class.forName("WorldsJavaSource");var method=extractor.getDeclaredMethod("classpath");method.setAccessible(true);String cp=(String)method.invoke(null);
  for(String root:cp.split(":")){Path p=Path.of(root);if(Files.isDirectory(p)){try(var paths=Files.walk(p)){for(Path f:(Iterable<Path>)paths.filter(x->x.toString().endsWith(".class"))::iterator){if(Files.size(f)>32*1024*1024)throw new IllegalStateException("Class bound exceeded");read(Files.readAllBytes(f),args);}}}else{try(ZipFile z=new ZipFile(p.toFile())){var entries=z.entries();Set<String> names=new HashSet<>();while(entries.hasMoreElements()){ZipEntry e=entries.nextElement();if(!names.add(e.getName())||names.size()>100000)throw new IllegalStateException("Duplicate or excessive archive entries");if(!e.getName().endsWith(".class"))continue;try(var in=z.getInputStream(e)){read(in.readNBytes(32*1024*1024+1),args);}}}}}
  System.out.println("{\"javaVersion\":"+q(System.getProperty("java.runtime.version"))+",\"calls\":["+String.join(",",rows)+"],\"unmappedCalls\":["+String.join(",",unmapped)+"]}");
 }
}
