FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN go get google.golang.org/grpc@v1.67.1 && go mod tidy && CGO_ENABLED=0 go build -o /rates .
# scratch: no system trust store at all, so trust must come from SSL_CERT_FILE.
FROM scratch
COPY --from=build /rates /rates
ENTRYPOINT ["/rates"]
