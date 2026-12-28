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
ini_set('log_errors', '0');
ini_set('memory_limit', '1G');
date_default_timezone_set('UTC');

final class Stop extends \Error {}
final class Ended extends \Error {}
final class Absent {}


function ln(): ?array { $l = fgets(\STDIN); return $l === false ? null : json_decode($l, true, 512, JSON_BIGINT_AS_STRING); }
/** The marks (marks.js) that were passed since the last line. */
final class Marks { public static array $ran = []; public static array $texts = []; }
function ran(int $n, mixed $value = null): mixed { Marks::$ran[$n] = $n; return $value; }
function there(int $n, mixed $value): mixed { return $value === null ? null : ran($n, $value); }
/** What writes an answer: on a line of its own, behind the key the guest was given. The code that is called does not get that. */
function sender(?string $key = null): \Closure { static $send; return $send ??= static function (string $line) use ($key): void { fwrite(\STDOUT, "\n$key $line\n"); }; }
function put(array $row): void { if (isset($row['input']) && Held::$without + Held::$lacking) { $row['lacks'] = array_map(fn ($x) => cut($x), array_keys(Held::$without + Held::$lacking)); Held::$lacking = []; } if ((isset($row['input']) || isset($row['loaded'])) && Marks::$ran) $row['ran'] = array_values(Marks::$ran); Marks::$ran = []; sender()(json_encode($row, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES, 512)); }
function simple(mixed $v): bool { return $v === null || is_scalar($v); }

// ---- what the outside answers ----

final class Held {
    public static array $asked = [];
    public static string $work = '';
    public static string $temp = '';
    /** What the clock says, in microseconds: at the start, when the file is loaded, now. It moves on by $step each time it is read. */
    public static int $start = 0;
    public static int $begins = 0;
    public static int $clock = 0;
    public static int $step = 0;
    public static int $seed = 0;
    /** What the code wants to have done when the program ends: here, when the call has answered. */
    public static array $later = [];
    /** Functions of PHP that the project's code gets from here: the clock, chance, and what is noted with more than the way it took says. */
    public const TURNED = ['time', 'microtime', 'hrtime', 'date', 'gmdate', 'mktime', 'strtotime', 'getdate', 'localtime', 'sleep', 'usleep', 'rand', 'mt_rand', 'random_int', 'random_bytes', 'uniqid', 'lcg_value', 'openssl_random_pseudo_bytes',
        'register_shutdown_function', 'file_put_contents', ...self::DOORS];
    /** With these, code could take away what holds it: libraries get them from here too. */
    public const DOORS = ['stream_wrapper_restore', 'stream_wrapper_unregister', 'ini_set', 'ini_alter'];

    private const ASKED = 5000;
    /** How much of one value is written down. */
    public static array $most = [];
    /** What the next answer cannot have here, in words. */
    public static array $lacking = [];
    /** The same, for every answer: what was refused while the file was loaded, which is done once. */
    public static array $without = [];
    /** How long the call waited, in microseconds. */
    public static int $waited = 0;
    /** What each request of curl was told: [option => value]. */
    private static ?\WeakMap $told = null;
    /** While a value is read, what it asks is not the code's doing. */
    public static bool $reading = false;
    /** The functions the code was given: nothing in them is unknown. */
    public static \WeakMap $ours;

    public static function note(string $name, array $with): void {
        $n = count(self::$asked);
        if (self::$reading || $n > self::ASKED) return;
        self::$asked[] = $n < self::ASKED ? ['call' => $name, 'with' => array_map(fn ($x) => ser($x), array_values($with))] : cut('what it asked after the first ' . self::ASKED . ' questions');
    }

    /** Something the code is kept from: PHP tells that with a false. What comes after it no answer can have (`$kept`, in words): said where it happens among what was asked. While the file is loaded it is written down. */
    public static array $held = [];
    public static bool $loaded = false;
    private static function toHost(string $to): string { return 'what comes after a connection to ' . (parse_url($to, PHP_URL_HOST) ?: $to) . ', which is refused here'; }
    private static function lacks(string $what): void { self::$lacking[$what] = true; }
    private static function none(string $f, array $a, string $kept): bool { if (!self::$reading) { self::$asked[] = ['refused' => $kept]; if (!isset(self::$lacking[$kept])) { self::lacks($kept); sender()(json_encode(['refused' => $kept], JSON_INVALID_UTF8_SUBSTITUTE)); } } if (!self::$loaded) self::$held[] = $f . ' ' . json_encode($a[0] ?? null, JSON_PARTIAL_OUTPUT_ON_ERROR); return false; }

    public static function again(): void { World::$handed = []; self::$waited = 0; self::$asked = []; self::$later = []; self::$clock = self::$begins; mt_srand(self::$seed); srand(self::$seed); }

    private static function seconds(): int { return intdiv(self::clock(), 1000000); }
    public static function clock(): int { return self::$clock += self::$step; }

