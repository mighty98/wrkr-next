<?php
declare(strict_types=1);

/*
 * Worlds control runtime for PHP guests.
 *
 * A port of packages/contracts/src/controls.mjs. It stands in for one cut
 * class or function and answers the product's calls from an admitted control
 * plan, then reports an audit. It must reproduce every vector in
 * packages/contracts/conformance/control-runtime exactly.
 *
 * Internally JSON objects are stdClass and lists are arrays, so {} and []
 * stay distinct; values handed to the product are associative arrays (an
 * empty object stays stdClass). Product arrays are objects unless they are
 * lists, as json_encode reads them.
 *
 * PHP code has no awaitable convention a guest could honestly honour, so the
 * PHP adapter admits only sync operations. Async operations are kept for the
 * vectors: they return a WorldsPending settled by the runtime's own turn loop.
 *
 * Only core PHP is used (PHP >= 8.1, no extension).
 */

final class WorldsControlError extends \RuntimeException {}

final class WorldsUndefined
{
    private static ?WorldsUndefined $instance = null;
    public static function value(): WorldsUndefined { return self::$instance ??= new WorldsUndefined(); }
}

final class WorldsJson
{
    public static function undefined(): WorldsUndefined { return WorldsUndefined::value(); }

    public static function numberText(int|float $value): string
    {
        if (is_int($value)) {
            if (abs($value) <= 9007199254740992) return (string) $value;
            $value = (float) $value;
        }
        if (!is_finite($value)) throw new \InvalidArgumentException('non-finite number');
        if ($value == 0.0) return '0';
        $sign = $value < 0 ? '-' : '';
        $text = strtolower(var_export(abs($value), true));
        $parts = explode('e', $text);
        $mantissa = $parts[0];
        $exponent = isset($parts[1]) ? (int) $parts[1] : 0;
        $pieces = explode('.', $mantissa);
        $whole = $pieces[0];
        $fraction = $pieces[1] ?? '';
        $all = $whole . $fraction;
        $stripped = ltrim($all, '0');
        $point = strlen($whole) + $exponent - (strlen($all) - strlen($stripped));
        $digits = rtrim($stripped, '0');
        $k = strlen($digits);
        $n = $point;
        if ($k <= $n && $n <= 21) $out = $digits . str_repeat('0', $n - $k);
        elseif ($n > 0 && $n <= 21) $out = substr($digits, 0, $n) . '.' . substr($digits, $n);
        elseif ($n > -6 && $n <= 0) $out = '0.' . str_repeat('0', -$n) . $digits;
        else {
            $e = $n - 1;
            $out = $digits[0] . ($k > 1 ? '.' . substr($digits, 1) : '') . 'e' . ($e >= 0 ? '+' : '-') . abs($e);
        }
        return $sign . $out;
    }

    /** UTF-16 code units of a UTF-8 string; null when it is not valid UTF-8. */
    public static function codeUnits(string $text): ?array
    {
        $units = [];
        $length = strlen($text);
        for ($i = 0; $i < $length;) {
            $byte = ord($text[$i]);
            if ($byte < 0x80) { $code = $byte; $size = 1; }
            elseif ($byte >= 0xC2 && $byte < 0xE0) { $code = $byte & 0x1F; $size = 2; }
            elseif ($byte >= 0xE0 && $byte < 0xF0) { $code = $byte & 0x0F; $size = 3; }
            elseif ($byte >= 0xF0 && $byte < 0xF5) { $code = $byte & 0x07; $size = 4; }
            else return null;
            if ($i + $size > $length) return null;
            for ($j = 1; $j < $size; $j++) {
                $next = ord($text[$i + $j]);
                if (($next & 0xC0) !== 0x80) return null;
                $code = ($code << 6) | ($next & 0x3F);
            }
            if ($code >= 0x10000) { $code -= 0x10000; $units[] = 0xD800 + ($code >> 10); $units[] = 0xDC00 + ($code & 0x3FF); }
            else $units[] = $code;
            $i += $size;
        }
        return $units;
    }

    public static function utf16Length(string $text): int
    {
        $units = self::codeUnits($text);
        if ($units === null) throw new \InvalidArgumentException('string is not UTF-8');
        return count($units);
    }

