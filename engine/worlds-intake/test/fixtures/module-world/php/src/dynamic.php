<?php
namespace App;

use App\Mail\Mailer;

function run(): string
{
    class_alias(Mailer::class, 'Postman');
    return Mailer::send('x');
}
