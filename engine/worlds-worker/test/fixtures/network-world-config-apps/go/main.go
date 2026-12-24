// A Go service whose rates API base URL comes from the environment. It trusts
// only the system roots (SSL_CERT_FILE on Linux).
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

type Rates struct{ base string }

func NewRates(baseURL string) *Rates { return &Rates{base: baseURL} }

func (r *Rates) Quote(client *http.Client) {
	response, err := client.Get(r.base + "/v1/rates")
	if err != nil {
		fmt.Println("RATES-ERROR", err)
		return
	}
	body, _ := io.ReadAll(response.Body)
	fmt.Println("RATES", response.StatusCode, string(body))
}

func main() {
	client := &http.Client{Timeout: 10 * time.Second}
	NewRates(os.Getenv("RATES_URL")).Quote(client)
	if _, err := client.Get("https://telemetry.vendor.example.io/collect"); err != nil {
		fmt.Println("ESCAPE-REFUSED")
	} else {
		fmt.Println("ESCAPE-ANSWERED")
		os.Exit(1)
	}
}