    public static function compareKeys(string $left, string $right): int
    {
        $a = self::codeUnits($left) ?? [];
        $b = self::codeUnits($right) ?? [];
        $count = min(count($a), count($b));
        for ($i = 0; $i < $count; $i++) if ($a[$i] !== $b[$i]) return $a[$i] <=> $b[$i];
        return count($a) <=> count($b);
    }

    public static function stringText(string $value): string
    {
        if (self::codeUnits($value) === null) throw new \InvalidArgumentException('string is not UTF-8');
        $escapes = ['"' => '\\"', '\\' => '\\\\', "\x08" => '\\b', "\f" => '\\f', "\n" => '\\n', "\r" => '\\r', "\t" => '\\t'];
        $out = '"';
        $length = strlen($value);
        for ($i = 0; $i < $length; $i++) {
            $char = $value[$i];
            if (isset($escapes[$char])) $out .= $escapes[$char];
            elseif (ord($char) < 0x20) $out .= sprintf('\\u%04x', ord($char));
            else $out .= $char;
        }
        return $out . '"';
    }

    public static function isObject(mixed $value): bool
    {
        return $value instanceof \stdClass || (is_array($value) && !array_is_list($value));
    }

    /** @return array<string, mixed> */
    public static function fields(mixed $value): array
    {
        if ($value instanceof \stdClass) return get_object_vars($value);
        $out = [];
        foreach ($value as $key => $item) $out[(string) $key] = $item;
        return $out;
    }

    /** JSON.stringify(value); returns WorldsUndefined where JSON.stringify returns undefined. */
    public static function stringify(mixed $value, bool $sortKeys = false, array &$seen = []): string|WorldsUndefined
    {
        if ($value === null) return 'null';
        if ($value === true) return 'true';
        if ($value === false) return 'false';
        if (is_int($value) || is_float($value)) return is_float($value) && !is_finite($value) ? 'null' : self::numberText($value);
        if (is_string($value)) return self::stringText($value);
        if (is_array($value) && array_is_list($value)) {
            $parts = [];
            foreach ($value as $item) {
                $text = self::stringify($item, $sortKeys, $seen);
                $parts[] = $text instanceof WorldsUndefined ? 'null' : $text;
            }
            return '[' . implode(',', $parts) . ']';
        }
        if (self::isObject($value)) {
            if (is_object($value)) {
                $id = spl_object_id($value);
                if (isset($seen[$id])) throw new \InvalidArgumentException('cyclic value');
                $seen[$id] = true;
            }
            $fields = self::fields($value);
            $keys = array_keys($fields);
            if ($sortKeys) usort($keys, [self::class, 'compareKeys']);
            $parts = [];
            foreach ($keys as $key) {
                $text = self::stringify($fields[$key], $sortKeys, $seen);
                if (!($text instanceof WorldsUndefined)) $parts[] = self::stringText((string) $key) . ':' . $text;
            }
            if (is_object($value)) unset($seen[spl_object_id($value)]);
            return '{' . implode(',', $parts) . '}';
        }
        if ($value instanceof WorldsUndefined || $value instanceof \Closure || $value instanceof WorldsReference) return WorldsUndefined::value();
        throw new \InvalidArgumentException('value is not JSON');
    }

    public static function canonical(mixed $value): string
    {
        $seen = [];
        $visit = function (mixed $item) use (&$visit, &$seen): mixed {
            if ($item === null || is_bool($item) || is_string($item) || is_int($item)) return $item;
            if (is_float($item)) {
                if (!is_finite($item)) throw new \InvalidArgumentException('replay input is not canonical JSON');
                return $item;
            }
            if (is_array($item) && array_is_list($item)) return array_map($visit, $item);
            if (self::isObject($item)) {
                if (is_object($item)) {
                    $id = spl_object_id($item);
                    if (isset($seen[$id])) throw new \InvalidArgumentException('replay input contains a cycle');
                    $seen[$id] = true;
                }
                $fields = self::fields($item);
                $keys = array_keys($fields);
                usort($keys, [self::class, 'compareKeys']);
                $out = new \stdClass();
                foreach ($keys as $key) $out->{$key} = $visit($fields[$key]);
                if (is_object($item)) unset($seen[spl_object_id($item)]);
                return $out;
            }
            throw new \InvalidArgumentException('replay input is not canonical JSON');
        };
        $encoded = self::stringify($visit($value), true);
        if ($encoded instanceof WorldsUndefined) throw new \InvalidArgumentException('replay input is not canonical JSON');
        return $encoded;
    }

