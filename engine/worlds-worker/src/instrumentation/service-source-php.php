<?php
/* Request-local included-file evidence and, when the Zend extension loads,
 * bounded user-function entries. No lines, request values or source bytes are exported. */
if (defined('WORLDS_OBSERVER_GUEST_STARTED')) return;
define('WORLDS_OBSERVER_GUEST_STARTED', true);
$worldsRoot = __DIR__;
$worldsManifest = json_decode(@file_get_contents($worldsRoot . '/manifest.json'), true);
$worldsConfig = json_decode(@file_get_contents($worldsRoot . '/config.json'), true);
$worldsParent = $_SERVER['HTTP_TRACEPARENT'] ?? '';
if (is_array($worldsManifest) && is_array($worldsConfig)
    && is_string($worldsParent)
    && preg_match('/^00-([a-fA-F0-9]{32})-([a-fA-F0-9]{16})-01$/D', $worldsParent, $worldsMatch)
    && hexdec($worldsMatch[1]) != 0 && hexdec($worldsMatch[2]) != 0) {
    $worldsEndpoint = parse_url($worldsConfig['endpoint'] ?? '');
    if (is_array($worldsEndpoint) && ($worldsEndpoint['scheme'] ?? '') === 'http'
        && isset($worldsEndpoint['host'], $worldsEndpoint['port'])
        && ($worldsEndpoint['path'] ?? '') === '/v1/traces') {
        $worldsStart = sprintf('%.0f', microtime(true) * 1000000000);
        register_shutdown_function(static function () use ($worldsManifest, $worldsEndpoint, $worldsMatch, $worldsStart): void {
            $source = static function (string $file) use ($worldsManifest): ?array {
                $real = realpath($file);
                if ($real === false || !is_file($real)) return null;
                $size = @filesize($real);
                if ($size === false || $size > 1048576) return null;
                $digest = @hash_file('sha256', $real);
                if (!is_string($digest)) return null;
                $entry = $worldsManifest[$digest] ?? null;
                return is_array($entry) && isset($entry['path']) && is_string($entry['path'])
                    ? ['path' => $entry['path'], 'digest' => 'sha256:' . $digest] : null;
            };
            $paths = [];
            foreach (get_included_files() as $file) {
                if (count($paths) >= 256) break;
                $entry = $source($file);
                if ($entry) $paths[$entry['path']] = $entry['digest'];
            }
            $functions = [];
            if (extension_loaded('worlds_observer') && function_exists('worlds_observed_functions')) {
                foreach (worlds_observed_functions() as $item) {
                    if (count($functions) >= 128) break;
                    if (!is_array($item) || !isset($item['file'], $item['name'])
                        || !is_string($item['file']) || !is_string($item['name'])
                        || strlen($item['name']) > 256 || preg_match('/[\x00-\x1f]/', $item['name'])) continue;
                    $entry = $source($item['file']);
                    if ($entry) $functions[] = [$entry['path'], $entry['digest'], $item['name']];
                }
            }
            if (!$paths && !$functions) return;
            ksort($paths, SORT_STRING);
            $trace = strtolower($worldsMatch[1]);
            $parent = strtolower($worldsMatch[2]);
            // The same traceparent can cover several HTTP actions. A fresh
            // request nonce keeps their spans distinct in the collector.
            try { $nonce = bin2hex(random_bytes(8)); } catch (Throwable $error) { return; }
            $spanId = static fn(string $name): string => substr(hash('sha256', $trace . ':' . $parent . ':' . $nonce . ':' . $name), 0, 16);
            $requestId = $spanId('request');
            $times = ['startTimeUnixNano' => $worldsStart, 'endTimeUnixNano' => sprintf('%.0f', microtime(true) * 1000000000)];
            $spans = [['traceId' => $trace, 'parentSpanId' => $parent, 'spanId' => $requestId,
                'name' => 'observed-http-request', 'kind' => 2] + $times];
            foreach ($paths as $path => $digest) {
                $spans[] = ['traceId' => $trace, 'parentSpanId' => $requestId, 'spanId' => $spanId($path),
                    'name' => 'observed-source-include', 'kind' => 1,
                    'attributes' => [
                        ['key' => 'code.file.path', 'value' => ['stringValue' => $path]],
                        ['key' => 'worlds.source.observation', 'value' => ['stringValue' => 'include']],
                        ['key' => 'worlds.source.digest', 'value' => ['stringValue' => $digest]],
                    ]] + $times;
            }
            $resources = [['resource' => ['attributes' => [
                ['key' => 'service.name', 'value' => ['stringValue' => 'worlds-observed-php-inclusion']],
            ]], 'scopeSpans' => [['scope' => ['name' => 'worlds.request-source-inclusion'], 'spans' => $spans]]]];
            if ($functions) {
                $functionRequestId = $spanId('function-request');
                $functionSpans = [['traceId' => $trace, 'parentSpanId' => $parent, 'spanId' => $functionRequestId,
                    'name' => 'observed-http-request', 'kind' => 2] + $times];
                foreach ($functions as $index => [$path, $digest, $name]) {
                    $functionSpans[] = ['traceId' => $trace, 'parentSpanId' => $functionRequestId,
                        'spanId' => $spanId('function:' . $index . ':' . $path . ':' . $name),
                        'name' => 'observed-source-function-entry', 'kind' => 1,
                        'attributes' => [
                            ['key' => 'code.file.path', 'value' => ['stringValue' => $path]],
                            ['key' => 'code.function.name', 'value' => ['stringValue' => $name]],
                            ['key' => 'worlds.source.observation', 'value' => ['stringValue' => 'function-entry']],
                            ['key' => 'worlds.source.digest', 'value' => ['stringValue' => $digest]],
                        ]] + $times;
                }
                $resources[] = ['resource' => ['attributes' => [
                    ['key' => 'service.name', 'value' => ['stringValue' => 'worlds-observed-php-function']],
                ]], 'scopeSpans' => [['scope' => ['name' => 'worlds.request-user-function-entry'], 'spans' => $functionSpans]]];
            }
            $packet = ['resourceSpans' => $resources];
            $body = json_encode($packet, JSON_UNESCAPED_SLASHES);
            if (!is_string($body) || strlen($body) > 131072) return;
            $socket = @stream_socket_client('tcp://' . $worldsEndpoint['host'] . ':' . $worldsEndpoint['port'], $errno, $error, 1);
            if ($socket === false) return;
            stream_set_timeout($socket, 1);
            $request = "POST /v1/traces HTTP/1.1\r\nHost: " . $worldsEndpoint['host']
                . "\r\nContent-Type: application/json\r\nContent-Length: " . strlen($body)
                . "\r\nConnection: close\r\n\r\n" . $body;
            $offset = 0;
            $length = strlen($request);
            while ($offset < $length) {
                $written = @fwrite($socket, substr($request, $offset));
                if (!is_int($written) || $written <= 0) break;
                $offset += $written;
            }
            @fclose($socket);
        });
    }
}
