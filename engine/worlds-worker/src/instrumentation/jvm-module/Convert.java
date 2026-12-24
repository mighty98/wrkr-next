package worlds.module;

import java.lang.reflect.Array;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.GenericArrayType;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Proxy;
import java.lang.reflect.Type;
import java.lang.reflect.TypeVariable;
import java.lang.reflect.WildcardType;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashMap;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;

/**
 * Converts between the product's Java values and the JSON values of the
 * control runtime.
 *
 * Arguments become JSON: null, booleans, numbers a double holds exactly
 * (a decimal only when its shortest double text is the same decimal),
 * strings, enums by name, arrays, collections, maps with string-like keys,
 * Optionals, records by component and other objects by their bean
 * properties. Anything else (a function, a cycle, an object with no
 * properties, a JDK type that is not a value) is not JSON and the call is
 * refused as the A4 rule says.
 *
 * Outcomes become the declared type: primitives, strings, enums, decimals,
 * JDK value types with a static parse/valueOf/fromString, Optionals, arrays,
 * collections, maps, records, classes with a no-argument constructor
 * (fields set by name) or one constructor whose parameters are its fields,
 * and a returned control reference as a proxy of a declared interface that
 * answers from that port. A value it cannot convert is an outcome that could
 * not be applied.
 */
public final class Convert {
  private Convert() {}

  public static final class Unconvertible extends RuntimeException {
    private static final long serialVersionUID = 1L;
    Unconvertible(String message) { super(message, null, false, false); }
  }

  // ---------------------------------------------------------------- Java to JSON

  public static List<Object> arguments(Object[] values) {
    List<Object> out = new ArrayList<>();
    for (Object value : values) out.add(toJson(value, new IdentityHashMap<>(), 0));
    return out;
  }

  private static final double SAFE = 9007199254740992d;

