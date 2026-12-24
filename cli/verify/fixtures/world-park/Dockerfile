FROM golang:1.24-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
RUN CGO_ENABLED=0 go build -o /out/park .
FROM alpine:3.21
RUN apk add --no-cache ca-certificates
COPY --from=build /out/park /usr/local/bin/park
EXPOSE 8080
CMD ["park"]