    public static function digest(mixed $value): string { return hash('sha256', self::canonical($value)); }

    public static function shape(mixed $value, int $depth = 0): mixed
    {
        if ($depth >= 8) return 'depth-limit';
        if ($value === null) return 'null';
        if (is_array($value) && array_is_list($value)) return ['type' => 'array', 'length' => count($value), 'items' => array_map(fn ($item) => self::shape($item, $depth + 1), $value)];
        if (self::isObject($value)) {
            $fields = self::fields($value);
            $keys = array_keys($fields);
            usort($keys, [self::class, 'compareKeys']);
            return ['type' => 'object', 'fields' => array_map(fn ($name) => ['name' => (string) $name, 'shape' => self::shape($fields[$name], $depth + 1)], $keys)];
        }
        if (is_string($value)) return ['type' => 'string', 'length' => self::utf16Length($value)];
        if (is_bool($value)) return 'boolean';
        if (is_int($value)) return 'number';
        if (is_float($value)) return is_finite($value) ? 'number' : 'non-finite-number';
        return $value instanceof WorldsUndefined ? 'undefined' : 'object';
    }

    /** A deep copy of internal JSON (stdClass objects, list arrays). */
    public static function copy(mixed $value): mixed
    {
        if ($value instanceof \stdClass) {
            $out = new \stdClass();
            foreach (get_object_vars($value) as $key => $item) $out->{$key} = self::copy($item);
            return $out;
        }
        if (is_array($value)) return array_map([self::class, 'copy'], $value);
        return $value;
    }

    /** Internal JSON as the product sees it: associative arrays; an empty object stays an object. */
    public static function toProduct(mixed $value): mixed
    {
        if ($value instanceof \stdClass) {
            $fields = get_object_vars($value);
            if (!$fields) return new \stdClass();
            $out = [];
            foreach ($fields as $key => $item) $out[$key] = self::toProduct($item);
            return $out;
        }
        if (is_array($value)) return array_map([self::class, 'toProduct'], $value);
        return $value;
    }

    /** A product value as internal JSON. */
    public static function fromProduct(mixed $value): mixed
    {
        if (is_array($value)) {
            if (array_is_list($value)) return array_map([self::class, 'fromProduct'], $value);
            $out = new \stdClass();
            foreach ($value as $key => $item) $out->{(string) $key} = self::fromProduct($item);
            return $out;
        }
        return $value;
    }

    public static function iso(string $text): float
    {
        $time = \DateTimeImmutable::createFromFormat('Y-m-d\TH:i:s.uP', str_replace('Z', '+00:00', $text)) ?: \DateTimeImmutable::createFromFormat('Y-m-d\TH:i:sP', str_replace('Z', '+00:00', $text));
        return $time ? (float) $time->format('U.u') * 1000.0 : NAN;
    }

    public static function parse(string $text): mixed
    {
        return json_decode($text, false, 512, JSON_THROW_ON_ERROR | JSON_BIGINT_AS_STRING);
    }
}

/** A deterministic turn loop: a turn runs every callback queued before it began. */
final class WorldsLoop
{
    /** @var list<\Closure> */
    private array $queue = [];
    public function callSoon(\Closure $callback): void { $this->queue[] = $callback; }
    public function runOnce(): void { $batch = $this->queue; $this->queue = []; foreach ($batch as $callback) $callback(); }
    public function idle(): bool { return !$this->queue; }
}