  @SuppressWarnings("unchecked")
  static Object toJson(Object value, IdentityHashMap<Object, Boolean> seen, int depth) {
    if (value == null) return null;
    if (depth > 64) return new Json.NonJson("depth");
    if (value instanceof Boolean || value instanceof String) return value;
    if (value instanceof Character || value instanceof CharSequence) return value.toString();
    if (value instanceof Double) return value;
    if (value instanceof Float) return (double) (Float) value;
    if (value instanceof Integer || value instanceof Short || value instanceof Byte) return ((Number) value).doubleValue();
    if (value instanceof Long) { long v = (Long) value; return Math.abs((double) v) <= SAFE ? (Object) (double) v : new Json.NonJson("bigint"); }
    if (value instanceof BigInteger) { BigInteger v = (BigInteger) value; return v.abs().compareTo(BigInteger.valueOf(1L << 53)) <= 0 ? (Object) v.doubleValue() : new Json.NonJson("bigint"); }
    if (value instanceof BigDecimal) {
      BigDecimal v = (BigDecimal) value;
      double d = v.doubleValue();
      return Double.isFinite(d) && new BigDecimal(Json.number(d)).compareTo(v) == 0 ? (Object) d : new Json.NonJson("decimal");
    }
    if (value instanceof Enum) return ((Enum<?>) value).name();
    if (value instanceof Optional) return ((Optional<?>) value).isPresent() ? toJson(((Optional<?>) value).get(), seen, depth + 1) : null;
    if (Proxy.isProxyClass(value.getClass()) || value instanceof Controls.Reference) return new Json.NonJson("function");
    if (seen.put(value, Boolean.TRUE) != null) return new Json.NonJson("cycle");
    try {
      if (value.getClass().isArray()) {
        List<Object> out = new ArrayList<>();
        for (int i = 0; i < Array.getLength(value); i++) out.add(toJson(Array.get(value, i), seen, depth + 1));
        return out;
      }
      if (value instanceof Collection) {
        List<Object> out = new ArrayList<>();
        for (Object item : (Collection<Object>) value) out.add(toJson(item, seen, depth + 1));
        return out;
      }
      if (value instanceof Map) {
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<Object, Object> entry : ((Map<Object, Object>) value).entrySet()) {
          Object key = entry.getKey();
          String name = key instanceof String || key instanceof Character ? key.toString() : key instanceof Enum ? ((Enum<?>) key).name()
            : key instanceof Integer || key instanceof Long || key instanceof Short || key instanceof Byte ? key.toString() : null;
          if (name == null) return new Json.NonJson("map-key");
          out.put(name, toJson(entry.getValue(), seen, depth + 1));
        }
        return out;
      }
      Class<?> type = value.getClass();
      if (jdkValue(type)) return value.toString();
      if (type.getName().startsWith("java.") || type.getName().startsWith("javax.") || type.getName().startsWith("jdk.") || type.isSynthetic() || type.getName().contains("$$Lambda")) return new Json.NonJson("object");
      Map<String, Object> out = new LinkedHashMap<>();
      Method[] components = recordAccessors(type);
      if (components != null) {
        for (Method accessor : components) out.put(accessor.getName(), toJson(read(accessor, value), seen, depth + 1));
        return out;
      }
      Map<String, Object> properties = new TreeMap<>();
      for (Method method : type.getMethods()) {
        if (Modifier.isStatic(method.getModifiers()) || method.getParameterCount() != 0 || method.getDeclaringClass() == Object.class) continue;
        String name = method.getName();
        String property = name.startsWith("get") && name.length() > 3 && method.getReturnType() != void.class ? name.substring(3)
          : name.startsWith("is") && name.length() > 2 && (method.getReturnType() == boolean.class || method.getReturnType() == Boolean.class) ? name.substring(2) : null;
        if (property == null) continue;
        properties.put(Character.toLowerCase(property.charAt(0)) + property.substring(1), read(method, value));
      }
      for (Field field : type.getFields()) if (!Modifier.isStatic(field.getModifiers())) properties.putIfAbsent(field.getName(), field.get(value));
      if (properties.isEmpty()) return new Json.NonJson("object");
      for (Map.Entry<String, Object> entry : properties.entrySet()) out.put(entry.getKey(), toJson(entry.getValue(), seen, depth + 1));
      return out;
    } catch (ReflectiveOperationException | RuntimeException failure) {
      return new Json.NonJson("unreadable");
    } finally {
      seen.remove(value);
    }
  }

  private static Object read(Method method, Object target) throws ReflectiveOperationException {
    if (!method.canAccess(target)) method.setAccessible(true);
    return method.invoke(target);
  }

  private static boolean jdkValue(Class<?> type) {
    String name = type.getName();
    return name.equals("java.util.UUID") || name.equals("java.net.URI") || name.startsWith("java.time.") && !name.startsWith("java.time.Clock") && !name.startsWith("java.time.temporal.") && !name.startsWith("java.time.chrono.") && !name.startsWith("java.time.format.");
  }

  /** The accessors of a record's components, or null for a class that is not a record (reflection: the guest targets Java 11). */
  private static Method[] recordAccessors(Class<?> type) {
    try {
      if (!(Boolean) Class.class.getMethod("isRecord").invoke(type)) return null;
      Object[] components = (Object[]) Class.class.getMethod("getRecordComponents").invoke(type);
      Method[] accessors = new Method[components.length];
      for (int i = 0; i < components.length; i++) accessors[i] = (Method) components[i].getClass().getMethod("getAccessor").invoke(components[i]);
      return accessors;
    } catch (ReflectiveOperationException e) { return null; }
  }

  // ---------------------------------------------------------------- JSON to Java

  /** Converts an applied outcome to `type`; `bindings` resolves the type variables of the declaring type. */
  public static Object fromJson(Object value, Type type, Map<TypeVariable<?>, Type> bindings) {
    if (type instanceof TypeVariable) {
      Type bound = bindings.get(type);
      return fromJson(value, bound != null ? bound : ((TypeVariable<?>) type).getBounds()[0], bindings);
    }
    if (type instanceof WildcardType) return fromJson(value, ((WildcardType) type).getUpperBounds()[0], bindings);
    if (type instanceof GenericArrayType) return array(value, ((GenericArrayType) type).getGenericComponentType(), bindings);
    Class<?> raw = raw(type);
    Type[] args = type instanceof ParameterizedType ? ((ParameterizedType) type).getActualTypeArguments() : new Type[0];
    if (raw == void.class || raw == Void.class) return null;
    if (raw == Object.class) return value;
    if (raw.isPrimitive()) {
      if (value == null) throw new Unconvertible("null for " + raw.getName());
      return primitive(value, raw);
    }
    if (value == null) {
      if (raw == Optional.class) return Optional.empty();
      return null;
    }
    if (value instanceof Controls.Reference) {
      if (!raw.isInterface()) throw new Unconvertible("a control reference for the class " + raw.getName());
      return proxy(raw, (Controls.Reference) value);
    }
    if (raw == Boolean.class || raw == Integer.class || raw == Long.class || raw == Double.class || raw == Float.class || raw == Short.class || raw == Byte.class || raw == Character.class)
      return primitive(value, primitiveOf(raw));
    if (raw == String.class || raw == CharSequence.class) {
      if (value instanceof String) return value;
      throw new Unconvertible("not a string");
    }
    if (raw.isEnum()) {
      if (!(value instanceof String)) throw new Unconvertible("not an enum name");
      for (Object constant : raw.getEnumConstants()) if (((Enum<?>) constant).name().equals(value)) return constant;
      throw new Unconvertible("no constant " + value + " in " + raw.getName());
    }
    if (raw == BigDecimal.class) return value instanceof Double ? new BigDecimal(Json.number((Double) value)) : value instanceof String ? new BigDecimal((String) value) : fail("not a decimal");
    if (raw == BigInteger.class) return value instanceof Double && (Double) value == Math.rint((Double) value) ? new BigDecimal(Json.number((Double) value)).toBigIntegerExact() : value instanceof String ? new BigInteger((String) value) : fail("not an integer");
    if (raw == Optional.class) return Optional.ofNullable(fromJson(value, args.length == 1 ? args[0] : Object.class, bindings));
    if (raw.isArray()) return array(value, raw.getComponentType(), bindings);
    if (Map.class.isAssignableFrom(raw)) {
      if (!(value instanceof Map)) throw new Unconvertible("not an object for a map");
      @SuppressWarnings("unchecked") Map<Object, Object> out = (Map<Object, Object>) instance(raw, LinkedHashMap.class, HashMap.class);
      Type keyType = args.length == 2 ? args[0] : String.class, valueType = args.length == 2 ? args[1] : Object.class;
      @SuppressWarnings("unchecked") Map<String, Object> map = (Map<String, Object>) value;
      for (String key : Json.keys(map)) out.put(key(key, keyType, bindings), fromJson(map.get(key), valueType, bindings));
      return out;
    }
    if (Collection.class.isAssignableFrom(raw) || raw == Iterable.class) {
      if (!(value instanceof List)) throw new Unconvertible("not an array for a collection");
      @SuppressWarnings("unchecked") Collection<Object> out = (Collection<Object>) (Set.class.isAssignableFrom(raw) ? instance(raw, LinkedHashSet.class, LinkedHashSet.class) : instance(raw, ArrayList.class, ArrayList.class));
      Type item = args.length == 1 ? args[0] : Object.class;
      for (Object element : (List<?>) value) out.add(fromJson(element, item, bindings));
      return out;
    }
    if (value instanceof String) {
      for (String factory : new String[] {"parse", "valueOf", "fromString", "of"}) {
        for (Class<?> parameter : new Class<?>[] {CharSequence.class, String.class}) {
          try {
            Method method = raw.getMethod(factory, parameter);
            if (Modifier.isStatic(method.getModifiers()) && raw.isAssignableFrom(method.getReturnType())) return method.invoke(null, value);
          } catch (NoSuchMethodException ignored) {
            // try the next factory
          } catch (ReflectiveOperationException failure) { throw new Unconvertible("cannot parse " + raw.getName()); }
        }
      }
      throw new Unconvertible("a string for " + raw.getName());
    }
    if (!(value instanceof Map)) throw new Unconvertible("cannot convert to " + raw.getName());
    if (raw.isInterface() || Modifier.isAbstract(raw.getModifiers())) throw new Unconvertible("an object for the abstract type " + raw.getName());
    @SuppressWarnings("unchecked") Map<String, Object> object = (Map<String, Object>) value;
    Map<TypeVariable<?>, Type> inner = new HashMap<>(bindings);
    TypeVariable<?>[] variables = raw.getTypeParameters();
    for (int i = 0; i < variables.length && i < args.length; i++) inner.put(variables[i], args[i]);
    return construct(raw, object, inner);
  }

  private static Object fail(String message) { throw new Unconvertible(message); }

  private static Object construct(Class<?> raw, Map<String, Object> object, Map<TypeVariable<?>, Type> bindings) {
    try {
      Method[] accessors = recordAccessors(raw);
      if (accessors != null) {
        Class<?>[] types = new Class<?>[accessors.length];
        Object[] values = new Object[accessors.length];
        for (int i = 0; i < accessors.length; i++) {
          types[i] = accessors[i].getReturnType();
          values[i] = fromJson(object.get(accessors[i].getName()), accessors[i].getGenericReturnType(), bindings);
        }
        Constructor<?> constructor = raw.getDeclaredConstructor(types);
        constructor.setAccessible(true);
        return constructor.newInstance(values);
      }
      List<Field> fields = new ArrayList<>();
      for (Class<?> at = raw; at != null && at != Object.class; at = at.getSuperclass())
        for (Field field : at.getDeclaredFields()) if (!Modifier.isStatic(field.getModifiers()) && !field.isSynthetic()) fields.add(field);
      for (String key : object.keySet()) if (fields.stream().noneMatch(field -> field.getName().equals(key))) throw new Unconvertible("no field " + key + " in " + raw.getName());
      Constructor<?> empty = null;
      for (Constructor<?> constructor : raw.getDeclaredConstructors()) if (constructor.getParameterCount() == 0) empty = constructor;
      if (empty != null) {
        empty.setAccessible(true);
        Object instance = empty.newInstance();
        for (Field field : fields) {
          if (!object.containsKey(field.getName())) continue;
          field.setAccessible(true);
          field.set(instance, fromJson(object.get(field.getName()), field.getGenericType(), bindings));
        }
        return instance;
      }
      // A class whose one constructor takes exactly its own fields in declaration order (a Kotlin data class, a value class).
      List<Field> own = new ArrayList<>();
      for (Field field : raw.getDeclaredFields()) if (!Modifier.isStatic(field.getModifiers()) && !field.isSynthetic()) own.add(field);
      for (Constructor<?> constructor : raw.getDeclaredConstructors()) {
        Class<?>[] types = constructor.getParameterTypes();
        if (types.length != own.size() || constructor.isSynthetic()) continue;
        boolean matches = true;
        for (int i = 0; i < types.length; i++) if (types[i] != own.get(i).getType()) matches = false;
        if (!matches) continue;
        Object[] values = new Object[types.length];
        for (int i = 0; i < types.length; i++) values[i] = fromJson(object.get(own.get(i).getName()), own.get(i).getGenericType(), bindings);
        constructor.setAccessible(true);
        return constructor.newInstance(values);
      }
      throw new Unconvertible("no constructor of " + raw.getName() + " takes its fields");
    } catch (ReflectiveOperationException | RuntimeException failure) {
      if (failure instanceof Unconvertible) throw (Unconvertible) failure;
      throw new Unconvertible("cannot construct " + raw.getName());
    }
  }

  private static Object key(String key, Type type, Map<TypeVariable<?>, Type> bindings) {
    Class<?> raw = raw(type instanceof TypeVariable ? bindings.getOrDefault(type, Object.class) : type);
    if (raw == String.class || raw == Object.class || raw == CharSequence.class) return key;
    if (raw == Integer.class) return Integer.valueOf(key);
    if (raw == Long.class) return Long.valueOf(key);
    if (raw.isEnum()) return fromJson(key, raw, bindings);
    throw new Unconvertible("map key type " + raw.getName());
  }

  private static Object array(Object value, Type component, Map<TypeVariable<?>, Type> bindings) {
    if (!(value instanceof List)) throw new Unconvertible("not an array");
    List<?> list = (List<?>) value;
    Object out = Array.newInstance(raw(component), list.size());
    for (int i = 0; i < list.size(); i++) Array.set(out, i, fromJson(list.get(i), component, bindings));
    return out;
  }

  private static Object instance(Class<?> raw, Class<?> forInterface, Class<?> fallback) {
    try {
      if (raw.isInterface() || Modifier.isAbstract(raw.getModifiers())) {
        if (!raw.isAssignableFrom(forInterface)) throw new Unconvertible("no implementation of " + raw.getName());
        return forInterface.getDeclaredConstructor().newInstance();
      }
      return raw.getDeclaredConstructor().newInstance();
    } catch (ReflectiveOperationException failure) {
      throw new Unconvertible("cannot create " + raw.getName() + " (" + fallback.getSimpleName() + ")");
    }
  }

  static Class<?> raw(Type type) {
    if (type instanceof Class) return (Class<?>) type;
    if (type instanceof ParameterizedType) return (Class<?>) ((ParameterizedType) type).getRawType();
    if (type instanceof GenericArrayType) return Array.newInstance(raw(((GenericArrayType) type).getGenericComponentType()), 0).getClass();
    if (type instanceof WildcardType) return raw(((WildcardType) type).getUpperBounds()[0]);
    if (type instanceof TypeVariable) return raw(((TypeVariable<?>) type).getBounds()[0]);
    return Object.class;
  }

  private static Class<?> primitiveOf(Class<?> box) {
    if (box == Boolean.class) return boolean.class;
    if (box == Integer.class) return int.class;
    if (box == Long.class) return long.class;
    if (box == Double.class) return double.class;
    if (box == Float.class) return float.class;
    if (box == Short.class) return short.class;
    if (box == Byte.class) return byte.class;
    return char.class;
  }

  private static Object primitive(Object value, Class<?> type) {
    if (type == boolean.class) { if (value instanceof Boolean) return value; throw new Unconvertible("not a boolean"); }
    if (type == char.class) { if (value instanceof String && ((String) value).length() == 1) return ((String) value).charAt(0); throw new Unconvertible("not one character"); }
    if (!(value instanceof Double)) throw new Unconvertible("not a number");
    double d = (Double) value;
    if (type == double.class) return d;
    if (type == float.class) return (float) d;
    if (d != Math.rint(d)) throw new Unconvertible("not an integer");
    if (type == long.class) { if (Math.abs(d) <= SAFE) return (long) d; throw new Unconvertible("integer out of range"); }
    if (type == int.class) { if (d >= Integer.MIN_VALUE && d <= Integer.MAX_VALUE) return (int) d; throw new Unconvertible("integer out of range"); }
    if (type == short.class) { if (d >= Short.MIN_VALUE && d <= Short.MAX_VALUE) return (short) d; throw new Unconvertible("integer out of range"); }
    if (d >= Byte.MIN_VALUE && d <= Byte.MAX_VALUE) return (byte) d;
    throw new Unconvertible("integer out of range");
  }

  /** A returned control reference as the declared interface: each method is an operation of that port. */
  static Object proxy(Class<?> type, Controls.Reference reference) {
    InvocationHandler handler = (self, method, args) -> {
      if (method.getDeclaringClass() == Object.class) {
        switch (method.getName()) {
          case "equals": return self == args[0];
          case "hashCode": return System.identityHashCode(self);
          default: return type.getName() + " controlled by " + reference.id;
        }
      }
      return ModuleAgent.answer(reference.get(method.getName()), method, args == null ? new Object[0] : args, bindings(type));
    };
    return Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[] {type}, handler);
  }

  /** The type variables of `type`'s supertypes, bound as `type` binds them. */
  static Map<TypeVariable<?>, Type> bindings(Class<?> type) {
    Map<TypeVariable<?>, Type> out = new HashMap<>();
    collect(type, out, new LinkedHashSet<>());
    return out;
  }

  private static void collect(Type type, Map<TypeVariable<?>, Type> out, Set<Class<?>> seen) {
    Class<?> raw = raw(type);
    if (raw == null || !seen.add(raw)) return;
    if (type instanceof ParameterizedType) {
      TypeVariable<?>[] variables = raw.getTypeParameters();
      Type[] args = ((ParameterizedType) type).getActualTypeArguments();
      for (int i = 0; i < variables.length && i < args.length; i++) out.putIfAbsent(variables[i], args[i] instanceof TypeVariable && out.containsKey(args[i]) ? out.get(args[i]) : args[i]);
    }
    for (Type parent : raw.getGenericInterfaces()) collect(parent, out, seen);
    if (raw.getGenericSuperclass() != null) collect(raw.getGenericSuperclass(), out, seen);
  }
}
