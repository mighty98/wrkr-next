<?php
// The PHP guest of the call protocol (guests.js says what it is asked and what it answers).
//
// It loads one file of a checked-out tree, says what its functions read, gives them functions, calls them, and writes
// what came back. It decides nothing: which inputs, which sequences and what a difference means is worked out in
// JavaScript.
//
// PHP does not say when a value is compared, and a declared type refuses a stand-in. So a shape comes from the types, and
// from the function's own tokens: which keys, fields and methods it asks of an argument, and what it compares them with.
//
// Every file of the project is turned while it is loaded: its calls of the clock, of chance, of files, programs and the
// network go to Held, which holds them still or refuses them. PHP 8.1 or later, no extension needed.

namespace Wrkr;

error_reporting(0);
ini_set('display_errors', '0');
ini_set('memory_limit', '1G');
date_default_timezone_set('UTC');

final class Stop extends \Error {}
final class Ended extends \Error {}
final class Absent {}

const NOW = 1736942400; // 2025-01-15 12:00 UTC
const SEED = 0x2f6b3a1d;

function ln(): ?array { $l = fgets(\STDIN); return $l === false ? null : json_decode($l, true, 512, JSON_BIGINT_AS_STRING); }
function put(array $row): void { fwrite(\STDOUT, json_encode($row, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES, 512) . "\n"); }
function simple(mixed $v): bool { return $v === null || is_scalar($v); }

// ---- what the outside answers ----

final class Held {
    public static array $asked = [];
    public static string $work = '';
    public static string $temp = '';
    public static int $slept = 0;
    /** Functions of PHP that the project's code gets from here. */
    public const TURNED = ['time', 'microtime', 'hrtime', 'date', 'gmdate', 'mktime', 'strtotime', 'getdate', 'localtime', 'sleep', 'usleep', 'rand', 'mt_rand', 'random_int', 'random_bytes', 'uniqid', 'lcg_value', 'openssl_random_pseudo_bytes',
        'file_put_contents', 'fopen', 'unlink', 'rename', 'mkdir', 'rmdir', 'copy', 'touch', 'chmod', 'symlink', 'link', 'move_uploaded_file',
        'exec', 'shell_exec', 'system', 'passthru', 'proc_open', 'popen', 'mail', 'fsockopen', 'pfsockopen', 'stream_socket_client', 'curl_exec', 'curl_multi_exec', 'file_get_contents', 'file', 'get_headers', 'gethostbyname', 'dns_get_record'];

    public static function note(string $name, array $with): void { if (count(self::$asked) < 5000) self::$asked[] = ['call' => $name, 'with' => array_map(fn ($x) => ser($x), $with)]; }

    public static function again(): void { self::$asked = []; self::$slept = 0; mt_srand(SEED); srand(SEED); }

    public static function __callStatic(string $f, array $a): mixed {
        $now = NOW + self::$slept;
        switch ($f) {
            case 'time': return $now;
            case 'microtime': return ($a[0] ?? false) ? (float) $now : "0.00000000 $now";
            case 'hrtime': return ($a[0] ?? false) ? (1000 + self::$slept) * 1000000000 : [1000 + self::$slept, 0];
            case 'date': case 'gmdate': return $f($a[0], $a[1] ?? $now);
            case 'getdate': case 'localtime': $a[0] ??= $now; return $f(...$a);
            case 'mktime': return count($a) < 6 ? mktime(...($a + array_map('intval', explode(' ', date('H i s n j Y', $now))))) : mktime(...$a);
            case 'strtotime': return strtotime($a[0], $a[1] ?? $now);
            case 'sleep': case 'usleep': self::note('sleep', $a); self::$slept += $f === 'sleep' ? $a[0] : intdiv($a[0], 1000000); return $f === 'sleep' ? 0 : null;
            case 'rand': case 'mt_rand': return $a ? mt_rand(min($a), max($a)) : mt_rand();
            case 'random_int': return mt_rand($a[0], $a[1]);
            case 'lcg_value': return mt_rand() / mt_getrandmax();
            case 'random_bytes': case 'openssl_random_pseudo_bytes': $b = ''; for ($i = 0; $i < $a[0]; $i++) $b .= chr(mt_rand(0, 255)); return $b;
            case 'uniqid': return ($a[0] ?? '') . sprintf('%08x%05x', $now, mt_rand(0, 0xfffff));
            case 'exec': case 'shell_exec': case 'system': case 'passthru': case 'proc_open': case 'popen': case 'mail': self::note($f === 'mail' ? 'mail' : 'start a program', $f === 'mail' ? $a : [$a[0]]); return false;
            case 'fsockopen': case 'pfsockopen': case 'stream_socket_client': case 'gethostbyname': case 'dns_get_record': self::note('connect', array_slice($a, 0, 2)); return false;
            case 'curl_exec': case 'curl_multi_exec': self::note('request', [curl_getinfo($a[0], CURLINFO_EFFECTIVE_URL)]); return false;
        }
        if (in_array($f, ['fopen', 'file_get_contents', 'file', 'get_headers', 'copy'], true) && preg_match('~^(https?|ftp|ssh2)://~i', (string) $a[0])) { self::note('request', [$a[0]]); return false; }
        $written = ['file_put_contents' => [0], 'unlink' => [0], 'rename' => [0, 1], 'mkdir' => [0], 'rmdir' => [0], 'copy' => [1], 'touch' => [0], 'chmod' => [0], 'symlink' => [1], 'link' => [1], 'move_uploaded_file' => [1], 'fopen' => preg_match('/[waxc+]/', (string) ($a[1] ?? 'r')) ? [0] : []][$f] ?? [];
        foreach ($written as $i) if (!self::inside((string) $a[$i])) return false;
        return $f(...$a);
    }

