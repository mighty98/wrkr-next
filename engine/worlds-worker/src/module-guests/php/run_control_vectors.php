<?php
declare(strict_types=1);

/*
 * Runs control-runtime conformance vectors against the PHP guest.
 *
 *   php run_control_vectors.php VECTOR.json...
 *
 * Prints one JSON line per vector: {"name", "outcomes", "audit"}; the Node
 * test compares them with the vector (packages/contracts/conformance/README.md).
 */

require __DIR__ . '/WorldsControls.php';

function pw_decode(mixed $value): mixed
{
    if (is_array($value)) return array_map('pw_decode', $value);
    if (!($value instanceof stdClass)) return $value;
    $fields = get_object_vars($value);
    if (count($fields) === 1 && isset($fields['$nonJson']) && is_string($fields['$nonJson'])) {
        switch ($fields['$nonJson']) {
            case 'undefined': return WorldsUndefined::value();
            case 'nan': return NAN;
            case 'infinity': return INF;
            case 'function': return fn () => null;
            case 'bigint': return new ArrayObject([1]);
            case 'cycle': $cycle = new stdClass(); $cycle->name = 'cycle'; $cycle->self = $cycle; return $cycle;
            default: throw new RuntimeException('unknown $nonJson ' . $fields['$nonJson']);
        }
    }
    $out = new stdClass();
    foreach ($fields as $key => $item) $out->{$key} = pw_decode($item);
    return $out;
}

/** Product values as the vector encodes them: references as {"$controlReference": true}. */
function pw_encode(mixed $value): mixed
{
    if ($value instanceof WorldsReference) return (object) ['$controlReference' => true];
    if ($value instanceof WorldsUndefined) return (object) ['$undefined' => true];
    if ($value instanceof stdClass) { $out = new stdClass(); foreach (get_object_vars($value) as $key => $item) $out->{$key} = pw_encode($item); return $out; }
    if (is_array($value)) {
        if (array_is_list($value)) return array_map('pw_encode', $value);
        $out = new stdClass();
        foreach ($value as $key => $item) $out->{(string) $key} = pw_encode($item);
        return $out;
    }
    return $value;
}

final class PwTemporal
{
    private array $released = [];
    private array $gates = [];
    public function __construct(private WorldsLoop $loop) {}
    public function wait(string $gate): WorldsPending
    {
        $pending = new WorldsPending($this->loop);
        if (isset($this->released[$gate])) $pending->resolve(null); else $this->gates[$gate][] = $pending;
        return $pending;
    }
    public function release(string $gate): void
    {
        $this->released[$gate] = true;
        foreach ($this->gates[$gate] ?? [] as $pending) $pending->resolve(null);
        unset($this->gates[$gate]);
    }
}

function pw_settle(WorldsPending $pending): array
{
    try { return ['resolves' => $pending->wait()]; }
    catch (Throwable $error) { return ['rejects' => $error->getMessage()]; }
}

function pw_run(stdClass $vector): array
{
    $loop = new WorldsLoop();
    $temporal = $vector->temporal ? new PwTemporal($loop) : null;
    $now = $vector->now === null ? null : (function () use ($vector) { $fixed = WorldsJson::iso($vector->now); return fn () => $fixed; })();
    $controls = new WorldsControls($vector->plan, null, $temporal, $now, $loop);
    $names = [];
    $handles = [];
    $outcomes = [];
    foreach ($vector->calls as $step) {
        $outcome = null;
        switch ($step->op) {
            case 'enter': $controls->enter($step->stageId, $step->causes); break;
            case 'release': $temporal->release($step->gate); break;
            case 'turns': for ($turn = 0; $turn < $step->count; $turn++) $loop->runOnce(); break;
            case 'mutate':
                $target = &$names[$step->target];
                foreach (array_slice($step->path, 0, -1) as $part) {
                    if (is_array($target)) $target = &$target[$part]; else $target = &$target->{$part};
                }
                $last = end($step->path);
                $value = WorldsJson::toProduct(WorldsJson::copy($step->value));
                if (is_array($target)) $target[$last] = $value; else $target->{$last} = $value;
                unset($target);
                break;
            case 'hydrate':
                try {
                    $value = property_exists($step, 'stageId') ? $controls->hydrate($step->value, $step->stageId, $step->causes ?? []) : $controls->hydrate($step->value);
                    $names[$step->as] = $value;
                    $outcome = ['returns' => pw_encode($value)];
                } catch (Throwable $error) { $outcome = ['throws' => $error->getMessage()]; }
                break;
            case 'call':
                try {
                    if (!array_key_exists($step->target, $names)) throw new RuntimeException("vector names unknown reference {$step->target}");
                    $callee = $names[$step->target];
                    foreach ($step->path as $part) $callee = is_array($callee) ? $callee[$part] : $callee->{$part};
                    $args = pw_decode($step->arguments);
                    $result = !empty($step->construct) ? $callee->pwConstruct($args) : $callee(...$args);
                    $outcome = $result instanceof WorldsPending ? ['promise' => $result] : ['returns' => $result];
                } catch (Throwable $error) { $outcome = ['throws' => $error->getMessage()]; }
                if (isset($outcome['promise'])) {
                    if (!empty($step->handle)) { $handles[$step->handle] = $outcome['promise']; $outcome = ['pending' => true]; }
                    else $outcome = pw_settle($outcome['promise']);
                }
                if (!empty($step->as) && array_key_exists('returns', $outcome)) $names[$step->as] = $outcome['returns'];
                if (!empty($step->as) && array_key_exists('resolves', $outcome)) $names[$step->as] = $outcome['resolves'];
                foreach (['returns', 'resolves'] as $key) if (array_key_exists($key, $outcome)) $outcome[$key] = pw_encode($outcome[$key]);
                break;
            case 'await':
                $outcome = pw_settle($handles[$step->handle]);
                if (!empty($step->as) && array_key_exists('resolves', $outcome)) $names[$step->as] = $outcome['resolves'];
                if (array_key_exists('resolves', $outcome)) $outcome['resolves'] = pw_encode($outcome['resolves']);
                break;
        }
        $outcomes[] = $outcome === null ? null : (object) $outcome;
    }
    return [$outcomes, $controls->audit()];
}

foreach (array_slice($argv, 1) as $file) {
    $vector = WorldsJson::parse(file_get_contents($file));
    [$outcomes, $audit] = pw_run($vector);
    echo WorldsJson::stringify(['name' => $vector->name, 'outcomes' => $outcomes, 'audit' => $audit]), "\n";
}
