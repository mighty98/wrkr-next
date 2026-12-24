// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.beans.factory.config;
public interface ConfigurableListableBeanFactory {
  String[] getBeanNamesForType(Class<?> type, boolean includeNonSingletons, boolean allowEagerInit);
  boolean containsBeanDefinition(String beanName);
  void registerSingleton(String beanName, Object singletonObject);
  ClassLoader getBeanClassLoader();
}
