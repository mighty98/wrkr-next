// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.core.env;
public abstract class PropertySource<T> {
  public String getName() { throw new UnsupportedOperationException(); }
  public abstract Object getProperty(String name);
}
