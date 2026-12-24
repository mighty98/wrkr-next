<?php
use Slim\Factory\AppFactory;
use Slim\Routing\RouteCollectorProxy;

$app = AppFactory::create();

$app->get('/hello/{name}', function ($request, $response, $args) {
    return $response;
});

$app->group('/api', function (RouteCollectorProxy $group) {
    $group->get('/users', function ($request, $response) {
        return $response;
    });
    $group->map(['PUT', 'PATCH'], '/users/{id}', function ($request, $response) {
        return $response;
    });
});

$app->run();