    public static function inside(string $path): bool {
        if (preg_match('~^php://|^(/dev/null|nul)$~i', $path)) return true;
        $at = preg_match('~^([a-z]:)?[\\\\/]~i', $path) ? $path : self::$work . "/$path";
        $up = dirname($at);
        while (!is_dir($up) && $up !== dirname($up)) $up = dirname($up);
        return str_starts_with(str_replace('\\', '/', realpath($up)) . '/', str_replace('\\', '/', self::$temp) . '/');
    }

    public static function end(mixed $status = null): never { throw new Ended(is_string($status) ? $status : "exit($status)"); }
}

/** Reads every file as it is, and the project's PHP turned: `time()` becomes `\Wrkr\Held::time()`. */
final class Source {
    public $context;
    private $h;
    private $d;

    private static function real(callable $do): mixed { stream_wrapper_restore('file'); try { return $do(); } finally { stream_wrapper_unregister('file'); stream_wrapper_register('file', self::class); } }

    public static function on(): void { stream_wrapper_unregister('file'); stream_wrapper_register('file', self::class); }

    public static function turn(string $code): string {
        $out = '';
        $all = \PhpToken::tokenize($code);
        $near = function (int $i, int $by) use ($all): ?\PhpToken { for ($i += $by; isset($all[$i]); $i += $by) if (!$all[$i]->isIgnorable()) return $all[$i]; return null; };
        foreach ($all as $i => $t) {
            $name = strtolower(ltrim($t->text, '\\'));
            if ($t->is([T_STRING, T_NAME_FULLY_QUALIFIED]) && in_array($name, Held::TURNED, true) && $near($i, 1)?->text === '(' && !$near($i, -1)?->is([T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR, T_DOUBLE_COLON, T_FUNCTION, T_NEW, T_CONST, '&'])) $out .= "\\Wrkr\\Held::$name";
            elseif ($t->is([T_STRING, T_NAME_FULLY_QUALIFIED]) && in_array($name, ['datetime', 'datetimeimmutable'], true) && $near($i, -1)?->is(T_NEW)) $out .= $name === 'datetime' ? '\Wrkr\Today' : '\Wrkr\TodayStill';
            elseif ($t->is(T_EXIT)) $out .= $near($i, 1)?->text === '(' ? '\Wrkr\Held::end' : '\Wrkr\Held::end()';
            else $out .= $t->text;
        }
        return $out;
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$opened): bool {
        $this->h = self::real(function () use ($path, $mode, $options) {
            if (($options & 128) && str_starts_with(str_replace('\\', '/', (string) realpath($path)), ROOT_AT) && !str_contains($path, '/vendor/')) { $h = fopen('php://memory', 'w+'); fwrite($h, self::turn(file_get_contents($path))); rewind($h); return $h; }
            return $this->context ? @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH), $this->context) : @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH));
        });
        return (bool) $this->h;
    }

    public function stream_read(int $n): string|false { return fread($this->h, $n); }
    public function stream_write(string $s): int { return (int) fwrite($this->h, $s); }
    public function stream_eof(): bool { return feof($this->h); }
    public function stream_close(): void { fclose($this->h); }
    public function stream_flush(): bool { return fflush($this->h); }
    public function stream_tell(): int { return ftell($this->h); }
    public function stream_seek(int $to, int $from): bool { return fseek($this->h, $to, $from) === 0; }
    public function stream_stat(): array|false { return fstat($this->h); }
    public function stream_lock(int $op): bool { return $op === 0 || flock($this->h, $op); }
    public function stream_truncate(int $n): bool { return ftruncate($this->h, $n); }
    public function stream_set_option(int $o, int $a, ?int $b): bool { return false; }
    public function stream_metadata(string $p, int $o, mixed $v): bool { return self::real(fn () => $o === STREAM_META_TOUCH ? touch($p, ...$v) : ($o === STREAM_META_ACCESS ? chmod($p, $v) : false)); }
    public function url_stat(string $p, int $flags): array|false { return self::real(fn () => $flags & STREAM_URL_STAT_LINK ? @lstat($p) : @stat($p)); }
    public function unlink(string $p): bool { return self::real(fn () => unlink($p)); }
    public function rename(string $a, string $b): bool { return self::real(fn () => rename($a, $b)); }
    public function mkdir(string $p, int $m, int $o): bool { return self::real(fn () => mkdir($p, $m, (bool) ($o & STREAM_MKDIR_RECURSIVE))); }
    public function rmdir(string $p, int $o): bool { return self::real(fn () => rmdir($p)); }
    public function dir_opendir(string $p, int $o): bool { return (bool) ($this->d = self::real(fn () => opendir($p))); }
    public function dir_readdir(): string|false { return readdir($this->d); }
    public function dir_rewinddir(): bool { rewinddir($this->d); return true; }
    public function dir_closedir(): bool { closedir($this->d); return true; }
}

class Today extends \DateTime { public function __construct(string $t = 'now', ?\DateTimeZone $z = null) { parent::__construct('@' . (NOW + Held::$slept)); if ($z) $this->setTimezone($z); else $this->setTimezone(new \DateTimeZone('UTC')); if ($t !== 'now' && $t !== '') { $x = date_parse($t); empty($x['relative']) && $x['year'] !== false ? parent::__construct($t, $z) : $this->modify($t); } } }
class TodayStill extends \DateTimeImmutable { public function __construct(string $t = 'now', ?\DateTimeZone $z = null) { $d = new Today($t, $z); parent::__construct($d->format('Y-m-d H:i:s.u'), $d->getTimezone()); } }

