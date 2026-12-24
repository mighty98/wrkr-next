// A parking fee service: GET /quote?minutes=N prices a stay from the city's tariff API. Fees are charged per started
// hour. GET /health answers ok.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"strconv"
	"time"
)

type tariff struct {
	Zone         string `json:"zone"`
	CentsPerHour int    `json:"cents_per_hour"`
	DailyCap     int    `json:"daily_cap_cents"`
}

var tariffURL = "https://api.tariffs.example.com/v1/tariffs/central"

func fetchTariff() (tariff, error) {
	var t tariff
	resp, err := http.Get(tariffURL)
	if err != nil {
		return t, err
	}
	defer resp.Body.Close()
	return t, json.NewDecoder(resp.Body).Decode(&t)
}

func quoteID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func quote(w http.ResponseWriter, r *http.Request) {
	minutes, err := strconv.Atoi(r.URL.Query().Get("minutes"))
	if err != nil || minutes < 0 {
		w.WriteHeader(http.StatusBadRequest)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "minutes must be a whole number"})
		return
	}
	t, err := fetchTariff()
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		_ = json.NewEncoder(w).Encode(map[string]string{"error": "tariffs unavailable"})
		return
	}
	cents := fee(minutes, t)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"zone": t.Zone, "minutes": minutes, "cents": cents, "quote": quoteID(), "at": time.Now().UTC().Format(time.RFC3339),
	})
}

func main() {
	http.HandleFunc("/quote", quote)
	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) })
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	log.Fatal(http.ListenAndServe(":"+port, nil))
}
