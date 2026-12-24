<?php
declare(strict_types=1);

/*
 * Enters one function of a PHP module world and records what it returned.
 *
 *   php worlds_module_runner.php ROOT ENTRY_PATH SYMBOL
 *
 * The guest is already installed through auto_prepend_file. With Composer
 * the autoloader is loaded first; the entry file is required by its path, its
 * function (in whatever namespace the file declares) is called with the
 * plan's arguments (control markers become references), and the result is
 * written with the guest audit.
 */

[, $root, $entryPath, $symbol] = $argv;
$result = null;
try {
    chdir($root);
    if (is_file($root . '/vendor/autoload.php')) require $root . '/vendor/autoload.php';
    $entry = realpath($root . '/' . $entryPath);
    require $entry;
    $target = null;
    foreach (get_defined_functions()['user'] as $name) {
        $short = strtolower(substr($name, (int) strrpos('\\' . $name, '\\')));
        $reflection = new ReflectionFunction($name);
        if ($short === strtolower($symbol) && realpath((string) $reflection->getFileName()) === $entry) $target = $reflection;
    }
    if ($target === null) throw new RuntimeException("The entry file defines no function {$symbol}.");
    $controls = WorldsModuleGuest::$controls;
    $controls->enter('execute');
    $arguments = $controls->hydrate(WorldsModuleGuest::$world->arguments);
    $value = $target->invoke(...$arguments);
    $internal = WorldsJson::fromProduct($value);
    $text = WorldsJson::stringify($internal);
    if ($text instanceof WorldsUndefined) $result = ['completed' => true, 'value' => null, 'error' => null];
    else {
        try { WorldsJson::canonical($internal); $result = ['completed' => true, 'value' => $internal, 'error' => null]; }
        catch (InvalidArgumentException) { $result = ['completed' => false, 'value' => null, 'error' => 'The entry returned a value that is not JSON: ' . get_debug_type($value) . '.']; }
    }
} catch (Throwable $error) {
    $result = ['completed' => false, 'value' => null, 'error' => get_class($error) . ': ' . $error->getMessage()];
}
WorldsModuleGuest::writeAudit($result);
