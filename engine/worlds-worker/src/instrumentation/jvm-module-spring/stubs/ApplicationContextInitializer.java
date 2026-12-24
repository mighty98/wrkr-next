// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.context;
public interface ApplicationContextInitializer<C extends ConfigurableApplicationContext> { void initialize(C applicationContext); }