    public static function __callStatic(string $f, array $a): mixed {
        switch ($f) {
            case 'time': return self::seconds();
            case 'microtime': $now = self::clock(); return ($a[0] ?? false) ? $now / 1000000 : sprintf('%.8F %d', $now % 1000000 / 1000000, intdiv($now, 1000000));
            case 'hrtime': $now = 1000000000 + self::clock() - self::$start; return ($a[0] ?? false) ? $now * 1000 : [intdiv($now, 1000000), $now % 1000000 * 1000];
            case 'date': case 'gmdate': return $f($a[0], $a[1] ?? self::seconds());
            case 'getdate': case 'localtime': $a[0] ??= self::seconds(); return $f(...$a);
            case 'mktime': return count($a) < 6 ? mktime(...($a + array_map('intval', explode(' ', date('H i s n j Y', self::seconds()))))) : mktime(...$a);
            case 'strtotime': return strtotime($a[0], $a[1] ?? self::seconds());
            case 'sleep': case 'usleep': $long = $f === 'sleep' ? $a[0] * 1000000 : $a[0]; self::$waited += $long; self::$clock += $long; return $f === 'sleep' ? 0 : null;
            case 'register_shutdown_function': self::$later[] = $a; return null;
            case 'rand': case 'mt_rand': return $a ? mt_rand(min($a), max($a)) : mt_rand();
            case 'random_int': return mt_rand($a[0], $a[1]);
            case 'lcg_value': return mt_rand() / mt_getrandmax();
            case 'random_bytes': case 'openssl_random_pseudo_bytes': $b = ''; for ($i = 0; $i < $a[0]; $i++) $b .= chr(mt_rand(0, 255)); return $b;
            case 'uniqid': return ($a[0] ?? '') . sprintf('%08x%05x', self::seconds(), mt_rand(0, 0xfffff));
            case 'exec': case 'shell_exec': case 'system': case 'passthru': case 'proc_open': case 'popen': case 'mail': self::note($f === 'mail' ? 'mail' : 'start a program', $f === 'mail' ? $a : [$a[0]]); return self::none($f, $a, $f === 'mail' ? 'what comes after a mail, which is not sent here' : 'what comes after a program, which is not started here');
            case 'fsockopen': case 'pfsockopen': case 'stream_socket_client': self::note('connect', array_slice($a, 0, 2)); self::lacks('what was to be sent to ' . $a[0] . ($f === 'stream_socket_client' ? '' : ':' . ($a[1] ?? ''))); return self::none($f, $a, self::toHost($a[0]));
            case 'socket_connect': self::note('connect', array_slice($a, 1)); self::lacks('what was to be sent to ' . $a[1] . ':' . ($a[2] ?? '')); return self::none($f, [$a[1]], self::toHost($a[1]));
            case 'socket_sendto': self::note('send', [$a[4], $a[5] ?? null, substr($a[1], 0, $a[2])]); return self::none($f, [$a[4]], self::toHost($a[4]));
            case 'socket_sendmsg': self::note('send', [$a[1]]); return self::none($f, [], self::toHost($a[1]['name']['addr'] ?? 'elsewhere'));
            case 'stream_socket_sendto': self::note('send', [$a[3] ?? '', $a[1]]); return self::none($f, [$a[3] ?? ''], self::toHost($a[3] ?? 'elsewhere'));
            case 'posix_kill': self::note('kill', $a); return self::none($f, $a, 'what comes after a signal, which is not sent here');
            case 'pcntl_fork': self::note('start a program', ['a copy of this program']); self::none($f, $a, 'what comes after a program, which is not started here'); return -1;
            // (PHP makes one where nobody is asked. Here it is made like any other file.)
            case 'tempnam': $at = (is_dir($a[0]) ? $a[0] : self::$temp) . '/' . ($a[1] ?? '') . dechex(mt_rand()); return touch($at) ? $at : false;
            case 'error_log': return match ($a[1] ?? 0) { 1 => self::__callStatic('mail', $a), 3 => file_put_contents($a[2], $a[0], FILE_APPEND) !== false, default => true };
            case 'ini_set': case 'ini_alter': return strtolower($a[0]) === 'error_log' && !self::nowhere((string) $a[1]) && !self::inside((string) $a[1]) ? self::change((string) $a[1]) : ini_set(...$a);
            case 'stream_wrapper_restore': case 'stream_wrapper_unregister': return $a[0] === 'file' || in_array($a[0], Far::$names, true) ? self::none($f, $a, "what comes after $f('$a[0]'), which is not done here") : $f(...$a);
            case 'file_put_contents': if (!self::nowhere((string) $a[0]) && !self::inside((string) $a[0])) self::note('write a file', $a); return $f(...$a);
            case 'gethostbyname': case 'gethostbynamel': case 'gethostbyaddr': case 'dns_get_record': case 'checkdnsrr': case 'dns_check_record': case 'getmxrr': case 'dns_get_mx': self::note('connect', array_slice($a, 0, 2)); return self::none($f, $a, self::toHost($a[0]));
            // (Nothing is sent, so nobody but the note has to know what a request was told.)
            case 'curl_reset': self::told($a[0], [], true); return null;
            case 'curl_setopt': self::told($a[0], [$a[1] => $a[2]]); return true;
            case 'curl_setopt_array': self::told($a[0], $a[1]); return true;
            // (A request is noted whole: all that it was told, by the names curl has for it.)
            case 'curl_exec':
                $names = array_flip(array_filter(get_defined_constants(true)['curl'], fn ($k) => str_starts_with($k, 'CURLOPT_'), ARRAY_FILTER_USE_KEY));
                $told = [];
                $to = self::$told[$a[0]][CURLOPT_URL] ?? curl_getinfo($a[0], CURLINFO_EFFECTIVE_URL);
                foreach (self::$told[$a[0]] ?? [] as $k => $x) $told[$names[$k] ?? "option $k"] = $x;
                ksort($told);
                self::note('request', [$to, $told]);
                return self::none($f, [], self::toHost($to));
            case 'curl_multi_exec': self::lacks('what several requests at once were to send'); return self::none($f, [], 'what comes after several requests at once, which are refused here');
        }
        self::note($f, $a);
        return self::none($f, $a, "what comes after $f(), which is not known to be harmless");
    }

    /** A file outside its own folder was to be written, changed or taken away. */
    public static function change(string $path): bool { self::note('change a file', [$path]); return self::none('fopen', [$path], 'what was to be written outside the temp folder'); }

    /** What PHP reads and writes elsewhere, whichever function was asked to. */
    public static function far(string $url, mixed $context): bool { self::note('request', [$url, ...(is_resource($context) ? [stream_context_get_options($context)] : [])]); return self::none('fopen', [$url], self::toHost($url)); }

    private static function told(\CurlHandle $h, array $more, bool $anew = false): void { self::$told ??= new \WeakMap(); self::$told[$h] = $more + ($anew ? [] : self::$told[$h] ?? []); }

    /** Is it in the guest's own folder? As the system reads a path, and as PHP does, which takes out `..` before it looks whether there is such a folder. */
    public static function inside(string $path): bool {
        $path = preg_replace('~^file://(localhost(?=/))?(/+(?=[a-z]:))?~i', '', $path);
        $at = preg_match('~^([a-z]:)?[\\\\/]~i', $path) ? $path : getcwd() . "/$path";
        $plain = [];
        foreach (preg_split('~[\\\\/]+~', $at) as $n) if ($n === '..') { if (count($plain) > 1) array_pop($plain); } elseif ($n !== '.') $plain[] = $n;
        foreach ([$at, implode('/', $plain) . '/'] as $up) {
            while (!file_exists($up) && $up !== dirname($up)) $up = dirname($up);
            if (!str_starts_with(str_replace('\\', '/', realpath($up)) . '/', str_replace('\\', '/', self::$temp) . '/')) return false;
        }
        return true;
    }

    /** A file that keeps nothing, or no file at all. */
    public static function nowhere(string $path): bool { return strncasecmp($path, 'php://', 6) === 0 || strcasecmp($path, PHP_OS_FAMILY === 'Windows' ? 'nul' : '/dev/null') === 0; }

    public static function end(mixed $status = null): never { throw new Ended(is_string($status) ? $status : "exit($status)"); }
}