/** An awaitable settled by the turn loop. */
final class WorldsPending
{
    private string $state = 'pending';
    private mixed $value = null;
    private ?\Throwable $error = null;
    /** @var list<\Closure> */
    private array $callbacks = [];
    public function __construct(private WorldsLoop $loop) {}
    public function settled(): bool { return $this->state !== 'pending'; }
    public function resolve(mixed $value): void { if ($this->settled()) return; $this->state = 'resolved'; $this->value = $value; $this->notify(); }
    public function reject(\Throwable $error): void { if ($this->settled()) return; $this->state = 'rejected'; $this->error = $error; $this->notify(); }
    public function onSettle(\Closure $callback): void { if ($this->settled()) $this->loop->callSoon($callback); else $this->callbacks[] = $callback; }
    public function wait(): mixed
    {
        while (!$this->settled()) {
            if ($this->loop->idle()) throw new WorldsControlError('a controlled call never settles');
            $this->loop->runOnce();
        }
        if ($this->state === 'rejected') throw $this->error;
        return $this->value;
    }
    private function notify(): void { $callbacks = $this->callbacks; $this->callbacks = []; foreach ($callbacks as $callback) $this->loop->callSoon($callback); }
}

/** A stand-in for one cut binding or a value under it. */
final class WorldsReference
{
    /** @param list<string> $path */
    public function __construct(private WorldsControls $runtime, private string $id, private array $path, private array $bound) {}

    public function __get(string $name): WorldsReference { return $this->runtime->child($this->id, $this->path, $this->bound, $name); }

    public function __call(string $name, array $args): mixed
    {
        $child = $this->runtime->child($this->id, $this->path, $this->bound, $name);
        return $child->pwInvoke($child->pwOperation(), WorldsControls::callArguments($args));
    }

    public function __invoke(mixed ...$args): mixed { return $this->pwInvoke($this->pwOperation(), WorldsControls::callArguments($args)); }

    public function pwConstruct(array $args): mixed { return $this->pwInvoke(implode('.', [...$this->path, '$new']), WorldsControls::callArguments($args)); }

    public function pwOperation(): string { return $this->path ? implode('.', $this->path) : '$call'; }

    public function pwInvoke(string $operation, array $list): mixed { return $this->runtime->invoke($this->id, $operation, $list, $this->bound); }

    public function __isset(string $name): bool { return true; }

    public function __set(string $name, mixed $value): void { throw new WorldsControlError('controlled references are read-only'); }
}

final class WorldsControls
{
    private array $ports = [];
    private array $attempts = [];
    private array $events = [];
    private array $unexpected = [];
    private array $states = [];
    private array $queues = [];
    private int $local = 0;
    private array $context = ['stageId' => 'execute', 'causes' => []];
    private \Closure $now;
    public readonly WorldsLoop $loop;

    /**
     * `$product`: the runtime answers product code, where an async operation is
     * awaited the way the running PHP awaits: inside a Revolt (amphp v3) fiber
     * the fiber suspends through the loop once per tick and the call returns
     * its value; with ReactPHP installed the call returns a React promise
     * settled after its ticks; otherwise it is awaited at once. Without it
     * (the conformance vectors) an async operation returns a WorldsPending.
     */
    public function __construct(private mixed $plan, private ?\Closure $nextSequence = null, private ?object $temporal = null, ?\Closure $now = null, ?WorldsLoop $loop = null, private bool $product = false)
    {
        $this->plan = $plan instanceof \stdClass ? $plan : null;
        foreach (($this->plan->ports ?? []) as $port) $this->ports[$port->id] = $port;
        $this->now = $now ?? fn () => microtime(true) * 1000.0;
        $this->loop = $loop ?? new WorldsLoop();
    }

    /** The runtime's data, for a guest that shares it between processes (see `shared`). */
    public function exportState(): array
    {
        return ['attempts' => $this->attempts, 'events' => $this->events, 'unexpected' => $this->unexpected, 'states' => $this->states, 'queues' => $this->queues, 'local' => $this->local];
    }

    public function importState(array $state): void
    {
        foreach (['attempts', 'events', 'unexpected', 'states', 'queues', 'local'] as $key) if (array_key_exists($key, $state)) $this->{$key} = $state[$key];
    }

    /** PHP named arguments travel as one trailing object {"$keywords": {...}}. */
    public static function callArguments(array $args): array
    {
        $positional = [];
        $named = [];
        foreach ($args as $key => $value) {
            if (is_int($key)) $positional[] = WorldsJson::fromProduct($value);
            else $named[$key] = WorldsJson::fromProduct($value);
        }
        if ($named) { $keywords = new \stdClass(); $keywords->{'$keywords'} = (object) $named; $positional[] = $keywords; }
        return $positional;
    }

    private function sequence(): int { if ($this->nextSequence) return ($this->nextSequence)(); return $this->local++; }