// ---- what came back ----

function ser(mixed $v, array $stack = [], int $d = 0): mixed {
    if ($v === null || is_bool($v)) return $v;
    if (is_int($v)) return abs($v) <= 2 ** 53 ? $v : ['$' => 'bigint', 'v' => (string) $v];
    if (is_float($v)) return is_finite($v) ? $v : ['$' => (string) $v];
    if (is_string($v)) return preg_match('//u', $v) ? (strlen($v) > 20000 ? substr($v, 0, 20000) . '...(' . strlen($v) . ')' : $v) : ['$' => 'bytes', 'v' => base64_encode(substr($v, 0, 6000))];
    if (is_resource($v)) return ['$' => 'resource'];
    static $parts = 0;
    $parts = $d ? $parts + 1 : 0;
    if ($d > 10 || $parts > 2000) return ['$' => 'deep']; // things that point at each other have no end
    if (is_array($v)) { $out = []; foreach (array_slice($v, 0, 500, true) as $k => $x) $out[$k] = ser($x, $stack, $d + 1); return $out ?: ($v === [] ? [] : (object) []); }
    if (in_array($v, $stack, true)) return ['$' => 'circular'];
    $stack[] = $v;
    if ($v instanceof \Closure) return ['$' => 'function', 'name' => ''];
    if ($v instanceof Given) return ser($v->fields, $stack, $d + 1) ?: (object) [];
    if ($v instanceof Recorded) return ['$' => 'given'];
    if ($v instanceof \Throwable) return ['$' => 'Error'] + fault($v);
    if ($v instanceof \DateTimeInterface) return ['$' => 'Date', 'v' => $v->format('Y-m-d\TH:i:s.vP')];
    if ($v instanceof \UnitEnum) return ['$' => (new \ReflectionClass($v))->getShortName(), 'v' => $v->name];
    $c = new \ReflectionObject($v);
    $name = $c->isAnonymous() ? 'object' : $c->getShortName();
    if ($v instanceof \Generator || $v instanceof \Iterator) { $l = []; foreach ($v as $k => $x) { $l[] = is_int($k) ? ser($x, $stack, $d + 1) : [ser($k), ser($x, $stack, $d + 1)]; if (count($l) >= 300) break; } return ['$' => 'iterator', 'v' => $l]; }
    // What an object shows: its public fields, and those it has a method to read.
    $shown = [];
    foreach (get_object_vars($v) as $k => $x) $shown[$k] = ser($x, $stack, $d + 1);
    for ($up = $c; $up; $up = $up->getParentClass()) foreach ($up->getProperties() as $p) {
        $k = $p->getName();
        if (isset($shown[$k]) || $p->isStatic() || $p->isPublic()) continue;
        foreach (['get' . ucfirst($k), 'is' . ucfirst($k), $k] as $m) if ($c->hasMethod($m) && $c->getMethod($m)->isPublic()) { $shown[$k] = $p->isInitialized($v) ? ser($p->getValue($v), $stack, $d + 1) : null; break; }
    }
    if (!$shown && $v instanceof \Stringable) try { return ['$' => $name, 'v' => (string) $v]; } catch (\Throwable) { /* it has no text now */ }
    ksort($shown);
    return ['$' => $name, 'v' => $shown ?: (object) []];
}

function fault(\Throwable $e): array { return ['name' => (new \ReflectionClass($e))->getShortName(), 'message' => substr($e->getMessage(), 0, 2000)]; }

// ---- what the code is given ----

interface Recorded {}

/** An object with the fields the code reads; one that is a function is called. */
final class Given implements \ArrayAccess {
    public function __construct(public array $fields) {}
    public function __get(string $k): mixed { return $this->fields[$k] ?? null; }
    public function __set(string $k, mixed $v): void { $this->fields[$k] = $v; }
    public function __isset(string $k): bool { return isset($this->fields[$k]); }
    public function __unset(string $k): void { unset($this->fields[$k]); }
    public function __call(string $k, array $a): mixed { if (!($this->fields[$k] ?? null) instanceof \Closure) throw new \Error("Call to undefined method $k()"); return ($this->fields[$k])(...$a); }
    public function offsetExists(mixed $k): bool { return isset($this->fields[$k]); }
    public function offsetGet(mixed $k): mixed { return $this->fields[$k] ?? null; }
    public function offsetSet(mixed $k, mixed $v): void { $this->fields[$k] = $v; }
    public function offsetUnset(mixed $k): void { unset($this->fields[$k]); }
}

final class Guest {
    public static array $handed = [];
    public static ?\Closure $use = null;
    public static ?\Closure $state = null;

    /** A function that notes each call and answers in turn, the last answer for every call after; `$of` is what its type says it answers. */
    public static function given(array $spec, ?\ReflectionType $of = null): \Closure {
        $n = 0;
        return function (...$args) use ($spec, $of, &$n) {
            $name = $spec['$f'];
            $answers = $spec['a'] ?? [];
            if ($n > 1000) throw new \RuntimeException("$name was called more than 1000 times");
            $x = $answers ? $answers[min($n, count($answers) - 1)] : null;
            $n++;
            Held::note($name, $args);
            foreach ($args as $i => $v) if ($v instanceof \Closure) { $k = "$name#" . ($i + 1); for ($m = 2; isset(self::$handed[$k]); $m++) $k = "$name#" . ($i + 1) . ".$m"; self::$handed[$k] = $v; }
            if (is_array($x) && array_key_exists('$later', $x)) $x = $x['$later'];
            if (is_array($x) && ($x['$throw'] ?? 0) === 1) throw new \RuntimeException("$name failed");
            return self::make($x, $of);
        };
    }

