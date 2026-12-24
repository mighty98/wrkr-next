FROM golang:1.22-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 go build -o /out/quote .
FROM alpine:3.21
COPY --from=build /out/quote /usr/local/bin/quote
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/quote"]