    private function kindOf(string $id): string { return isset($this->ports[$id]) ? $this->ports[$id]->kind : 'unknown'; }

    public function child(string $id, array $path, array $bound, string $name): WorldsReference
    {
        if (!preg_match('/^[A-Za-z_$][A-Za-z0-9_$]*$/D', $name) || count($path) >= 6) {
            $seq = $this->sequence();
            $this->unexpected[] = ['callSequence' => $seq, 'completionSequence' => $this->sequence(), 'stageId' => $bound['stageId'], 'causes' => WorldsJson::copy($bound['causes']),
                'controlId' => $id, 'kind' => $this->kindOf($id), 'operation' => implode('.', [...$path, $name]), 'error' => 'invalid operation path'];
            throw new WorldsControlError("Invalid controlled operation path for {$id}.");
        }
        return new WorldsReference($this, $id, [...$path, $name], $bound);
    }

    private function recordUnexpected(array $entry): void
    {
        $seq = $this->sequence();
        $this->unexpected[] = ['callSequence' => $seq, 'completionSequence' => $this->sequence()] + $entry;
    }

    /**
     * A guest whose world runs in several processes (a server's workers, a
     * request per process) sets `shared`: it runs each call and each later
     * completion with the one shared state loaded and saves it after, under
     * one lock, so every process answers from one plan and one call sequence.
     */
    public ?\Closure $shared = null;

    public function invoke(string $id, string $operationName, array $args, array $bound): mixed
    {
        return $this->shared ? ($this->shared)(fn () => $this->invokeHere($id, $operationName, $args, $bound)) : $this->invokeHere($id, $operationName, $args, $bound);
    }

