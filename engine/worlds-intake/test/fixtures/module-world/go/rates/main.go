package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	"example.com/rates/ledger"
)

func get(url string) (map[string]any, error) {
	client := &http.Client{Timeout: 10 * time.Second}
	response, err := client.Get(url)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	var body map[string]any
	return body, json.NewDecoder(response.Body).Decode(&body)
}

// A CLI that quotes a rate from an outside service, books it in the ledger
// and then tries an unmodelled outside service. The rates service is answered
// by the network world, the ledger call by the module tier, and the telemetry
// call is refused.
func main() {
	base := "EUR"
	if len(os.Args) > 1 {
		base = os.Args[1]
	}
	quote, err := get("https://api.rates.example.com/v1/rates")
	if err != nil {
		fmt.Fprintln(os.Stderr, "rates:", err)
		os.Exit(2)
	}
	rate, _ := quote["rate"].(float64)
	entry, err := ledger.Record(base, rate)
	if err != nil {
		fmt.Fprintln(os.Stderr, "ledger:", err)
		os.Exit(3)
	}
	fmt.Printf("quote=%s:%v entry=%s\n", base, rate, entry)
	if _, err := get("https://telemetry.vendor.example.io/collect"); err == nil {
		fmt.Println("telemetry=answered")
		os.Exit(1)
	}
	fmt.Println("telemetry=refused")
}
