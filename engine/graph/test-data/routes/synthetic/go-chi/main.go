package main

import (
	"net/http"

	"github.com/go-chi/chi/v5"
)

func articleRouter() http.Handler {
	r := chi.NewRouter()
	r.Get("/", listArticles)
	r.Get("/{articleID}", getArticle)
	return r
}

func listArticles(w http.ResponseWriter, r *http.Request) {}

func getArticle(w http.ResponseWriter, r *http.Request) {}

func main() {
	r := chi.NewRouter()
	r.Get("/", func(w http.ResponseWriter, r *http.Request) {})
	r.Route("/admin", func(r chi.Router) {
		r.Post("/flush", func(w http.ResponseWriter, r *http.Request) {})
	})
	r.Mount("/articles", articleRouter())
	http.ListenAndServe(":3000", r)
}