/** In place of what PHP opens an address elsewhere with. */
final class Far {
    public $context;
    /** The names of these ways. */
    public static array $names = [];

    public static function on(): void {
        // (`data` holds what is read in the address itself.)
        self::$names = array_filter(array_diff(stream_get_wrappers(), ['data']), fn ($name) => !stream_is_local("$name://"));
        foreach (self::$names as $name) { stream_wrapper_unregister($name); stream_wrapper_register($name, self::class, STREAM_IS_URL); }
    }
    public function stream_open(string $path, string $mode, int $options, ?string &$opened): bool { return Held::far($path, $this->context); }
    public function __call(string $f, array $a): bool { return Held::far((string) $a[0], $this->context); }
}

/**
 * The way to every file, whoever asks for it: written is only in the folder of the guest. The project's PHP is read turned:
 * `time()` becomes `\Wrkr\Held::time()`.
 */
/**
 * What the project's code hands to code that is not the project's (guests.js `watches`). A setting of a library, a line for its log: what comes of
 * that nobody here can see, and the answer may be the same all the same. So each function of a library says who called it with what, and each
 * value that the project sets on an object is noted when it is there. (What PHP's own functions and classes do with it is not noted.)
 */
final class Out {
    private const MOST = 5000;
    public static bool $watches = false;
    public static bool $on = true;
    private static array $notes = [];
    private static ?array $set = null;

    /** Is it a file of the project? By where it is: Composer asks for `vendor/composer/../../src/a.php`. */
    public static function ours(string $file): bool {
        static $known = [];
        return $known[$file] ??= str_starts_with($at = str_replace('\\', '/', (string) realpath($file)), ROOT_AT) && !str_contains('/' . substr($at, strlen(ROOT_AT)), '/vendor/');
    }

    private static function add(string $what, array $with, bool $free = false): void {
        self::settle();
        if (count(self::$notes) < self::MOST) self::$notes[] = ['what' => $what, 'with' => array_map(fn ($x) => ser($x), array_values($with))] + ($free ? ['free' => true] : []);
        elseif (count(self::$notes) === self::MOST) self::$notes[] = ['what' => '', 'with' => [], 'cut' => true];
    }

    /** What was set is read once it is there. */
    private static function settle(): void {
        [$at, self::$set] = [self::$set, null];
        if ($at) self::add(self::short($at[0]) . ".$at[1]", [\Closure::bind(fn (string $k) => $this->$k ?? null, $at[0], $at[0]::class)($at[1])], true);
    }

    private static function short(object $of): string { return (new \ReflectionClass($of))->getShortName(); }

    /** All that was noted since it was last asked. */
    public static function taken(): array { self::settle(); [$all, self::$notes] = [self::$notes, []]; return $all; }

    /** The first line of each function of a library. */
    public static function in(array $with, ?object $on, string $class, string $name): void {
        if (!self::$on || Held::$reading) return;
        foreach (array_slice(debug_backtrace(DEBUG_BACKTRACE_IGNORE_ARGS, 4), 1) as $i => $by) {
            // (PHP itself looks for a class by the functions that are there for that.)
            if (!$i) foreach (spl_autoload_functions() as $f) if (is_array($f) && $f[1] === $by['function'] && is_a($by['class'] ?? '', is_object($f[0]) ? $f[0]::class : $f[0], true)) return;
            if (!isset($by['file'])) continue;
            if (self::ours($by['file'])) self::add(($on ? self::short($on) . '.' : ($class === '' ? '' : substr(strrchr("\\$class", '\\'), 1) . '.')) . $name, $with);
            return;
        }
    }

    /** An object right before a value is set on it. */
    public static function at(mixed $on, string $key): mixed {
        if (!self::$on || Held::$reading || !is_object($on) || $on instanceof Given || !($file = (new \ReflectionClass($on))->getFileName()) || self::ours($file)) return $on;
        self::settle();
        self::$set = [$on, $key];
        return $on;
    }

    /** A file of a library with that first line. */
    public static function told(string $code): string {
        $out = '';
        $depth = null;   // of brackets, since a function began
        $given = false;
        foreach (\PhpToken::tokenize($code) as $t) {
            $out .= $t->text;
            if ($t->is(T_FUNCTION)) [$depth, $given] = [0, false];
            elseif ($depth === null) continue;
            elseif ($t->text === '(') { $depth++; $given = true; } elseif ($t->text === ')') $depth--;
            elseif ($depth === 0 && ($t->text === ';' || $t->text === '{')) {
                if ($t->text === '{' && $given) $out .= ' \Wrkr\Out::in(\func_get_args(), isset($this) ? $this : null, __CLASS__, __FUNCTION__); ';
                $depth = null;
            }
        }
        return $out;
    }

    /** A file of the project with each object that a value is set on told right before (`$a->b()->c = 1`: what stands before the last arrow). */
    public static function setting(string $code): string {
        $all = \PhpToken::tokenize($code);
        $sets = ['=', '+=', '-=', '*=', '/=', '.=', '%=', '**=', '??=', '&=', '|=', '^=', '<<=', '>>=', '++', '--'];
        $next = function (int $i, int $by) use ($all): int { do $i += $by; while (isset($all[$i]) && $all[$i]->isIgnorable()); return $i; };
        $is = fn (int $i, array $what): bool => isset($all[$i]) && $all[$i]->is($what);
        // (From a bracket to the one it belongs to.)
        $over = function (int $i, int $by) use ($all): int { $n = 0; do { $x = $all[$i]->text; if (in_array($x, ['(', '[', '{', '${', '#['], true)) $n++; elseif (in_array($x, [')', ']', '}'], true)) $n--; $i += $by; } while ($n && isset($all[$i])); return $i - $by; };
        $names = [T_VARIABLE, T_STRING, T_STATIC, T_NAME_QUALIFIED, T_NAME_FULLY_QUALIFIED];
        $before = $after = [];
        foreach ($all as $i => $t) {
            if (!$t->is(T_OBJECT_OPERATOR) || !$is($name = $next($i, 1), [T_STRING])) continue;
            $to = $next($name, 1);
            while ($is($to, ['['])) $to = $next($over($to, 1), 1);
            if (!$is($to, $sets)) continue;
            $from = $next($i, -1);
            while (true) {
                while ($is($from, [')', ']', '}'])) {
                    $open = $over($from, -1);
                    if (!$is($from = $next($open, -1), [...$names, ')', ']', '}'])) { $from = $open; break; }
                }
                if (!$is($up = $next($from, -1), [T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR, T_DOUBLE_COLON])) break;
                $from = $next($up, -1);
            }
            if (!$is($from, [...$names, '(']) || $all[$from]->text === '$this' && $next($from, 1) === $i) continue;
            $before[$from] = ($before[$from] ?? '') . '\Wrkr\Out::at(';
            $after[$i] = ', ' . var_export($all[$name]->text, true) . ')';
        }
        $out = '';
        foreach ($all as $i => $t) $out .= ($after[$i] ?? '') . ($before[$i] ?? '') . $t->text;
        return $out;
    }
}

