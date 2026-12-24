<?php
declare(strict_types=1);

/*
 * Worlds module world guest for PHP.
 *
 * Installs every admitted cut at its proven `use` import: a `file://` stream
 * wrapper serves the importer file, when PHP includes it, with each cut
 * clause rebound to a generated stand-in (`use App\Mail\Mailer;` becomes
 * `use Worlds\Cut\C0 as Mailer;` on the same line). Only that importer
 * sees the stand-in; every other file, and the importer's other imports,
 * reach the real code. A stand-in class answers static calls and `new`; a
 * stand-in function answers calls.
 *
 * Loaded with auto_prepend_file, so it holds under the function runner,
 * phpunit, artisan or bin/console. It writes its audit at shutdown.
 */

require_once __DIR__ . '/WorldsControls.php';

final class WorldsModuleGuest
{
    public static ?stdClass $world = null;
    public static ?WorldsControls $controls = null;
    /** @var array<string, int> */
    public static array $installed = [];
    /** @var array<string, int> */
    public static array $escapes = [];
    /** @var array<string, list<stdClass>> importer realpath to its cuts */
    public static array $importers = [];
    /** @var list<stdClass> */
    public static array $cuts = [];
    private static bool $written = false;
    /** How deep this process is inside the tier's shared state (see locked). */
    private static int $depth = 0;
    /** Escapes this process saw since it last saved the shared state. */
    private static array $escapesSeen = [];

    public static function install(string $worldPath): void
    {
        self::installWorld(WorldsJson::parse(file_get_contents($worldPath)));
    }

    /**
     * A module tier: the host's guest plan, with the binding hints discovery
     * proved. Every request of a PHP server is a fresh process state, so the
     * runtime's data lives in a state file beside the audit, held under an
     * exclusive lock for the request, and the audit is rewritten at its end.
     */
    public static function installTier(string $planPath, ?string $bindingsPath, string $root, string $auditPath): void
    {
        $plan = WorldsJson::parse(file_get_contents($planPath));
        $bindings = $bindingsPath && is_file($bindingsPath) ? WorldsJson::parse(file_get_contents($bindingsPath)) : new stdClass();
        $cuts = [];
        foreach ($plan->cuts as $cut) {
            $coordinate = $cut->coordinate;
            $hint = $bindings->{$cut->candidateId} ?? new stdClass();
            $qualified = $hint->qualified ?? ($coordinate->specifier === '\\' ? $coordinate->exportName : $coordinate->specifier . '\\' . $coordinate->exportName);
            $cuts[] = (object) ['candidateId' => $cut->candidateId, 'importerPath' => rtrim($root, '/') . '/' . $coordinate->importer, 'specifier' => $coordinate->specifier, 'exportName' => $coordinate->exportName,
                'form' => $hint->form ?? 'class-import', 'qualified' => $qualified, 'local' => $hint->local ?? $coordinate->exportName, 'controlId' => $cut->controlId, 'operations' => $cut->operations, 'coordinate' => $coordinate];
        }
        self::installWorld((object) ['tier' => true, 'planDigest' => $plan->planDigest, 'auditPath' => $auditPath, 'controls' => $plan->controls, 'arguments' => [], 'cuts' => $cuts]);
        self::$controls->shared = static fn (\Closure $work): mixed => self::locked($work);
        self::locked(static fn () => null);
    }

