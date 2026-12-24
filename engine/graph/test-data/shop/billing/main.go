package main

import (
	"net/http"
)

func Charge(id string) error {
	_, err := http.Get("http://api:3000/api/orders/" + id)
	return err
}

func main() {
	http.HandleFunc("/billing/charge", func(w http.ResponseWriter, r *http.Request) { Charge(r.URL.Query().Get("id")) })
	http.ListenAndServe(":4000", nil)
}
