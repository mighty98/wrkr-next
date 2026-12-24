<?php
namespace App;

use App\Mail\Mailer;

function mail_status(): string { return Mailer::status(); }