    /** An implementation of an interface (or of what an abstract class leaves open) that notes what it is asked. */
    public static function stub(\ReflectionClass $c, array $fields): object {
        $body = '';
        foreach ($c->getMethods() as $m) {
            if (!$m->isAbstract() || $m->isStatic()) continue;
            $params = implode(', ', array_map(fn ($p) => ($p->hasType() ? self::written($p->getType()) . ' ' : '') . ($p->isPassedByReference() ? '&' : '') . ($p->isVariadic() ? '...' : '') . '$' . $p->getName() . ($p->isOptional() && !$p->isVariadic() ? ' = ' . ($p->isDefaultValueAvailable() && simple($p->getDefaultValue()) ? var_export($p->getDefaultValue(), true) : 'null') : ''), $m->getParameters()));
            $r = $m->getReturnType() ?? (method_exists($m, 'getTentativeReturnType') ? $m->getTentativeReturnType() : null);
            $void = $r instanceof \ReflectionNamedType && in_array($r->getName(), ['void', 'never'], true);
            $body .= 'public function ' . $m->getName() . "($params)" . ($r ? ': ' . self::written($r) : '') . ' { ' . ($void ? '' : 'return ') . '\Wrkr\Guest::ask($this->wrkr, ' . var_export($m->getName(), true) . ', func_get_args(), $this, ' . var_export($c->getName(), true) . '); } ';
        }
        $head = $c->isInterface() ? "implements \\{$c->getName()}, \\Wrkr\\Recorded" : "extends \\{$c->getName()} implements \\Wrkr\\Recorded";
        $made = eval("return new class $head { public \$wrkr; public function __construct() {} $body };");
        $made->wrkr = new \ArrayObject(['fields' => $fields, 'made' => []]);
        return $made;
    }

    public static function ask(\ArrayObject $of, string $name, array $args, object $self, string $class): mixed {
        $made = $of['made'];
        $made[$name] ??= self::given($of['fields'][$name] ?? ['$f' => $name, 'a' => [null]], (new \ReflectionMethod($class, $name))->getReturnType());
        $of['made'] = $made;
        $r = $made[$name](...$args);
        $t = (new \ReflectionMethod($class, $name))->getReturnType();
        return $t instanceof \ReflectionNamedType && in_array($t->getName(), ['static', 'self'], true) && $r === null ? $self : $r;
    }

    private static function written(\ReflectionType $t): string {
        if ($t instanceof \ReflectionNamedType) return ($t->allowsNull() && !in_array($t->getName(), ['null', 'mixed'], true) ? '?' : '') . ($t->isBuiltin() || in_array($t->getName(), ['static', 'self'], true) ? $t->getName() : "\\{$t->getName()}");
        return implode($t instanceof \ReflectionUnionType ? '|' : '&', array_map(fn ($x) => $x instanceof \ReflectionNamedType ? ($x->isBuiltin() ? $x->getName() : "\\{$x->getName()}") : '(' . self::written($x) . ')', $t->getTypes()));
    }

    /** The one type among several that says most: a class before a list before a text. */
    private static function named(?\ReflectionType $t): ?\ReflectionNamedType {
        if ($t === null || $t instanceof \ReflectionNamedType) return $t;
        $all = array_values(array_filter($t->getTypes(), fn ($x) => $x instanceof \ReflectionNamedType && $x->getName() !== 'null'));
        usort($all, fn ($a, $b) => $a->isBuiltin() <=> $b->isBuiltin());
        return $all[0] ?? null;
    }

    /** A value from what JSON says of it, as a type asks for it. */
    public static function make(mixed $x, ?\ReflectionType $type = null): mixed {
        if (is_array($x) && $x === ['$u' => 1]) return new Absent;
        $t = self::named($type);
        $want = $t?->getName();
        if ($x === false && $want !== null && !in_array($want, ['bool', 'mixed', 'false'], true)) $x = null;   // it says no: nothing
        if ($x === null) return $type === null || $type->allowsNull() ? null : (['int' => 0, 'float' => 0.0, 'string' => '', 'bool' => false, 'array' => [], 'iterable' => []][$want] ?? null);
        if ($t && !$t->isBuiltin() && !in_array($want, ['self', 'static'], true) && (class_exists($want) || interface_exists($want))) {
            $c = new \ReflectionClass($want);
            if ($x instanceof $want) return $x;
            if ($want === 'Closure') return is_array($x) && isset($x['$f']) ? self::given($x) : null;
            if ($c->isEnum()) { foreach ($want::cases() as $e) if ($e->name === $x || ($e instanceof \BackedEnum && $e->value === $x)) return $e; throw new \TypeError("no such $want"); }
            if (is_a($want, \DateTimeInterface::class, true)) return $want === \DateTime::class ? new Today : new TodayStill;
            $fields = is_array($x) ? $x['$o'] ?? $x : [];
            if ($c->isInterface() || $c->isAbstract()) return $c->isInternal() && $c->isInterface() && is_a($want, \Traversable::class, true) ? new \ArrayIterator(array_map([self::class, 'make'], $fields)) : self::stub($c, $fields);
            return self::build($c, $fields);
        }
        if (is_array($x)) {
            if (isset($x['$f'])) return self::given($x);
            if (isset($x['$t'])) return array_map(fn ($v) => self::make($v), $x['$t']);
            if (isset($x['$o'])) { $o = array_map(fn ($v) => self::make($v), $x['$o']); return $want === 'array' ? $o : new Given($o); }
            if (isset($x['$m'])) { $o = []; foreach ($x['$m'] as [$k, $v]) $o[$k] = self::make($v); return $o; }
            return array_filter(array_map(fn ($v) => self::make($v), $x), fn ($v) => !$v instanceof Absent);
        }
        if ($want === 'float' && is_int($x)) return (float) $x;
        return $x;
    }