final class Source {
    public $context;
    private $h;
    private $d;

    private static function real(callable $do): mixed { stream_wrapper_restore('file'); try { return $do(); } finally { stream_wrapper_unregister('file'); stream_wrapper_register('file', self::class); } }

    public static function on(): void { stream_wrapper_unregister('file'); stream_wrapper_register('file', self::class); }

    public static function turn(string $code, array $names = Held::TURNED): string {
        $out = '';
        $all = \PhpToken::tokenize($code);
        $near = function (int $i, int $by) use ($all): ?\PhpToken { for ($i += $by; isset($all[$i]); $i += $by) if (!$all[$i]->isIgnorable()) return $all[$i]; return null; };
        foreach ($all as $i => $t) {
            $name = strtolower(ltrim($t->text, '\\'));
            if ($t->is([T_STRING, T_NAME_FULLY_QUALIFIED]) && in_array($name, $names, true) && $near($i, 1)?->text === '(' && !$near($i, -1)?->is([T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR, T_DOUBLE_COLON, T_FUNCTION, T_NEW, T_CONST, '&'])) $out .= "\\Wrkr\\Held::$name";
            elseif ($names !== Held::TURNED) $out .= $t->text;
            elseif ($t->is([T_STRING, T_NAME_FULLY_QUALIFIED]) && in_array($name, ['datetime', 'datetimeimmutable'], true) && $near($i, -1)?->is(T_NEW)) $out .= $name === 'datetime' ? '\Wrkr\Today' : '\Wrkr\TodayStill';
            elseif ($t->is(T_EXIT)) $out .= $near($i, 1)?->text === '(' ? '\Wrkr\Held::end' : '\Wrkr\Held::end()';
            else $out .= $t->text;
        }
        return $out;
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$opened): bool {
        // (In Windows a name can lead to another computer, `\\name\share`, or to another program that listens at it, `\\.\pipe\name`.)
        if (PHP_OS_FAMILY === 'Windows' && preg_match('~^(?:file://)?[\\\\/]{2}(?!\\?[\\\\/]\\w:)~i', $path) && !str_starts_with(str_replace('\\', '/', $path), ROOT_AT)) return Held::far($path, null);
        // (What is written along the include path can come to lie in any folder of that.)
        if (strpbrk($mode, 'waxc+') !== false && !Held::nowhere($path) && ($options & STREAM_USE_PATH || !Held::inside($path))) return Held::change($path);
        $this->h = self::real(function () use ($path, $mode, $options) {
            if ($options & 128) {
                $at = str_replace('\\', '/', (string) realpath($path));
                $ours = str_starts_with($at, ROOT_AT) && !str_contains('/' . substr($at, strlen(ROOT_AT)), '/vendor/');
                $text = ($ours ? Marks::$texts[substr($at, strlen(ROOT_AT))] ?? null : null) ?? (string) file_get_contents($path);
                if ($ours || Out::$watches || preg_match('/' . implode('|', Held::DOORS) . '/i', $text)) {
                    $text = self::turn($text, $ours ? Held::TURNED : Held::DOORS);
                    $h = fopen('php://memory', 'w+');
                    fwrite($h, !Out::$watches ? $text : ($ours ? Out::setting($text) : Out::told($text)));
                    rewind($h);
                    return $h;
                }
            }
            return $this->context ? @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH), $this->context) : @fopen($path, $mode, (bool) ($options & STREAM_USE_PATH));
        });
        return (bool) $this->h;
    }

    public function stream_read(int $n): string|false { return fread($this->h, $n); }
    public function stream_write(string $s): int { return (int) fwrite($this->h, $s); }
    public function stream_eof(): bool { return feof($this->h); }
    public function stream_close(): void { fclose($this->h); }
    /** The file itself, for what cannot do without it (gzopen, a wait for several). */
    public function stream_cast(int $as): mixed { return $this->h; }
    public function stream_flush(): bool { return fflush($this->h); }
    public function stream_tell(): int { return ftell($this->h); }
    public function stream_seek(int $to, int $from): bool { return fseek($this->h, $to, $from) === 0; }
    public function stream_stat(): array|false { return fstat($this->h); }
    public function stream_lock(int $op): bool { return $op === 0 || flock($this->h, $op); }
    public function stream_truncate(int $n): bool { return ftruncate($this->h, $n); }
    public function stream_set_option(int $o, int $a, ?int $b): bool { return false; }
    public function stream_metadata(string $p, int $o, mixed $v): bool { return Held::inside($p) ? self::real(fn () => $o === STREAM_META_TOUCH ? touch($p, ...$v) : ($o === STREAM_META_ACCESS ? chmod($p, $v) : false)) : Held::change($p); }
    public function url_stat(string $p, int $flags): array|false { return self::real(fn () => is_link($p) || file_exists($p) ? ($flags & STREAM_URL_STAT_LINK ? @lstat($p) : @stat($p)) : false); }   // (asked first: where a warning becomes an exception, as in SplFileObject, `@` does not help)
    public function unlink(string $p): bool { return Held::inside($p) ? self::real(fn () => unlink($p)) : Held::change($p); }
    public function rename(string $a, string $b): bool { return Held::inside($a) && Held::inside($b) ? self::real(fn () => rename($a, $b)) : Held::change(Held::inside($a) ? $b : $a); }
    public function mkdir(string $p, int $m, int $o): bool { return Held::inside($p) ? self::real(fn () => mkdir($p, $m, (bool) ($o & STREAM_MKDIR_RECURSIVE))) : Held::change($p); }
    public function rmdir(string $p, int $o): bool { return Held::inside($p) ? self::real(fn () => rmdir($p)) : Held::change($p); }
    public function dir_opendir(string $p, int $o): bool { return (bool) ($this->d = self::real(fn () => opendir($p))); }
    public function dir_readdir(): string|false { return readdir($this->d); }
    public function dir_rewinddir(): bool { rewinddir($this->d); return true; }
    public function dir_closedir(): bool { closedir($this->d); return true; }
}

