FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml .
COPY src src
RUN cargo build --release
FROM debian:bookworm-slim
COPY --from=build /src/target/release/quote /usr/local/bin/quote
EXPOSE 8080
CMD ["/usr/local/bin/quote"]