    /** An object of a class with these fields: through its constructor when that asks for nothing else, then its fields. */
    private static function build(\ReflectionClass $c, array $fields): object {
        $k = $c->getConstructor();
        $args = [];
        foreach ($k?->getParameters() ?? [] as $p) { if (!array_key_exists($p->getName(), $fields)) { if ($p->isOptional()) break; $args = null; break; } $args[] = self::make($fields[$p->getName()], $p->getType()); }
        try { $made = $args === null || ($k && !$k->isPublic()) ? $c->newInstanceWithoutConstructor() : $c->newInstanceArgs($args); } catch (\Throwable) { $made = $c->newInstanceWithoutConstructor(); }
        foreach ($fields as $name => $v) if ($c->hasProperty($name)) try { $p = $c->getProperty($name); if (!$p->isReadOnly() || !$p->isInitialized($made)) $p->setValue($made, self::make($v, $p->getType())); } catch (\Throwable) { /* it does not take it */ }
        return $made;
    }

    // ---- what a function reads of its arguments ----

    /** What a type says. */
    private static function shape(?\ReflectionType $type, int $d = 0): array {
        $t = self::named($type);
        $sure = $type && !$type->allowsNull() ? ['sure' => 1] : [];
        $want = $t?->getName();
        $kind = ['string' => 'string', 'int' => 'number', 'float' => 'number', 'bool' => 'boolean', 'array' => 'object', 'iterable' => 'array', 'callable' => 'function', 'Closure' => 'function'][$want] ?? null;
        if ($kind) return ['t' => [$kind => 1] + $sure] + ($kind === 'function' ? ['r' => (object) []] : []);
        if (!$t || $t->isBuiltin() || !(class_exists($want) || interface_exists($want)) || $d > 3) return ['t' => ['any' => 1] + $sure];
        $c = new \ReflectionClass($want);
        if ($c->isEnum()) return ['t' => ['string' => 1], 'v' => array_map(fn ($e) => $e->name, $want::cases())];
        if (is_a($want, \DateTimeInterface::class, true)) return ['t' => ['boolean' => 1] + $sure];
        $k = [];
        if ($c->isInterface() || $c->isAbstract()) foreach ($c->getMethods() as $m) if ($m->isAbstract()) $k[$m->getName()] = ['t' => ['function' => 1], 'r' => $m->hasReturnType() && (string) $m->getReturnType() !== 'void' ? self::shape($m->getReturnType(), $d + 1) : (object) []];
        if (!$c->isInterface()) {
            foreach ($c->getConstructor()?->getParameters() ?? [] as $p) $k[$p->getName()] = self::shape($p->getType(), $d + 1);
            foreach ($c->getProperties() as $p) if (!$p->isStatic()) $k[$p->getName()] ??= self::shape($p->getType(), $d + 1);
        }
        return ['t' => ['fields' => 1] + $sure, 'k' => (object) $k];
    }

    /**
     * What the tokens of a function say of its parameters: keys and fields that are read, methods called, what they are
     * compared with. A variable set from one of them, or going through one of them, stands for it.
     */
    private static function read(\ReflectionFunctionAbstract $f, array $nodes): void {
        if (!$f->getFileName()) return;
        $code = implode('', array_slice(file($f->getFileName()), $f->getStartLine() - 1, $f->getEndLine() - $f->getStartLine() + 1));
        $all = array_values(array_filter(\PhpToken::tokenize("<?php $code"), fn ($t) => !$t->isIgnorable() && !$t->is(T_OPEN_TAG)));
        $n = count($all);
        $said = fn (?\PhpToken $t) => match (true) { $t === null => null, $t->is(T_CONSTANT_ENCAPSED_STRING) => stripcslashes(substr($t->text, 1, -1)), $t->is(T_LNUMBER) => (int) $t->text, $t->is(T_DNUMBER) => (float) $t->text, default => null };
        $compares = [T_IS_EQUAL, T_IS_IDENTICAL, T_IS_NOT_EQUAL, T_IS_NOT_IDENTICAL, T_IS_SMALLER_OR_EQUAL, T_IS_GREATER_OR_EQUAL, '<', '>'];
        for ($i = 0; $i < $n; $i++) {
            if (!$all[$i]->is(T_VARIABLE) || !isset($nodes[$all[$i]->text])) continue;
            $from = $i;
            $at = $nodes[$all[$i]->text];
            for ($j = $i + 1; $j < $n;) {
                if ($all[$j]->text === '[' && ($key = $said($all[$j + 1] ?? null)) !== null && ($all[$j + 2]->text ?? '') === ']') { $at->t['object'] = 1; $at = $at->k[$key] ??= new Node; $j += 3; continue; }
                if ($all[$j]->is([T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR]) && ($all[$j + 1] ?? null)?->is(T_STRING)) {
                    $at->t['fields'] = 1;
                    $at = $at->k[$all[$j + 1]->text] ??= new Node;
                    $j += 2;
                    if (($all[$j]->text ?? '') === '(') { $at->t['function'] = 1; $at = $at->r ??= new Node; for ($open = 1, $j++; $j < $n && $open; $j++) $open += $all[$j]->text === '(' ? 1 : ($all[$j]->text === ')' ? -1 : 0); }
                    continue;
                }
                break;
            }
            if (($all[$j] ?? null)?->is($compares) && ($v = $said($all[$j + 1] ?? null)) !== null || $from > 1 && $all[$from - 1]->is($compares) && ($v = $said($all[$from - 2])) !== null) { $at->v[] = $v; $at->t[is_string($v) ? 'string' : 'number'] = 1; }
            if (($all[$j]->text ?? '') === '(' && $j === $i + 1) { $at->t['function'] = 1; $at->r ??= new Node; }
            $before = $from > 1 ? $all[$from - 1] : null;
            if ($before?->text === '=' && $all[$from - 2]->is(T_VARIABLE) && in_array($all[$j]->text ?? '', [';', '??'], true)) $nodes[$all[$from - 2]->text] = $at;
            if ($before?->text === '(' && $from > 1 && $all[$from - 2]->is(T_FOREACH) && ($all[$j] ?? null)?->is(T_AS)) {
                $at->t['array'] = 1;
                $e = $at->e ??= new Node;
                $to = ($all[$j + 2] ?? null)?->is(T_DOUBLE_ARROW) ? $all[$j + 3] : $all[$j + 1];
                if ($to->is(T_VARIABLE)) $nodes[$to->text] = $e;
            }
            $by = $before?->text === '(' && $from > 1 ? strtolower($all[$from - 2]->text) : '';
            if ($by === 'count' || $by === 'implode') $at->t['array'] = 1;
            if (in_array($by, ['strlen', 'trim', 'strtolower', 'strtoupper', 'ucfirst'], true)) $at->t['string'] = 1;
        }
    }