class Today extends \DateTime { public function __construct(string $t = 'now', ?\DateTimeZone $z = null) { parent::__construct(sprintf('@%d.%06d', intdiv($now = Held::clock(), 1000000), $now % 1000000)); if ($z) $this->setTimezone($z); else $this->setTimezone(new \DateTimeZone('UTC')); if ($t !== 'now' && $t !== '') { $x = date_parse($t); empty($x['relative']) && $x['year'] !== false ? parent::__construct($t, $z) : $this->modify($t); } } }
class TodayStill extends \DateTimeImmutable { public function __construct(string $t = 'now', ?\DateTimeZone $z = null) { $d = new Today($t, $z); parent::__construct($d->format('Y-m-d H:i:s.u'), $d->getTimezone()); } }

// ---- what came back ----

final class TooLarge extends \Error {}
/** What an iterator gave when it was gone through; `ended`: all of it; `gave`: what it answered then. */
final class Yielded { public function __construct(public array $all, public bool $ended, public mixed $gave = null) {} }

/** What takes the place of something that is not told whole: never the same as anything. */
function cut(string $why): array { return ['$' => 'more', 'why' => $why, 'unread' => true]; }

/** A value, written whole, as a list of its parts, each object once (value.js says how it reads). */
function ser(mixed $v, bool $whole = false): mixed {
    $parts = new Parts($whole);
    $first = $parts->part($v);
    if (!is_array($first)) return $first;
    if (!isset($first['$n'])) return ['$all' => [$first]];
    $was = Held::$reading;
    Held::$reading = true;
    try { $all = $parts->all(); return ['$all' => $all] + ($parts->kept ? ['aside' => ['private' => ser($parts->kept, true)]] : []); } catch (TooLarge) { return ['$all' => [cut('a value too large to be written down')]]; } finally { Held::$reading = $was; }
}

/** `kept`: private fields, which stand aside: what is not the same there is no difference, and is not the same. `whole`: they are told among the others. */
final class Parts {
    public array $kept = [];
    private int $now = 0;
    public function __construct(private bool $whole) {}

    private array $things = [];
    private array $at = [];
    private int $letters = 0;

    public function all(): array {
        $out = [];
        for ($i = 0; $i < count($this->things); $i++) {
            if (count($this->things) > Held::$most['parts'] || $this->letters > Held::$most['letters']) throw new TooLarge();
            $this->now = $i;
            try { $out[] = $this->written($this->things[$i]); } catch (TooLarge | Stop $e) { throw $e; } catch (\Throwable) { $out[] = ['$' => get_debug_type($this->things[$i]), 'unread' => true]; }
        }
        return $out;
    }

    public function part(mixed $v): mixed {
        if ($v === null || is_bool($v)) return $v;
        if (is_int($v)) return abs($v) <= 2 ** 53 ? $v : ['$' => 'bigint', 'v' => (string) $v];
        // (2.0 is not 2, and JSON does not tell them apart.)
        if (is_float($v)) return !is_finite($v) || (string) $v === '-0' ? ['$' => (string) $v] : ($v === floor($v) && abs($v) <= 2 ** 53 ? ['$' => 'float', 'v' => $v] : $v);
        if (is_string($v)) { $this->letters += strlen($v); return preg_match('//u', $v) ? $v : ['$' => 'bytes', 'v' => base64_encode($v)]; }
        if ($v instanceof \UnitEnum) return ['$' => (new \ReflectionClass($v))->getShortName(), 'v' => $v->name];
        if (!is_object($v) && !is_array($v)) return ['$' => 'resource', 'unread' => true];
        if ($v === []) return [];
        // (An array is a value in PHP: the same one in two places is two.)
        $id = is_object($v) ? spl_object_id($v) : null;
        if ($id !== null && isset($this->at[$id])) return ['$n' => $this->at[$id]];
        $this->things[] = $v;
        $n = count($this->things) - 1;
        if ($id !== null) $this->at[$id] = $n;
        return ['$n' => $n];
    }

    private function each(array $all): array { if (count($all) > Held::$most['parts']) throw new TooLarge(); return array_map(fn ($x) => $this->part($x), array_values($all)); }

    /** Fields by their names, or null when a key is no name, or looks like a mark of this protocol. */
    private function named(array $fields): ?object {
        foreach ($fields as $k => $_) if (is_int($k) || $k === '' || $k[0] === '$' || !preg_match('//u', $k)) return null;
        return (object) array_map(fn ($x) => $this->part($x), $fields);
    }

    private function pairs(array $fields): array { $out = []; foreach ($fields as $k => $x) $out[] = [$this->part($k), $this->part($x)]; return $out; }

    private function written(mixed $v): mixed {
        if (is_array($v)) { if (count($v) > Held::$most['parts']) throw new TooLarge(); return array_is_list($v) ? $this->each($v) : $this->named($v) ?? ['$' => 'Map', 'v' => $this->pairs($v)]; }
        if ($v instanceof \Closure) {
            // (What a function holds of the one it was made in, or from call to call, is its own affair.)
            $held = isset(Held::$ours[$v]) ? [] : (new \ReflectionFunction($v))->getStaticVariables();
            if (!$this->whole) foreach ($held as $k => $x) $this->kept[] = [$this->now, $k, $x];
            return ['$' => 'function', 'name' => ''] + (isset(Held::$ours[$v]) ? [] : ['unread' => true]) + ($this->whole && $held ? ['v' => $this->named($held) ?? $this->pairs($held)] : []);
        }
        if ($v instanceof Given) return $this->named($v->fields) ?? ['$' => 'object', 'v' => $this->pairs($v->fields)];
        if ($v instanceof Recorded) return ['$' => 'given'];
        if ($v instanceof Yielded) return ['$' => 'iterator', 'v' => $this->each($v->all)] + ($v->gave === null ? [] : ['ends' => $this->part($v->gave)]) + ($v->ended ? [] : ['rest' => cut('what an iterator gives after the first ' . count($v->all))]);
        if ($v instanceof \Throwable) { $more = errorFields($v); return ['$' => 'Error', 'name' => (new \ReflectionClass($v))->getShortName(), 'message' => $this->part(messageOf($v))] + ($more ? ['with' => $this->named($more) ?? $this->pairs($more)] : []); }
        if ($v instanceof \DateTimeInterface) return ['$' => 'Date', 'v' => $v->format('Y-m-d\TH:i:s.uP')];
        $c = new \ReflectionObject($v);
        $name = $c->isAnonymous() ? 'object' : $c->getShortName();
        if ($v instanceof \Generator) return ['$' => $name, 'unread' => true];
        [$shown, $held] = shown($v, $c);
        if ($this->whole) { $shown += $held; ksort($shown); } else foreach ($held as $k => $x) $this->kept[] = [$this->now, $k, $x];
        if ($shown) return ['$' => $name, 'v' => $this->named($shown) ?? $this->pairs($shown)];
        if ($v instanceof \Stringable) return ['$' => $name, 'v' => $this->part((string) $v)];
        for ($up = $c; $up && !$up->isInternal(); $up = $up->getParentClass());
        // (A list or a table of PHP's own says what it holds when it is asked how to store it.)
        if ($up && method_exists($v, '__serialize')) return ['$' => $name, 'v' => $this->part($v->__serialize())];
        return $up && !$v instanceof \stdClass ? ['$' => $name, 'unread' => true] : ['$' => $name, 'v' => (object) []];
    }
}

