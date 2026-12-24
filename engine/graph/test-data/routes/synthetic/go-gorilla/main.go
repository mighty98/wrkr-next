package main

import (
	"net/http"

	"github.com/gorilla/mux"
)

func products(w http.ResponseWriter, r *http.Request) {}

func main() {
	r := mux.NewRouter()
	api := r.PathPrefix("/api").Subrouter()
	api.HandleFunc("/products", products).Methods("GET", "POST")
	api.HandleFunc("/products/{id}", products).Methods(http.MethodGet)
	http.ListenAndServe(":8000", r)
}