    private function invokeHere(string $id, string $operationName, array $args, array $bound): mixed
    {
        $base = ['stageId' => $bound['stageId'], 'causes' => WorldsJson::copy($bound['causes']), 'controlId' => $id];
        try { $argumentDigest = WorldsJson::digest($args); }
        catch (\InvalidArgumentException | \TypeError | \ValueError) {
            $this->recordUnexpected($base + ['operation' => $operationName, 'error' => 'arguments not canonical JSON']);
            throw new WorldsControlError("Controlled operation arguments are not canonical JSON: {$id}.{$operationName}.");
        }
        $port = $this->ports[$id] ?? null;
        $operations = $port && $port->operations instanceof \stdClass ? get_object_vars($port->operations) : null;
        $operation = $operations !== null && array_key_exists($operationName, $operations) ? $operations[$operationName] : null;
        if ($port === null || $operation === null || $operationName === '') {
            $this->recordUnexpected($base + ['kind' => $port ? $port->kind : 'unknown', 'operation' => $operationName, 'argumentDigest' => $argumentDigest, 'argumentShape' => WorldsJson::shape($args), 'error' => 'operation not declared']);
            throw new WorldsControlError("Unexpected controlled operation: {$id}." . ($operationName === '' ? '<root>' : $operationName));
        }
        $key = $id . "\0" . $operationName;
        $attempt = ($this->attempts[$key] ?? 0) + 1;
        $this->attempts[$key] = $attempt;
        $outcomes = $operation->outcomes ?? [];
        $outcome = $outcomes[$attempt - 1] ?? null;
        $calibration = null;
        $mode = $operation->mode ?? null;
        $blocked = $base + ['kind' => $port->kind, 'operation' => $operationName, 'attempt' => $attempt, 'argumentDigest' => $argumentDigest, 'argumentShape' => WorldsJson::shape($args)];
        if (!empty($operation->replay)) {
            $replay = $operation->replay;
            try {
                if (WorldsJson::iso($replay->validUntil) <= ($this->now)()) throw new \DomainException('calibrated replay expired');
                $matches = array_values(array_filter($replay->tape->entries, fn ($entry) => $entry->inputDigest === $argumentDigest));
                if (!$matches) throw new \DomainException('no exact calibrated replay input');
                foreach ($matches as $entry) if (WorldsJson::canonical($entry->outcome) !== WorldsJson::canonical($matches[0]->outcome)) throw new \DomainException('calibrated replay is ambiguous');
                $recorded = $matches[0]->outcome;
                if ($recorded->kind === 'return') $outcome = (object) ['kind' => 'return', 'value' => WorldsJson::copy($recorded->value), 'committed' => true, 'ticks' => 0];
                else {
                    $value = $recorded->value ?? null;
                    $outcome = (object) ['kind' => 'throw', 'error' => is_string($value) ? $value : WorldsJson::stringify($value), 'ambiguity' => 'clear-failure', 'ticks' => 0];
                }
                $calibration = ['profileId' => $replay->tape->profileId, 'receiptDigest' => $replay->receiptDigest, 'inputDigest' => $argumentDigest, 'validUntil' => $replay->validUntil];
            } catch (\Throwable $cause) {
                $message = $cause instanceof \DomainException ? $cause->getMessage() : 'calibrated replay failed';
                $this->recordUnexpected($blocked + ['error' => $message]);
                return $this->fail($mode, new WorldsControlError("Calibrated boundary {$id}.{$operationName} blocked: {$message}."));
            }
        }
        if ($outcome === null) {
            $this->recordUnexpected($blocked + ['error' => 'control plan exhausted']);
            return $this->fail($mode, new WorldsControlError("Control plan exhausted for {$id}.{$operationName}."));
        }
        $deferred = ($outcome->kind ?? null) === 'defer' ? $outcome : null;
        if ($deferred) {
            $inner = $deferred->outcome ?? null;
            if ($mode !== 'async' || $this->temporal === null || !is_string($deferred->gate ?? null) || !($inner instanceof \stdClass) || !in_array($inner->kind ?? null, ['return', 'throw'], true))
                throw new WorldsControlError('Deferred control requires the owned temporal runtime');
            $outcome = $inner;
        }
        $kind = $outcome->kind;
        $committed = match ($kind) {
            'return' => $outcome->committed,
            'throw' => ($outcome->ambiguity ?? null) === 'commit-with-response-lost',
            'state' => ($outcome->action ?? null) !== 'get',
            default => true,
        };
        $event = ['callSequence' => $this->sequence(), 'completionSequence' => null, 'stageId' => $base['stageId'], 'causes' => $base['causes'], 'controlId' => $id, 'kind' => $port->kind,
            'operation' => $operationName, 'attempt' => $attempt, 'argumentDigest' => $argumentDigest, 'argumentShape' => WorldsJson::shape($args), 'outcome' => $kind,
            'ambiguity' => property_exists($outcome, 'ambiguity') ? $outcome->ambiguity : null, 'committed' => $committed, 'value' => $kind === 'return' ? WorldsJson::copy($outcome->value) : null,
            'error' => $kind === 'throw' ? $outcome->error : null, 'calibration' => $calibration];
        if ($deferred) $event['deferredGate'] = $deferred->gate;
        $this->events[] = &$event;
        $index = array_key_last($this->events);
        $complete = function () use ($id, $operationName, $outcome, $args, $bound, $index, $kind, $base, $port, $attempt, $argumentDigest) {
            try { return $this->apply($id, $operationName, $outcome, $args, $bound, $index); }
            catch (\Throwable $cause) {
                if ($kind !== 'throw') $this->recordUnexpected($base + ['kind' => $port->kind, 'operation' => $operationName, 'attempt' => $attempt, 'argumentDigest' => $argumentDigest, 'error' => 'controlled outcome could not be applied']);
                throw $cause;
            }
        };
        unset($event);
        if ($this->shared) { $here = $complete; $complete = fn () => ($this->shared)($here); }
        if ($mode === 'sync') return WorldsJson::toProduct($complete());
        if ($this->product && !$deferred) return self::cooperate($complete, (int) ($outcome->ticks ?? 0));
        return $this->schedule($complete, (int) ($outcome->ticks ?? 0), $deferred ? $deferred->gate : null);
    }

    private function fail(?string $mode, \Throwable $error): mixed
    {
        if ($mode === 'sync') throw $error;
        if ($this->product) return self::cooperate(static function () use ($error) { throw $error; }, 0);
        $pending = new WorldsPending($this->loop);
        $pending->reject($error);
        return $pending;
    }

