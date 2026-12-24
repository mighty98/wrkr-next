PHP_ARG_ENABLE([worlds_observer], [whether to enable Worlds PHP function observation], [AS_HELP_STRING([--enable-worlds_observer], [Enable bounded user-function entry observation])], [no])
if test "$PHP_WORLDS_OBSERVER" != "no"; then
  PHP_NEW_EXTENSION([worlds_observer], [worlds_observer.c], [$ext_shared])
fi
