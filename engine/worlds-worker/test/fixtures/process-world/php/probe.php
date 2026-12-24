<?php
// getenv('IGNORED') in a comment is not a boundary.
$args = array_slice($argv, 1);
$name = getenv('PW_NAME');
if ($name === false) $name = '-';
$stdin = stream_get_contents(STDIN);
$content = file_exists('input.txt') ? file_get_contents('input.txt') : '-';
file_put_contents('result.txt', $name . ':' . trim($content));
$now = (int) floor(microtime(true) * 1000);
$noise = bin2hex(random_bytes(8));
echo 'args=' . implode(',', $args) . "\n";
echo 'name=' . $name . "\n";
echo 'stdin=' . trim($stdin) . "\n";
echo 'file=' . trim($content) . "\n";
echo 'now=' . $now . "\n";
echo 'random=' . $noise . "\n";
fwrite(STDERR, "probe done\n");
exit(count($args) > 0 && $args[0] === 'fail' ? 3 : 0);
