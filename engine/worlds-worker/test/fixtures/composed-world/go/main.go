package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"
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

// A CLI that quotes a rate from an outside service and then tries a second,
// unmodelled one. Its argv and env come from the process world; the outside
// services are answered, or refused, by the network world.
func main() {
	base := "EUR"
	if len(os.Args) > 1 {
		base = os.Args[1]
	}
	label := os.Getenv("PW_LABEL")
	if label == "" {
		label = "rate"
	}
	quote, err := get("https://api.rates.example.com/v1/rates")
	if err != nil {
		fmt.Fprintln(os.Stderr, "rates:", err)
		os.Exit(2)
	}
	fmt.Printf("%s=%s:%v\n", label, base, quote["rate"])
	fmt.Printf("year=%d\n", time.Now().UTC().Year())
	if _, err := get("https://telemetry.vendor.example.io/collect"); err == nil {
		fmt.Println("telemetry=answered")
		os.Exit(1)
	}
	fmt.Println("telemetry=refused")
}