/** What an object shows, its public fields and those it has a method to read; and its others. */
function shown(object $v, \ReflectionClass $c, ?string $upTo = null): array {
    $shown = $upTo ? [] : get_object_vars($v);
    $held = [];
    for ($up = $c; $up && $up->getName() !== $upTo; $up = $up->getParentClass()) foreach ($up->getProperties() as $p) {
        $k = $p->getName();
        if (array_key_exists($k, $shown) || array_key_exists($k, $held) || $p->isStatic() || $p->getDeclaringClass()->getName() !== $up->getName()) continue;
        $read = $p->isPublic();
        foreach (['get' . ucfirst($k), 'is' . ucfirst($k), $k] as $m) $read = $read || $c->hasMethod($m) && $c->getMethod($m)->isPublic();
        $is = $p->isInitialized($v) ? $p->getValue($v) : null;
        if ($read) $shown[$k] = $is; else $held[$k] = $is;
    }
    ksort($shown);
    ksort($held);
    return [$shown, $held];
}

/** The message of an error, without the place of the call that PHP puts behind it: lines move with every change of a file. */
function messageOf(\Throwable $e): string {
    $by = $e->getTrace()[0] ?? [];
    $place = isset($by['file'], $by['line']) ? ", called in {$by['file']} on line {$by['line']}" : '';
    $said = $e->getMessage();
    return $place !== '' && str_ends_with($said, $place) ? substr($said, 0, -strlen($place)) : $said;
}

/** What an error carries beside its message: its code, its cause, and the fields the project gave it. */
function errorFields(\Throwable $e): array {
    $c = new \ReflectionObject($e);
    for ($up = $c; !$up->isInternal(); $up = $up->getParentClass());
    [$shown, $held] = shown($e, $c, $up->getName());
    return $shown + $held + ($e->getCode() ? ['code' => $e->getCode()] : []) + ($e->getPrevious() ? ['cause' => $e->getPrevious()] : []);
}

function fault(\Throwable $e): array { $more = errorFields($e); return ['name' => (new \ReflectionClass($e))->getShortName(), 'message' => messageOf($e)] + ($more ? ['with' => ser($more)] : []); }

// ---- what the code is given ----

interface Recorded {}

/** What a call leaves in the world: the static properties of the project's classes, and what the whole program shares. */
final class World {
    /** As much of one thing as is looked at after each call. */
    private const MOST = ['parts' => 50000, 'letters' => 1000000];
    /** name => [as others see it written, what it keeps to itself], when this was last asked. */
    private static array $was = [];
    /** What a stand-in was given (only the library would know what to do with it): by this call, and while the file was loaded. */
    public static array $handed = [];
    public static array $atLoad = [];

    public static function handed(string $to, array $with): void { if (!Held::$reading) self::$handed[] = json_encode([$to, array_map(fn ($x) => ser($x), $with)], JSON_PARTIAL_OUTPUT_ON_ERROR); }

    /** [name, value, is it the class's own affair?, what a class itself puts there]. */
    private static function now(): iterable {
        foreach (get_declared_classes() as $n) {
            $c = new \ReflectionClass($n);
            $file = str_replace('\\', '/', (string) $c->getFileName());
            if (!str_starts_with($file, ROOT_AT) || str_contains($file, '/vendor/') || $c->isAnonymous()) continue;
            foreach ($c->getProperties(\ReflectionProperty::IS_STATIC) as $p) if ($p->getDeclaringClass()->getName() === $c->getName()) {
                $k = $p->getName();
                $read = $p->isPublic();
                foreach (['get' . ucfirst($k), 'is' . ucfirst($k), $k] as $m) $read = $read || $c->hasMethod($m) && $c->getMethod($m)->isPublic();
                yield [substr($file, strlen(ROOT_AT)) . ": $n::\$$k", $p->isInitialized() ? $p->getValue() : null, !$read, $p->getDefaultValue()];
            }
        }
        foreach (get_defined_functions()['user'] as $n) {
            $f = new \ReflectionFunction($n);
            $file = str_replace('\\', '/', (string) $f->getFileName());
            if (str_starts_with($file, ROOT_AT) && !str_contains($file, '/vendor/')) foreach ($f->getStaticVariables() as $k => $v) yield [substr($file, strlen(ROOT_AT)) . ': ' . $f->getName() . "(): \$$k", $v, true, null];
        }
        foreach ($GLOBALS as $k => $v) yield ["\$$k", $v, false, null];
        foreach (getenv() as $k => $v) yield ["getenv($k)", $v, false, null];
    }

    private static function parts(mixed $told): array { return array_map(fn ($x) => json_encode($x, JSON_PARTIAL_OUTPUT_ON_ERROR), is_array($told) && isset($told['$all']) ? [$told['$all'], $told['aside'] ?? null] : [$told, null]); }

    /** What is not as it was when this was last asked: [name => value] of what others can see, and of what a class or an object keeps to itself. */
    public static function changed(): array {
        $now = [];
        $out = [[], []];
        $most = Held::$most;
        Held::$most = self::MOST;
        Held::$reading = true;
        try {
            foreach (self::now() as [$name, $v, $own, $first]) {
                $told = ser($v);
                $says = is_array($told) && is_array($told['$all'][0] ?? null) ? $told['$all'][0] : [];
                if (isset($says['why'])) Held::$lacking["what $name holds, which is too much to be looked at after each call"] = true;
                // (Of what cannot be read, whether it is still the same one.)
                [$seen, $aside] = self::parts($told);
                $now[$name] = [$seen . (is_object($v) && isset($says['unread']) ? spl_object_id($v) : ''), $aside];
                $had = self::$was[$name] ?? self::parts(ser($first));
                if ($now[$name] !== $had) $out[$own || $now[$name][0] === $had[0] ? 1 : 0][$name] = $told;
            }
            foreach (array_diff_key(self::$was, $now) as $name => $_) $out[0][$name] = null;
        } finally { Held::$most = $most; Held::$reading = false; }
        self::$was = $now;
        return $out;
    }

