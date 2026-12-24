<?php
namespace App\Mail;

final class Mailer
{
    public static function send(string $to, string $body): string { throw new \RuntimeException('the real mailer must not answer the importer'); }
    public static function status(): string { return 'real-status'; }
}