    /**
     * Runs `$work` with the tier's one shared state: every process of the
     * world (each request of php -S or FPM, each worker of a pool, a server
     * a launcher starts) loads it under an exclusive lock, and saves it with
     * a fresh audit before the lock is released. Installed sites are the most
     * any process rebound; escapes add up.
     */
    public static function locked(\Closure $work): mixed
    {
        if (self::$depth > 0 || empty(self::$world->tier)) return $work();
        $path = self::$world->auditPath;
        $lock = WorldsFileWrapper::bypass(static fn () => fopen($path . '.lock', 'c'));
        if ($lock === false) throw new WorldsControlError('The module tier state lock cannot be opened.');
        WorldsFileWrapper::bypass(static fn () => flock($lock, LOCK_EX));
        self::$depth++;
        try {
            $state = WorldsFileWrapper::bypass(static fn () => is_file($path . '.state') ? unserialize(file_get_contents($path . '.state'), ['allowed_classes' => ['stdClass']]) : null);
            $installed = is_array($state) ? $state['installed'] : [];
            $escapes = is_array($state) ? $state['escapes'] : [];
            if (is_array($state)) self::$controls->importState($state['controls']);
            try { return $work(); }
            finally {
                foreach (self::$installed as $candidate => $sites) $installed[$candidate] = max($installed[$candidate] ?? 0, $sites);
                foreach (self::$escapesSeen as $candidate => $attempts) $escapes[$candidate] = ($escapes[$candidate] ?? 0) + $attempts;
                self::$escapesSeen = [];
                self::$escapes = $escapes;
                $shared = ['controls' => self::$controls->exportState(), 'installed' => $installed, 'escapes' => $escapes];
                WorldsFileWrapper::bypass(static function () use ($path, $shared, $installed) {
                    file_put_contents($path . '.state.tmp', serialize($shared));
                    rename($path . '.state.tmp', $path . '.state');
                    self::writeTierAudit($installed, $shared['escapes']);
                });
            }
        } finally {
            self::$depth--;
            WorldsFileWrapper::bypass(static function () use ($lock) { flock($lock, LOCK_UN); fclose($lock); });
        }
    }

