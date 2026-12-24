// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.context;
public interface ConfigurableApplicationContext {
  void addBeanFactoryPostProcessor(org.springframework.beans.factory.config.BeanFactoryPostProcessor postProcessor);
  org.springframework.core.env.ConfigurableEnvironment getEnvironment();
  ClassLoader getClassLoader();
}
