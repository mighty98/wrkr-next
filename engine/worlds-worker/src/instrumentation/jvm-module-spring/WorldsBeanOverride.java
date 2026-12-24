package worlds.spring;

import java.util.List;
import org.springframework.beans.factory.config.ConfigurableListableBeanFactory;
import org.springframework.beans.factory.support.BeanDefinitionRegistry;
import org.springframework.context.ApplicationContextInitializer;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.core.env.PropertySource;
import worlds.module.ModuleAgent;

/**
 * The Spring bean override of the JVM module guest. The agent defines this
 * class into the class loader that loads Spring Boot and names it in
 * context.initializer.classes; it is compiled against stand-ins of the
 * Spring interfaces it uses, so the guest carries no Spring jar.
 *
 * Before the context creates any bean, it replaces the one registered bean
 * of each cut's interface with the agent's proxy, which answers from the
 * cut's control port; the real implementation is never constructed. Several
 * beans of the type, a bean registered as an instance rather than a
 * definition, or a method the port cannot honour refuse the cut. Because the
 * agent's property takes precedence over the application's own
 * context.initializer.classes, it first runs the initializers the
 * application names in its other property sources.
 */
public final class WorldsBeanOverride implements ApplicationContextInitializer<ConfigurableApplicationContext> {
  @Override
  public void initialize(ConfigurableApplicationContext context) {
    for (PropertySource<?> source : context.getEnvironment().getPropertySources()) {
      // The system properties hold this initializer; Spring Boot's attached view repeats every other source.
      if ("systemProperties".equals(source.getName()) || "configurationProperties".equals(source.getName())) continue;
      Object names = source.getProperty("context.initializer.classes");
      if (names == null) continue;
      for (String name : names.toString().split(",")) {
        if (name.trim().isEmpty() || name.trim().equals(WorldsBeanOverride.class.getName())) continue;
        try {
          @SuppressWarnings("unchecked") ApplicationContextInitializer<ConfigurableApplicationContext> initializer =
            (ApplicationContextInitializer<ConfigurableApplicationContext>) Class.forName(name.trim(), true, context.getClassLoader()).getDeclaredConstructor().newInstance();
          initializer.initialize(context);
        } catch (ReflectiveOperationException failure) {
          throw new IllegalStateException("The application's context initializer " + name.trim() + " could not be created", failure);
        }
      }
      break;
    }
    context.addBeanFactoryPostProcessor(WorldsBeanOverride::override);
  }

  private static void override(ConfigurableListableBeanFactory factory) {
    List<String[]> cuts = ModuleAgent.springCuts();
    for (String[] cut : cuts) {
      int index = Integer.parseInt(cut[0]);
      Class<?> type = null;
      for (int i = 1; i < cut.length && type == null; i++) {
        try { type = Class.forName(cut[i], false, factory.getBeanClassLoader()); } catch (ClassNotFoundException | LinkageError ignored) { type = null; }
      }
      if (type == null || !type.isInterface()) continue;
      String[] names = factory.getBeanNamesForType(type, true, false);
      if (names.length == 0) continue;
      if (ModuleAgent.beanRefusal(index, type, names.length) != null) continue;
      if (!factory.containsBeanDefinition(names[0]) || !(factory instanceof BeanDefinitionRegistry)) {
        ModuleAgent.refuseBean(index, "the bean " + names[0] + " is registered as an instance, not a definition the guest can replace");
        continue;
      }
      ((BeanDefinitionRegistry) factory).removeBeanDefinition(names[0]);
      factory.registerSingleton(names[0], ModuleAgent.beanProxy(index, type));
    }
  }
}