    private static function shapes(\ReflectionFunctionAbstract $f, string $prefix = ''): array {
        $nodes = $out = [];
        foreach ($f->getParameters() as $p) $nodes['$' . $p->getName()] = new Node;
        self::read($f, $nodes);
        foreach ($f->getParameters() as $i => $p) {
            $by = self::shape($p->getType());
            $s = $nodes['$' . $p->getName()]->shape($by);
            if ($p->isOptional()) $s['t'] = ($s['t'] ?? []) + ['optional' => 1];
            if ($p->isVariadic()) $s = ['t' => ['array' => 1, 'optional' => 1], 'e' => $s];
            $out["$prefix$i"] = $s;
        }
        return $out;
    }

    // ---- one call ----

    /** What a path leads to: a function, a static method, or a class to make an object of. */
    private static function target(array $path): \ReflectionFunctionAbstract|\ReflectionClass {
        $ns = self::$ns === '' ? '' : self::$ns . '\\';
        if (count($path) === 1) return function_exists($ns . $path[0]) ? new \ReflectionFunction($ns . $path[0]) : new \ReflectionClass($ns . $path[0]);
        return new \ReflectionMethod($ns . $path[0], $path[1]);
    }
    public static string $ns = '';

    private static function args(\ReflectionFunctionAbstract $f, array $given): array {
        $out = [];
        $skipped = false;
        foreach ($f->getParameters() as $i => $p) {
            $x = $i < count($given) ? $given[$i] : ['$u' => 1];
            if ($p->isVariadic()) { foreach (is_array($x) && array_is_list($x) ? $x : [] as $v) $out[] = self::make($v, $p->getType()); break; }
            $v = self::make($x, $p->getType());
            if ($v instanceof Absent) { if ($p->isOptional()) { $skipped = true; continue; } if (!$p->hasType() || $p->allowsNull()) $v = null; else break; }
            if ($skipped) $out[$p->getName()] = $v; else $out[] = $v;
        }
        return $out;
    }

    private static function object(\ReflectionClass $c, array $given): object {
        $k = $c->getConstructor();
        if ($c->isAbstract()) return self::stub($c, []);
        return $k && !$k->isPublic() ? $c->newInstanceWithoutConstructor() : $c->newInstanceArgs($k ? self::args($k, $given) : []);
    }

    public static function bounded(float $seconds, \Closure $do): mixed {
        if (!function_exists('pcntl_alarm')) return $do();
        pcntl_async_signals(true);
        pcntl_signal(SIGALRM, fn () => throw new Stop('it took too long'));
        pcntl_alarm((int) ceil($seconds));
        try { return $do(); } finally { pcntl_alarm(0); }
    }

    private static function files(string $dir, string $rel = ''): array {
        $out = [];
        foreach (array_diff(scandir($dir) ?: [], ['.', '..']) as $n) {
            if (count($out) > 40) break;
            if (is_dir("$dir/$n")) $out += ["$rel$n/" => 'folder'] + self::files("$dir/$n", "$rel$n/"); else $out["$rel$n"] = ser(substr((string) file_get_contents("$dir/$n"), 0, 6000));
        }
        return $out;
    }

    public static function clear(string $dir): void { foreach (array_diff(scandir($dir) ?: [], ['.', '..']) as $n) { if (is_dir("$dir/$n") && !is_link("$dir/$n")) { self::clear("$dir/$n"); rmdir("$dir/$n"); } else unlink("$dir/$n"); } }

