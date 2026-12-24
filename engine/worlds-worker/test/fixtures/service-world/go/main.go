// A net/http service: env, wall clock, crypto randomness and an outside API in one route.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"math"
	"net/http"
	"os"
	"time"
)

func main() {
	http.HandleFunc("/quote", func(w http.ResponseWriter, r *http.Request) {
		response, err := http.Get("https://api.rates.example.com/v1/rates")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer response.Body.Close()
		var rates struct{ Rate float64 }
		json.NewDecoder(response.Body).Decode(&rates)
		id := make([]byte, 8)
		rand.Read(id)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"greeting": os.Getenv("GREETING"), "at": time.Now().UTC().Format(time.RFC3339Nano), "id": hex.EncodeToString(id), "quote": int(math.Round(100 * rates.Rate))})
	})
	http.ListenAndServe("0.0.0.0:8080", nil)
}
