// Compile-only stand-in for Spring's type of the same name; never packaged.
package org.springframework.beans.factory.config;
public interface BeanFactoryPostProcessor { void postProcessBeanFactory(ConfigurableListableBeanFactory beanFactory); }