    /** The same as part of an answer; what is not for others to see, and what only a library that is not there could tell, as marks. */
    public static function effects(): array {
        [$open, $kept] = self::changed();
        $given = [...self::$atLoad, ...self::$handed];
        $mark = fn ($x) => sha1(json_encode($x, JSON_PARTIAL_OUTPUT_ON_ERROR));
        return ['world' => (object) $open, 'beside' => ['$all' => [''], 'aside' => (object) (($kept ? ['kept' => $mark($kept)] : []) + ($given ? ['handed' => $mark($given)] : []) + (Held::$waited ? ['waited' => (string) Held::$waited] : []))]];
    }

    /** What others can see after the loading; something long by how it begins and a mark of the whole. */
    public static function left(): array {
        self::$atLoad = self::$handed;
        $short = function (mixed $told): mixed { $text = json_encode($told, JSON_PARTIAL_OUTPUT_ON_ERROR); return strlen($text) <= 10000 ? $told : ['$' => 'more', 'v' => substr($text, 0, 200), 'n' => strlen($text) - 200, 'mark' => sha1($text)]; };
        return array_map($short, self::changed()[0]);
    }
}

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
        $fn = function (...$args) use ($spec, $of, &$n) {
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
        Held::$ours[$fn] = true;
        return $fn;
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

    private static int $level = E_ALL;
    /** A handler of the project asks `error_reporting()` what it is to take: while the project's code runs that says what it says everywhere, or what the code chose. */
    private static function heard(\Closure $do): mixed { $was = error_reporting(self::$level); try { return $do(); } finally { self::$level = error_reporting(); error_reporting($was); } }

    private const YIELDS = 300;

    /** What an iterator gives is what it answers: gone through to its end, or as far as that. */
    private static function gone(mixed $v): mixed {
        if (!$v instanceof \Iterator) return $v;
        $all = [];
        foreach ($v as $k => $x) { if (count($all) >= self::YIELDS) return new Yielded($all, false); $all[] = is_int($k) ? $x : [$k, $x]; }
        return new Yielded($all, true, $v instanceof \Generator ? $v->getReturn() : null);
    }

    /** What a call gives, written down: what that takes is not the code's time. */
    private static function answer(\Closure $run, float $seconds, mixed &$got = null): array {
        $got = self::bounded($seconds, fn () => self::heard(fn () => self::gone($run())));
        return ['ok' => true, 'value' => self::read_whole($got)];
    }
    private static function read_whole(mixed $got): mixed { try { return self::bounded(30, fn () => ser($got)); } catch (Stop) { return ['$all' => [cut('a value that takes too long to be read')]]; } }

    private const LATER = 20;

    /** What the code wants to have done when the program ends, as many as that: [what failed in it, what ended the wait when there is more]. */
    private static function afterwards(float $seconds): array {
        $fails = [];
        for ($n = 0; Held::$later; $n++) {
            if ($n === self::LATER) { Held::$later = []; return [$fails, 'timers']; }
            $do = array_shift(Held::$later);
            try { self::bounded($seconds, fn () => self::heard(fn () => array_shift($do)(...$do))); } catch (Stop) { $fails[] = ['name' => 'Error', 'message' => 'it did not come to an end']; } catch (\Throwable $e) { $fails[] = fault($e); }
        }
        return [$fails, null];
    }

    private static function files(string $dir, string $rel = '', int &$size = 0): array {
        $out = [];
        foreach (array_diff(scandir($dir) ?: [], ['.', '..']) as $n) {
            if (is_dir("$dir/$n")) { $out += ["$rel$n/" => 'folder'] + self::files("$dir/$n", "$rel$n/", $size); continue; }
            if (($size += filesize("$dir/$n")) > Held::$most['letters']) { $out["$rel$n"] = cut('files too large to be compared'); continue; }
            $b = (string) file_get_contents("$dir/$n");
            $out["$rel$n"] = preg_match('//u', $b) && !str_contains($b, "\0") ? $b : ['$' => 'bytes', 'size' => strlen($b), 'v' => base64_encode($b)];
        }
        return $out;
    }

    public static function clear(string $dir): void { foreach (array_diff(scandir($dir) ?: [], ['.', '..']) as $n) { if (is_dir("$dir/$n") && !is_link("$dir/$n")) { chmod("$dir/$n", 0700); self::clear("$dir/$n"); rmdir("$dir/$n"); } else { if (PHP_OS_FAMILY === 'Windows') chmod("$dir/$n", 0700); unlink("$dir/$n"); } } }

    private static int $quiet = 0;   // how many calls gave nothing back and did nothing that is seen

    /** `self`: the object whose method it is. */
    private static function once(\Closure $run, array $args, float $seconds, bool $effects = true, ?object $self = null): array {
        Held::again();
        Out::$on = true;
        $level = ob_get_level();
        ob_start();
        $got = null;
        try { $row = self::answer(fn () => $run(...$args), $seconds, $got); } catch (Stop) { $row = ['timeout' => true]; } catch (\Throwable $e) { $row = ['ok' => false, 'error' => fault($e)]; }
        $left = Held::$later !== [];
        [$fails, $goes] = isset($row['timeout']) ? [[], null] : self::afterwards($seconds);
        $said = '';
        while (ob_get_level() > $level) $said = ob_get_clean() . $said;
        if ($effects && !isset($row['timeout'])) {
            $row['effects'] = ['args' => array_map(fn ($a) => ser($a), array_values($args))];
            if ($fails) $row['effects']['fails'] = $fails;
            if ($goes) $row['effects']['goesOn'] = $goes;
            // (The answer once more: what came later may have changed it.)
            if ($left && !empty($row['ok'])) $row['effects']['after'] = self::read_whole($got);
            if (Held::$asked) $row['effects']['calls'] = Held::$asked;
            if ($files = self::files(Held::$work)) $row['effects']['files'] = $files;
            $none = !empty($row['ok']) && $got === null;
            $nothing = $none && count($row['effects']) === 1 && $said === '' && !World::$handed && !Held::$waited;
            // (Of a method that gives nothing back, its object is where it shows what it did.)
            if ($none && $self) $row['effects']['self'] = ser($self);
            $row['effects'] += $told = World::effects();
            if ($nothing && !(array) $told['world'] && !isset($told['beside']['aside']->kept)) self::$quiet++;
        }
        if (strlen($said) > Held::$most['letters']) $row['rest'] = cut('what it printed is too long to be compared'); elseif ($said !== '') $row['printed'] = $said;
        if (Out::$watches) $row['outward'] = Out::taken();
        Out::$on = false;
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
                $row += self::answer(fn () => $f(...$args), 1);
            } catch (Stop) { $row['timeout'] = true; } catch (\Throwable $e) { $row += ['given' => []]; $row['error'] = fault($e); }
            [$fails, $goes] = isset($row['timeout']) ? [[], null] : self::afterwards(1);
            $row += ($fails ? ['fails' => $fails] : []) + ($goes ? ['goesOn' => $goes] : []);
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
            chdir(Held::$work);   // (each input finds the program where the first one did)
            self::clear(Held::$work);
            try {
                $given = self::parsed($text);
                $make = function () use ($m, $class, $params, $f, $given, $seconds): array {
                    Held::again();
                    if ($m) return [self::bounded($seconds, fn () => self::heard(fn () => self::object($class, $given['ctor'] ?? []))), self::args($m, $given['args'] ?? [])];
                    return [null, $class ? ($params ? self::args($params, $given) : []) : self::args($f, $given)];
                };
                [$made, $args] = $make();
                if ($m) $run = fn (...$a) => $m->invokeArgs($m->isStatic() ? null : $made, $a);
                elseif ($class) $run = fn (...$a) => $class->newInstanceArgs($a);
                else $run = $f instanceof \ReflectionMethod ? fn (...$a) => $f->invokeArgs(null, $a) : fn (...$a) => $f->invokeArgs($a);
                self::$quiet = 0;
                $row = self::once($run, $args, $seconds, true, $made);
                // The same call on the same objects once more: what the first one left in them shows only now.
                if (!isset($row['timeout'])) $row['again'] = self::once($run, $args, $seconds, true, $made);
                if (self::$quiet === 2) {
                    [$self, $fresh] = $make();
                    $left = $row['again']['effects'];
                    if (json_encode([array_map(fn ($a) => ser($a), array_values($fresh)), $self ? ser($self) : null], JSON_PARTIAL_OUTPUT_ON_ERROR) === json_encode([$left['args'], $left['self'] ?? null], JSON_PARTIAL_OUTPUT_ON_ERROR)) $row['still'] = true;
                    World::changed();
                }
            } catch (\Throwable $e) { $row = ['ok' => false, 'error' => fault($e)]; }
            put(['call' => $n, 'input' => $i] + $row);
        }
    }

    /** What stands at the top of a file is global there. Here it is read in a function: what it leaves is given to the whole program. */
    public static function load(string $path): mixed {
        ob_start();
        try { return self::heard(fn () => (static function (): mixed { try { return require_once func_get_arg(0); } finally { foreach (get_defined_vars() as $k => $v) $GLOBALS[$k] = $v; } })(ROOT_AT . $path)); } finally { ob_end_clean(); }
    }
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
    [$_SERVER, $_ENV, $_REQUEST];   // (PHP puts them there when a file that names them is read: that is no doing of the code)
    sender($job['key']);
    unset($job['key']);
    Held::$seed = $job['seed'];
    Held::$start = Held::$begins = Held::$clock = $job['clock']['at'] * 1000;
    Held::$step = $job['clock']['step'];
    Held::$most = $job['most'];
    Marks::$texts = $job['marked'] ?? [];
    Out::$watches = $job['watches'] ?? false;
    Held::$ours = new \WeakMap();
    define('Wrkr\ROOT_AT', str_replace('\\', '/', realpath($job['root'])) . '/');
    Held::$work = realpath($job['work']);
    Held::$temp = dirname(Held::$work);
    // In the place of each function that is not there (guest-php.js) stands one that says so.
    foreach ($job['off'] as $f) if (!function_exists($f)) { $at = strrpos($f, '\\'); eval(($at ? 'namespace ' . substr($f, 0, $at) . '; ' : '') . 'function ' . ($at ? substr($f, $at + 1) : $f) . "(...\$a) { return \\Wrkr\\Held::{'$f'}(...\$a); }"); }
    register_shutdown_function(function (): void { while (ob_get_level()) ob_end_clean(); $e = error_get_last(); if (getenv('WRKR_DEBUG') && $e) fwrite(\STDERR, json_encode($e) . "\n"); chdir(Held::$temp); if (is_dir(Held::$work)) { Guest::clear(Held::$work); rmdir(Held::$work); } });
    Source::on();
    Far::on();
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
        eval(($at ? 'namespace ' . substr($c, 0, $at) . '; ' : '') . 'class ' . ($at === false ? $c : substr($c, $at + 1)) . ' { public function __construct(...$a) { \Wrkr\World::handed(static::class, $a); } public function __call($n, $a) { \Wrkr\World::handed(static::class . "->$n", $a); return null; } public static function __callStatic($n, $a) { \Wrkr\World::handed(static::class . "::$n", $a); return null; } public function __get($n) { return null; } public function __set($n, $v) { \Wrkr\World::handed(static::class . "->$n =", [$v]); } }');
    });
    if (!empty($job['file'])) {
        $text = (string) file_get_contents(ROOT_AT . $job['file']);
        Guest::$ns = preg_match('/^\s*(?:<\?php\s+)?namespace\s+([\w\\\\]+)\s*[;{]/m', $text, $m) ? $m[1] : '';
        foreach ($own['autoload']['files'] ?? [] as $f) if ($f !== $job['file'] && is_file(ROOT_AT . $f)) try { Guest::load($f); } catch (\Throwable) { /* it is not needed for this one */ }
        World::changed();
        try { Held::again(); Guest::load($job['file']); } catch (\Throwable $e) { put(['load' => fault($e), 'held' => Held::$held]); return; }
    }
    if (count($stood)) put(['stoodIn' => array_slice((array) $stood, 0, 8)]);
    $noted = Out::$watches ? ['outward' => Out::taken()] : [];
    Out::$on = false;
    put(['loaded' => true, 'held' => Held::$held, 'left' => (object) World::left()] + $noted);
    [Held::$without, Held::$lacking] = [Held::$lacking, []];
    Held::$loaded = true;
    Held::$begins = (int) ceil(Held::$clock / 1000) * 1000; // (on a whole millisecond: how much of one the loading took says nothing)
    chdir(Held::$work);
    for ($n = 0; ($op = ln()) !== null; $n++) { Guest::reply($n, $op, ($job['timeoutMs'] ?? 3000) / 1000); put(['done' => $n]); }
})();
