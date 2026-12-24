FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY rates rates
COPY rates-tls rates-tls
COPY rates-fetch rates-fetch
RUN cargo build --release --locked
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /src/target/release/rates /usr/local/bin/rates
COPY --from=build /src/target/release/rates-fetch /usr/local/libexec/rates/rates-fetch
COPY --from=build /src/target/release/librates_tls.so /usr/local/lib/rates/librates_tls.so
ENTRYPOINT ["/usr/local/bin/rates"]
CMD ["library"]