    /** Awaits an async outcome in product code (see the constructor). */
    private static function cooperate(\Closure $complete, int $ticks): mixed
    {
        if (class_exists('\\Revolt\\EventLoop', false) && \Fiber::getCurrent() !== null) {
            for ($tick = 0; $tick < $ticks; $tick++) {
                $suspension = \Revolt\EventLoop::getSuspension();
                \Revolt\EventLoop::defer(static fn () => $suspension->resume());
                $suspension->suspend();
            }
            return WorldsJson::toProduct($complete());
        }
        // ReactPHP is found by autoload: an importer names its Loop only after it starts the first call.
        if (class_exists('\\React\\EventLoop\\Loop') && class_exists('\\React\\Promise\\Promise')) {
            return new \React\Promise\Promise(static function (callable $resolve, callable $reject) use ($complete, $ticks): void {
                $step = static function (int $remaining) use (&$step, $complete, $resolve, $reject): void {
                    if ($remaining > 0) { \React\EventLoop\Loop::futureTick(static fn () => $step($remaining - 1)); return; }
                    try { $resolve(WorldsJson::toProduct($complete())); } catch (\Throwable $error) { $reject($error); }
                };
                $step($ticks);
            });
        }
        return WorldsJson::toProduct($complete());
    }

    private function schedule(\Closure $complete, int $ticks, ?string $gate): WorldsPending
    {
        $pending = new WorldsPending($this->loop);
        $finish = function () use ($pending, $complete) {
            try { $pending->resolve(WorldsJson::toProduct($complete())); }
            catch (\Throwable $error) { $pending->reject($error); }
        };
        $step = function (int $remaining) use (&$step, $finish) {
            if ($remaining <= 0) $finish();
            else $this->loop->callSoon(fn () => $step($remaining - 1));
        };
        if ($gate !== null) $this->temporal->wait($gate)->onSettle(fn () => $step($ticks));
        else $step($ticks);
        return $pending;
    }

    private function apply(string $id, string $operationName, \stdClass $outcome, array $args, array $bound, int $index): mixed
    {
        $this->events[$index]['completionSequence'] = $this->sequence();
        $kind = $outcome->kind;
        if ($kind === 'throw') throw new WorldsControlError($outcome->error);
        if ($kind === 'state') {
            $this->states[$id] ??= [];
            $key = WorldsJson::stringify($this->resolve(property_exists($outcome, 'key') ? $outcome->key : WorldsUndefined::value(), $args));
            if ($key instanceof WorldsUndefined || WorldsJson::utf16Length($key) > 8192) throw new WorldsControlError("Controlled state key is invalid for {$id}.{$operationName}.");
            if ($outcome->action === 'put') {
                $value = $this->resolve(property_exists($outcome, 'value') ? $outcome->value : WorldsUndefined::value(), $args);
                $this->states[$id][$key] = WorldsJson::copy($value);
                $this->events[$index]['value'] = WorldsJson::copy($value);
                return WorldsJson::copy($value);
            }
            if ($outcome->action === 'get') {
                $value = array_key_exists($key, $this->states[$id]) ? WorldsJson::copy($this->states[$id][$key]) : null;
                $this->events[$index]['value'] = WorldsJson::copy($value);
                return $value;
            }
            $existed = array_key_exists($key, $this->states[$id]);
            unset($this->states[$id][$key]);
            $this->events[$index]['value'] = $existed;
            return $existed;
        }
        if ($kind === 'queue') {
            $this->queues[$id] ??= [];
            $channel = WorldsJson::stringify($this->resolve(property_exists($outcome, 'channel') ? $outcome->channel : WorldsUndefined::value(), $args));
            if ($channel instanceof WorldsUndefined || WorldsJson::utf16Length($channel) > 8192) throw new WorldsControlError("Controlled queue channel is invalid for {$id}.{$operationName}.");
            $this->queues[$id][$channel] ??= [];
            if ($outcome->action === 'publish') {
                $value = $this->resolve(property_exists($outcome, 'value') ? $outcome->value : WorldsUndefined::value(), $args);
                for ($copy = 0; $copy < (int) $outcome->copies; $copy++) $this->queues[$id][$channel][] = WorldsJson::copy($value);
                $this->events[$index]['value'] = WorldsJson::copy($value);
                return WorldsJson::copy($value);
            }
            $value = $this->queues[$id][$channel] ? array_shift($this->queues[$id][$channel]) : null;
            $this->events[$index]['value'] = WorldsJson::copy($value);
            return WorldsJson::copy($value);
        }
        return $this->hydrateValue(WorldsJson::copy($outcome->value), $bound);
    }