    private static function once(\Closure $run, array $args, float $seconds, bool $effects = true): array {
        Held::again();
        $level = ob_get_level();
        ob_start();
        try { $row = ['ok' => true, 'value' => self::bounded($seconds, fn () => ser($run(...$args)))]; } catch (Stop) { $row = ['timeout' => true]; } catch (\Throwable $e) { $row = ['ok' => false, 'error' => fault($e)]; }
        $said = '';
        while (ob_get_level() > $level) $said = ob_get_clean() . $said;
        if ($effects && !isset($row['timeout'])) {
            $row['effects'] = ['args' => array_map(fn ($a) => ser($a), array_values($args))];
            if (Held::$asked) $row['effects']['calls'] = Held::$asked;
            if ($files = self::files(Held::$work)) $row['effects']['files'] = $files;
        }
        if ($said !== '') $row['printed'] = substr($said, 0, 20000);
        return $row;
    }

    // ---- what is asked of it ----

    private static function handout(array $path, array $given): array {
        self::$handed = [];
        $f = self::target($path);
        $args = self::args($f, $given);
        $answer = $f instanceof \ReflectionMethod ? $f->invokeArgs(null, $args) : $f->invokeArgs($args);
        $own = $answer instanceof \Closure ? ['()' => $answer] : (is_array($answer) ? array_filter($answer, fn ($x) => $x instanceof \Closure) : []);
        return [$own + self::$handed, fn () => [ser($answer), array_map(fn ($a) => ser($a), array_values($args))]];
    }

    private static function parsed(mixed $x): array { return is_string($x) ? json_decode($x, true) ?? [] : (array) $x; }

    public static function reply(int $n, array $op, float $seconds): void {
        if (isset($op['probe'])) {
            $test = eval('return function (callable $load, string $tmp) { ' . $op['probe'] . "\n};");
            put(['call' => $n, 'input' => 0] + self::once($test, [fn (string $p) => self::load($p), Held::$work], $seconds * 3, false));
            return;
        }
        if (isset($op['step'])) {
            $args = [];
            $row = ['call' => $op['step']];
            Held::again();
            ob_start();
            try {
                $f = (self::$use)($op['step']);
                $args = self::args(new \ReflectionFunction($f), self::parsed($op['args']));
                $row['given'] = array_map(fn ($a) => ser($a), array_values($args));
                $row += self::bounded(1, fn () => ['ok' => true, 'value' => ser($f(...$args))]);
            } catch (Stop) { $row['timeout'] = true; } catch (\Throwable $e) { $row += ['given' => []]; $row['error'] = fault($e); }
            ob_end_clean();
            put(['call' => $n, 'input' => 0, 'step' => $row + ['asked' => Held::$asked, 'state' => (self::$state)()]]);
            return;
        }
        if (isset($op['fresh'])) {
            Held::again();
            try {
                $given = self::parsed($op['make'] ?? '[]');
                if ($op['fresh'] === 'instance') { $made = self::object(self::target($op['path']), $given); self::$use = fn ($m) => \Closure::fromCallable([$made, $m]); self::$state = fn () => ser($made); }
                elseif ($op['fresh'] === 'answer') { [$all, $state] = self::handout($op['path'], $given); self::$use = fn ($m) => $all[$m]; self::$state = $state; }
                else throw new \Error('a file cannot be loaded anew');
                put(['call' => $n, 'input' => 0, 'state' => (self::$state)()]);
            } catch (\Throwable $e) { put(['call' => $n, 'input' => 0, 'error' => fault($e)]); }
            return;
        }
        $method = $op['method'] ?? null;
        try { $f = self::target($op['path']); $m = $method !== null ? $f->getMethod($method) : null; } catch (\ReflectionException) { put(['call' => $n, 'missing' => true]); return; }
        $class = $f instanceof \ReflectionClass ? $f : null;
        $params = $m ?? ($class ? $class->getConstructor() : $f);
        if (isset($op['shape'])) {
            if (isset($op['inner'])) try { $params = new \ReflectionFunction(self::handout($op['path'], self::parsed($op['make']))[0][$op['inner']]); } catch (\Throwable) { $params = null; }
            $k = ($params ? self::shapes($params) : []) + ($m && $class->getConstructor() ? self::shapes($class->getConstructor(), 'c') : []);
            put(['call' => $n, 'input' => 0, 'shape' => ['k' => (object) $k], 'typed' => true, 'arity' => $params?->getNumberOfParameters() ?? 0]);
            return;
        }
        foreach ($op['inputs'] as $i => $text) {
            self::clear(Held::$work);
            try {
                $given = self::parsed($text);
                Held::again();
                if ($m) { $made = self::bounded($seconds, fn () => self::object($class, $given['ctor'] ?? [])); $run = fn (...$a) => $m->invokeArgs($m->isStatic() ? null : $made, $a); $args = self::args($m, $given['args'] ?? []); }
                elseif ($class) { $run = fn (...$a) => $class->newInstanceArgs($a); $args = $params ? self::args($params, $given) : []; }
                else { $run = $f instanceof \ReflectionMethod ? fn (...$a) => $f->invokeArgs(null, $a) : fn (...$a) => $f->invokeArgs($a); $args = self::args($f, $given); }
                $row = self::once($run, $args, $seconds);
                // The same call on the same objects once more: what the first one left in them shows only now.
                if (!isset($row['timeout'])) $row['again'] = self::once($run, $args, $seconds);
            } catch (\Throwable $e) { $row = ['ok' => false, 'error' => fault($e)]; }
            put(['call' => $n, 'input' => $i] + $row);
        }
    }

    public static function load(string $path): mixed { ob_start(); try { return require_once ROOT_AT . $path; } finally { ob_end_clean(); } }
}

