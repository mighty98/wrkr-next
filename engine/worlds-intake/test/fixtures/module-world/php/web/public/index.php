<?php
require __DIR__ . '/../vendor/autoload.php';

use App\Http\Checkout;
use Symfony\Component\HttpFoundation\Request;

Checkout::handle(Request::createFromGlobals())->send();
