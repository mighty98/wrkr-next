// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.core.env;
public class MutablePropertySources implements PropertySources {
  @Override public java.util.Iterator<PropertySource<?>> iterator() { throw new UnsupportedOperationException(); }
}
