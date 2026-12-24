FROM composer:2 AS vendor
WORKDIR /app
COPY composer.json composer.lock ./
RUN composer install --no-dev --no-interaction --no-progress --no-scripts --prefer-dist --ignore-platform-reqs

FROM php:8.3-cli-alpine
WORKDIR /app
COPY router.php .
COPY src src
COPY --from=vendor /app/vendor vendor
EXPOSE 8080
CMD ["php", "-S", "0.0.0.0:8080", "router.php"]