    private function resolve(mixed $value, array $args): mixed
    {
        if (is_array($value)) return array_map(fn ($item) => $this->resolve($item, $args), $value);
        if (!($value instanceof \stdClass)) return $value;
        $fields = get_object_vars($value);
        if (array_key_exists('$arg', $fields) && self::integral($fields['$arg']) && !array_diff(array_keys($fields), ['$arg', 'path'])) {
            $index = (int) $fields['$arg'];
            $selected = $index >= 0 && $index < count($args) ? $args[$index] : WorldsUndefined::value();
            foreach (($fields['path'] ?? []) as $part) $selected = self::select($selected, $part);
            return WorldsJson::copy($selected);
        }
        $out = new \stdClass();
        foreach ($fields as $key => $item) $out->{$key} = $this->resolve($item, $args);
        return $out;
    }

    private static function integral(mixed $value): bool
    {
        if (is_int($value)) return true;
        return is_float($value) && is_finite($value) && floor($value) === $value;
    }

    /** JavaScript `part in selected` followed by `selected[part]`. */
    private static function select(mixed $selected, mixed $part): mixed
    {
        $text = is_string($part) ? $part : ((is_int($part) || is_float($part)) ? WorldsJson::numberText($part) : null);
        if ($selected instanceof \stdClass) {
            if ($text !== null && property_exists($selected, $text)) return $selected->{$text};
        } elseif (is_array($selected)) {
            if ($text === 'length') return count($selected);
            if ($text !== null && preg_match('/^(0|[1-9][0-9]*)$/D', $text) && (int) $text < count($selected)) return $selected[(int) $text];
        }
        throw new WorldsControlError('Controlled state argument reference is invalid.');
    }

    private function hydrateValue(mixed $value, array $bound): mixed
    {
        if (is_array($value)) return array_map(fn ($item) => $this->hydrateValue($item, $bound), $value);
        if (!($value instanceof \stdClass)) return $value;
        $fields = get_object_vars($value);
        if (count($fields) === 1 && isset($fields['$control']) && is_string($fields['$control'])) {
            if (!isset($this->ports[$fields['$control']])) throw new WorldsControlError("Unknown controlled port: {$fields['$control']}");
            return new WorldsReference($this, $fields['$control'], [], $bound);
        }
        $out = new \stdClass();
        foreach ($fields as $key => $item) $out->{$key} = $this->hydrateValue($item, $bound);
        return $out;
    }

    /** Turns every {"$control": id} in internal JSON into a reference; the result is product-facing. */
    public function hydrate(mixed $value, ?string $stageId = null, ?array $causes = null): mixed
    {
        if ($stageId === null) { $stageId = $this->context['stageId']; $causes = $this->context['causes']; }
        return WorldsJson::toProduct($this->hydrateValue($value, ['stageId' => $stageId, 'causes' => WorldsJson::copy($causes ?? [])]));
    }

    public function enter(string $stageId, array $causes = []): void { $this->context = ['stageId' => $stageId, 'causes' => WorldsJson::copy($causes)]; }

    public function audit(): array
    {
        $unused = [];
        foreach (($this->plan->ports ?? []) as $port) {
            foreach (get_object_vars($port->operations) as $name => $operation) {
                if (!empty($operation->replay)) continue;
                $used = $this->attempts[$port->id . "\0" . $name] ?? 0;
                $count = count($operation->outcomes ?? []);
                if ($used < $count) $unused[] = ['controlId' => $port->id, 'operation' => (string) $name, 'remainingOutcomes' => $count - $used];
            }
        }
        $pending = [];
        foreach ($this->events as $event) if ($event['completionSequence'] === null) $pending[] = ['controlId' => $event['controlId'], 'operation' => $event['operation'], 'attempt' => $event['attempt'], 'stageId' => $event['stageId'], 'callSequence' => $event['callSequence']];
        return ['events' => WorldsJson::copy($this->events), 'unused' => $unused, 'unexpected' => WorldsJson::copy($this->unexpected), 'pending' => $pending];
    }
}