/** What is read of one value, while it is found out. */
final class Node {
    public array $t = [];
    public array $k = [];
    public array $v = [];
    public ?Node $e = null;
    public ?Node $r = null;

    /** As a shape, together with what a type says. */
    public function shape(array $by = []): array {
        $s = $by;
        $typed = array_diff_key((array) ($by['t'] ?? []), ['sure' => 1, 'any' => 1]);
        $t = ($by['t'] ?? []) + (array_key_exists('fields', $typed) || array_key_exists('string', $typed) || array_key_exists('number', $typed) ? [] : $this->t);
        // (`array` says only that it is one: read by its keys it is a table, gone through it is a list.)
        if (isset($t['array'], $t['object']) && !$this->k) unset($t['object']);
        if ($t) $s['t'] = $t;
        $k = (array) ($by['k'] ?? []);
        foreach ($this->k as $name => $n) $k[$name] = $n->shape((array) ($k[$name] ?? []));
        if ($k) $s['k'] = (object) array_map(fn ($x) => $x ?: (object) [], $k);
        if ($this->v) $s['v'] = array_values(array_unique(array_merge($by['v'] ?? [], $this->v), SORT_REGULAR));
        // (Nothing is known of it: the text '1' is taken wherever PHP asks for a text or a number.)
        if (!$typed && !$this->t && !$this->v && !$this->e && !isset($s['k'])) $s['v'] = ['1'];
        if ($this->e) $s['e'] = $this->e->shape() ?: (object) [];
        if ($this->r) $s['r'] = $this->r->shape((array) ($by['r'] ?? [])) ?: (object) [];
        return $s;
    }
}

(function (): void {
    $job = ln();
    define('Wrkr\ROOT_AT', str_replace('\\', '/', realpath($job['root'])) . '/');
    Held::$temp = realpath(sys_get_temp_dir());
    Held::$work = Held::$temp . DIRECTORY_SEPARATOR . 'wrkr-calls-' . getmypid() . '-' . bin2hex(random_bytes(4));
    mkdir(Held::$work);
    put(['work' => Held::$work]);
    register_shutdown_function(function (): void { while (ob_get_level()) ob_end_clean(); $e = error_get_last(); if (getenv('WRKR_DEBUG') && $e) fwrite(\STDERR, json_encode($e) . "\n"); chdir(Held::$temp); if (is_dir(Held::$work)) { Guest::clear(Held::$work); rmdir(Held::$work); } });
    Source::on();
    // The project's own classes from this checkout, whatever the installed libraries think of them.
    $own = json_decode((string) @file_get_contents(ROOT_AT . 'composer.json'), true) ?? [];
    $places = [];
    foreach (['autoload', 'autoload-dev'] as $part) foreach (['psr-4', 'psr-0'] as $how) foreach ($own[$part][$how] ?? [] as $pre => $dirs) foreach ((array) $dirs as $d) $places[] = [$pre, rtrim($d, '/'), $how];
    spl_autoload_register(function (string $c) use ($places): void {
        foreach ($places as [$pre, $dir, $how]) if ($pre === '' || str_starts_with($c, $pre)) {
            $f = ROOT_AT . ($dir === '' ? '' : "$dir/") . str_replace('\\', '/', $how === 'psr-4' ? substr($c, strlen($pre)) : $c) . '.php';
            if (is_file($f)) { require_once $f; return; }
        }
    }, true, true);
    if (is_file("{$job['home']}/vendor/autoload.php")) { require_once "{$job['home']}/vendor/autoload.php"; }
    foreach ($job['files'] ?? [] as $c => $f) $files[strtolower($c)] = $f;
    // One the installed libraries do not have: a file of the project by its name; else a stand-in, said in the notes.
    $stood = new \ArrayObject;
    spl_autoload_register(function (string $c) use ($files, $stood): void {
        $f = $files[strtolower($c)] ?? null;
        if ($f && is_file(ROOT_AT . $f)) { require_once ROOT_AT . $f; return; }
        $by = debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 4);
        foreach ($by as $frame) if (in_array($frame['function'] ?? '', ['class_exists', 'interface_exists', 'enum_exists', 'is_a', 'is_subclass_of'], true)) return;
        $stood[] = $c;
        $at = strrpos($c, '\\');
        eval(($at ? 'namespace ' . substr($c, 0, $at) . '; ' : '') . 'class ' . ($at === false ? $c : substr($c, $at + 1)) . ' { public function __construct(...$a) {} public function __call($n, $a) { return null; } public static function __callStatic($n, $a) { return null; } public function __get($n) { return null; } }');
    });
    if (!empty($job['file'])) {
        $text = (string) file_get_contents(ROOT_AT . $job['file']);
        Guest::$ns = preg_match('/^\s*(?:<\?php\s+)?namespace\s+([\w\\\\]+)\s*[;{]/m', $text, $m) ? $m[1] : '';
        foreach ($own['autoload']['files'] ?? [] as $f) if ($f !== $job['file'] && is_file(ROOT_AT . $f)) try { Guest::load($f); } catch (\Throwable) { /* it is not needed for this one */ }
        try { Held::again(); Guest::load($job['file']); } catch (\Throwable $e) { put(['load' => fault($e)]); return; }
    }
    if (count($stood)) put(['stoodIn' => array_slice((array) $stood, 0, 8)]);
    put(['loaded' => true]);
    chdir(Held::$work);
    for ($n = 0; ($op = ln()) !== null; $n++) { Guest::reply($n, $op, ($job['timeoutMs'] ?? 3000) / 1000); put(['done' => $n]); }
})();