    private static function installWorld(stdClass $world): void
    {
        self::$world = $world;
        self::$controls = new WorldsControls(self::$world->controls, product: true);
        foreach (self::$world->cuts as $index => $cut) {
            $cut->index = $index;
            self::$cuts[$index] = $cut;
            $path = realpath($cut->importerPath) ?: $cut->importerPath;
            self::$importers[$path][] = $cut;
            self::define($cut);
        }
        WorldsFileWrapper::register();
        // The real class or function of a cut, loaded on the importer's behalf, means the importer reached it by another name.
        spl_autoload_register(static function (string $class): void {
            foreach (self::$cuts as $cut) {
                if ($cut->form !== 'class-import' || strcasecmp($cut->qualified, ltrim($class, '\\')) !== 0) continue;
                // The file whose code named the class is the first frame outside this guest.
                foreach (debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS) as $frame) {
                    if (!isset($frame['file']) || $frame['file'] === __FILE__) continue;
                    $file = realpath($frame['file']) ?: $frame['file'];
                    if (isset(self::$importers[$file])) { self::$escapes[$cut->candidateId] = (self::$escapes[$cut->candidateId] ?? 0) + 1; self::$escapesSeen[$cut->candidateId] = (self::$escapesSeen[$cut->candidateId] ?? 0) + 1; self::locked(static fn () => null); }
                    break;
                }
            }
        }, true, true);
        register_shutdown_function(static fn () => self::writeAudit(null));
    }

    /** The stand-in for one cut: a class for a class import, a function for a function import. */
    private static function define(stdClass $cut): void
    {
        $index = (int) $cut->index;
        if ($cut->form === 'function-import') {
            eval("namespace Worlds\\Cut; function f{$index}(...\$args) { return \\WorldsModuleGuest::call({$index}, '\$call', \$args); }");
            return;
        }
        eval("namespace Worlds\\Cut; final class C{$index} {
            private mixed \$pw;
            public static function __callStatic(string \$name, array \$args): mixed { return \\WorldsModuleGuest::call({$index}, \$name, \$args); }
            public function __construct(mixed ...\$args) { \$this->pw = \\WorldsModuleGuest::call({$index}, '\$new', \$args); }
            public function __call(string \$name, array \$args): mixed { return \\WorldsModuleGuest::forward(\$this->pw, \$name, \$args); }
            public function __get(string \$name): mixed { return \\WorldsModuleGuest::read(\$this->pw, \$name); }
        }");
    }

    public static function reference(int $index): WorldsReference
    {
        return self::$controls->hydrate((object) ['$control' => self::$cuts[$index]->controlId]);
    }

    public static function call(int $index, string $operation, array $args): mixed
    {
        return self::reference($index)->pwInvoke($operation, WorldsControls::callArguments($args));
    }

    /** A method call on a constructed stand-in goes to the reference its `$new` outcome returned. */
    public static function forward(mixed $value, string $name, array $args): mixed
    {
        if (!($value instanceof WorldsReference)) throw new WorldsControlError("A controlled constructor returned plain data, which has no method {$name}.");
        return $value->{$name}(...$args);
    }

    public static function read(mixed $value, string $name): mixed
    {
        if ($value instanceof WorldsReference) return $value->{$name};
        if (is_array($value) && array_key_exists($name, $value)) return $value[$name];
        throw new WorldsControlError("A controlled constructor returned no property {$name}.");
    }

    /** The importer's source with each cut `use` clause rebound to its stand-in, line for line. */
    public static function rewrite(string $source, array $cuts): string
    {
        $tokens = token_get_all($source);
        $out = '';
        $count = count($tokens);
        $classDepth = [];
        $depth = 0;
        $pendingClass = false;
        for ($i = 0; $i < $count; $i++) {
            $token = $tokens[$i];
            $text = is_array($token) ? $token[1] : $token;
            $id = is_array($token) ? $token[0] : null;
            if (in_array($id, [T_CLASS, T_TRAIT, T_INTERFACE, T_ENUM], true)) $pendingClass = true;
            if ($text === '{' || $id === T_CURLY_OPEN || $id === T_DOLLAR_OPEN_CURLY_BRACES) { $depth++; if ($pendingClass) { $classDepth[] = $depth; $pendingClass = false; } }
            if ($text === '}') { if ($classDepth && end($classDepth) === $depth) array_pop($classDepth); $depth--; }
            if ($text === ';' && $pendingClass) $pendingClass = false;
            if ($id !== T_USE || $classDepth || self::previousIs($tokens, $i, ')')) { $out .= $text; continue; }
            // One whole `use` statement: its kind, its clauses and where it ends.
            $end = $i;
            while ($end < $count && $tokens[$end] !== ';') $end++;
            $statement = '';
            for ($j = $i; $j <= $end && $j < $count; $j++) $statement .= is_array($tokens[$j]) ? $tokens[$j][1] : $tokens[$j];
            $clauses = self::clauses($statement);
            $changed = false;
            $rendered = [];
            foreach ($clauses['items'] as $item) {
                foreach ($cuts as $cut) {
                    if (strcasecmp($cut->qualified, $item['name']) === 0 && $clauses['kind'] === ($cut->form === 'function-import' ? 'function' : 'class')) {
                        $item['name'] = $cut->form === 'function-import' ? "Worlds\\Cut\\f{$cut->index}" : "Worlds\\Cut\\C{$cut->index}";
                        $item['alias'] ??= $item['local'];
                        self::$installed[$cut->candidateId] = (self::$installed[$cut->candidateId] ?? 0) + 1;
                        $changed = true;
                    }
                }
                $rendered[] = $item['name'] . ($item['alias'] !== null ? ' as ' . $item['alias'] : '');
            }
            if (!$changed) { $out .= $text; continue; }
            $out .= 'use ' . ($clauses['kind'] === 'function' ? 'function ' : ($clauses['kind'] === 'const' ? 'const ' : '')) . implode(', ', $rendered) . ';' . str_repeat("\n", substr_count($statement, "\n"));
            $i = $end;
        }
        return $out;
    }

    private static function previousIs(array $tokens, int $index, string $value): bool
    {
        for ($j = $index - 1; $j >= 0; $j--) {
            if (is_array($tokens[$j]) && in_array($tokens[$j][0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) continue;
            return (is_array($tokens[$j]) ? $tokens[$j][1] : $tokens[$j]) === $value;
        }
        return false;
    }

    /** @return array{kind: string, items: list<array{name: string, alias: ?string, local: string}>} */
    private static function clauses(string $statement): array
    {
        $body = trim(preg_replace('/^use\s+|;$/i', '', trim(preg_replace('#/\*.*?\*/|//[^\n]*|\#[^\n\[][^\n]*#s', '', $statement))));
        $kind = 'class';
        if (preg_match('/^(function|const)\s+/i', $body, $match)) { $kind = strtolower($match[1]); $body = substr($body, strlen($match[0])); }
        $items = [];
        if (preg_match('/^(.*?)\\\\?\{(.*)\}$/s', $body, $group)) {
            $prefix = trim($group[1], " \\\t\n");
            foreach (explode(',', $group[2]) as $part) if (trim($part) !== '') $items[] = self::clause($prefix . '\\' . trim($part));
        } else {
            foreach (explode(',', $body) as $part) if (trim($part) !== '') $items[] = self::clause(trim($part));
        }
        return ['kind' => $kind, 'items' => $items];
    }

    private static function clause(string $text): array
    {
        $parts = preg_split('/\s+as\s+/i', trim($text));
        $name = ltrim(preg_replace('/\s+/', '', $parts[0]), '\\');
        $segments = explode('\\', $name);
        return ['name' => $name, 'alias' => isset($parts[1]) ? trim($parts[1]) : null, 'local' => end($segments)];
    }

    public static function writeAudit(?array $result): void
    {
        if (self::$world === null) return;
        if (!empty(self::$world->tier)) { self::locked(static fn () => null); return; }
        if (self::$written) return;
        self::$written = true;
        WorldsFileWrapper::unregister();
        $body = ['kind' => 'WorldsModuleGuestAudit', 'version' => 1, 'guest' => 'php', 'loads' => 1, 'installed' => (object) self::$installed, 'escapes' => (object) self::$escapes,
            'control' => self::$controls->audit(), 'result' => $result];
        file_put_contents(self::$world->auditPath, WorldsJson::stringify($body));
    }

    /** The tier audit of the shared state, written atomically (the caller holds the lock). */
    private static function writeTierAudit(array $sites, array $attempts): void
    {
        $installed = []; $refused = []; $escapes = [];
        foreach (self::$cuts as $cut) {
            if (($sites[$cut->candidateId] ?? 0) > 0) $installed[] = ['candidateId' => $cut->candidateId, 'sites' => $sites[$cut->candidateId], 'method' => 'use-rebind'];
            else $refused[] = ['candidateId' => $cut->candidateId, 'reason' => "Its importer {$cut->coordinate->importer} was never included, so its use clause was never rebound."];
            if (($attempts[$cut->candidateId] ?? 0) > 0) $escapes[] = ['coordinate' => $cut->coordinate, 'attempts' => $attempts[$cut->candidateId]];
        }
        $body = ['kind' => 'WorldsModuleGuestAudit', 'version' => 1, 'planDigest' => self::$world->planDigest, 'guest' => ['language' => 'php', 'mechanism' => 'module-loader', 'runtime' => 'php-' . PHP_MAJOR_VERSION . '.' . PHP_MINOR_VERSION],
            'installed' => $installed, 'refused' => $refused, 'audit' => self::$controls->audit(), 'escapes' => $escapes];
        file_put_contents(self::$world->auditPath . '.tmp', WorldsJson::stringify($body));
        rename(self::$world->auditPath . '.tmp', self::$world->auditPath);
    }

    /** The primary script, when it is an importer: PHP opens it before this guest runs, so the guest includes it rewritten instead. */
    public static function primaryImporter(): ?string
    {
        $primary = $_SERVER['SCRIPT_FILENAME'] ?? null;
        $real = is_string($primary) ? realpath($primary) : false;
        return $real !== false && isset(self::$importers[$real]) ? $real : null;
    }
}

/** A `file://` wrapper that rewrites only the included importers and passes everything else to the native wrapper. */
final class WorldsFileWrapper
{
    /** @var resource|null */
    public $context;
    /** @var resource|null */
    private $handle = null;
    /** @var resource|null */
    private $directory = null;
    private static bool $active = false;

    public static function register(): void
    {
        if (self::$active) return;
        stream_wrapper_unregister('file');
        stream_wrapper_register('file', self::class);
        self::$active = true;
    }

    public static function unregister(): void
    {
        if (!self::$active) return;
        stream_wrapper_restore('file');
        self::$active = false;
    }

    private static int $bypassed = 0;

    private static function native(callable $operation): mixed { return self::bypass($operation); }

    /** Runs file operations of the guest itself on the native wrapper (nested calls stay native). */
    public static function bypass(callable $operation): mixed
    {
        $active = self::$active;
        if (self::$bypassed++ === 0) self::unregister();
        try { return $operation(); } finally { if (--self::$bypassed === 0 && $active) self::register(); }
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$openedPath): bool
    {
        // PHP passes STREAM_OPEN_FOR_INCLUDE (0x80, not exposed to userland) when include or require opens the file.
        $including = (bool) ($options & 0x80);
        $real = self::native(fn () => realpath($path));
        if ($including && $real !== false && isset(WorldsModuleGuest::$importers[$real])) {
            $source = self::native(fn () => file_get_contents($real));
            if ($source === false) return false;
            $this->handle = fopen('php://memory', 'w+b');
            fwrite($this->handle, WorldsModuleGuest::rewrite($source, WorldsModuleGuest::$importers[$real]));
            rewind($this->handle);
            $openedPath = $real;
            return true;
        }
        $handle = self::native(fn () => $this->context ? @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH), $this->context) : @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH)));
        if ($handle === false) return false;
        $this->handle = $handle;
        if ($options & STREAM_USE_PATH) $openedPath = $path;
        return true;
    }

    public function stream_read(int $count): string|false { return fread($this->handle, $count); }
    public function stream_write(string $data): int|false { return fwrite($this->handle, $data); }
    public function stream_eof(): bool { return feof($this->handle); }
    public function stream_tell(): int|false { return ftell($this->handle); }
    public function stream_seek(int $offset, int $whence = SEEK_SET): bool { return fseek($this->handle, $offset, $whence) === 0; }
    public function stream_flush(): bool { return fflush($this->handle); }
    public function stream_close(): void { if ($this->handle) fclose($this->handle); }
    public function stream_stat(): array|false { return fstat($this->handle); }
    public function stream_lock(int $operation): bool { return $operation ? flock($this->handle, $operation) : true; }
    public function stream_truncate(int $size): bool { return ftruncate($this->handle, $size); }
    public function stream_set_option(int $option, int $arg1, ?int $arg2): bool { return false; }
    public function stream_cast(int $as) { return $this->handle; }
    public function stream_metadata(string $path, int $option, mixed $value): bool
    {
        return self::native(fn () => match ($option) {
            STREAM_META_TOUCH => touch($path, ...((array) $value)),
            STREAM_META_OWNER_NAME, STREAM_META_OWNER => chown($path, $value),
            STREAM_META_GROUP_NAME, STREAM_META_GROUP => chgrp($path, $value),
            STREAM_META_ACCESS => chmod($path, $value),
            default => false,
        });
    }
    public function url_stat(string $path, int $flags): array|false
    {
        return self::native(fn () => ($flags & STREAM_URL_STAT_QUIET) ? @(($flags & STREAM_URL_STAT_LINK) ? lstat($path) : stat($path)) : (($flags & STREAM_URL_STAT_LINK) ? lstat($path) : stat($path)));
    }
    public function unlink(string $path): bool { return self::native(fn () => unlink($path)); }
    public function rename(string $from, string $to): bool { return self::native(fn () => rename($from, $to)); }
    public function mkdir(string $path, int $mode, int $options): bool { return self::native(fn () => mkdir($path, $mode, (bool) ($options & STREAM_MKDIR_RECURSIVE))); }
    public function rmdir(string $path, int $options): bool { return self::native(fn () => rmdir($path)); }
    public function dir_opendir(string $path, int $options): bool { $this->directory = self::native(fn () => opendir($path)); return $this->directory !== false; }
    public function dir_readdir(): string|false { return readdir($this->directory); }
    public function dir_rewinddir(): bool { rewinddir($this->directory); return true; }
    public function dir_closedir(): bool { closedir($this->directory); return true; }
}

$worldsWorld = getenv('WORLDS_MODULE_WORLD');
$worldsPlan = getenv('WORLDS_MODULE_PLAN');
if (is_string($worldsWorld) && $worldsWorld !== '') WorldsModuleGuest::install($worldsWorld);
elseif (is_string($worldsPlan) && $worldsPlan !== '' && is_file($worldsPlan)) {
    WorldsModuleGuest::installTier($worldsPlan, getenv('WORLDS_MODULE_BINDINGS') ?: null, getenv('WORLDS_MODULE_ROOT') ?: getcwd(), (string) getenv('WORLDS_MODULE_AUDIT'));
    // The primary script was opened before this guest: include it through the wrapper here, at global scope, and end the request with it.
    // Under the world's router the guest loads first and the router includes the application's own.
    if (!defined('WORLDS_ROUTER') && ($worldsPrimary = WorldsModuleGuest::primaryImporter()) !== null) {
        unset($worldsWorld, $worldsPlan);
        require $worldsPrimary;
        exit(0);
    }
}
unset($worldsWorld, $worldsPlan);
