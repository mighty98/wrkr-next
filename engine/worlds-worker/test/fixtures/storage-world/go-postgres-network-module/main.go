package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"time"

	_ "github.com/lib/pq"

	"example.com/orders/pricing"
)

// An order CLI that prices its order from an outside rates service and
// records it. The rates service is answered by a network world, the database
// (DATABASE_URL) by a storage world, its pricing function by a module tier,
// and the process inputs by a process world.
func main() {
	client := &http.Client{Timeout: 10 * time.Second}
	response, err := client.Get("https://api.rates.example.com/v1/rates")
	if err != nil {
		fmt.Fprintln(os.Stderr, "rates:", err)
		os.Exit(2)
	}
	defer response.Body.Close()
	var quote map[string]any
	if err := json.NewDecoder(response.Body).Decode(&quote); err != nil {
		os.Exit(3)
	}
	db, err := sql.Open("postgres", os.Getenv("DATABASE_URL"))
	if err != nil {
		os.Exit(4)
	}
	defer db.Close()
	if _, err := db.Exec("INSERT INTO orders (sku, quantity) VALUES ($1, $2)", fmt.Sprintf("RATE-%v", quote["rate"]), pricing.Quantity(quote["rate"])); err != nil {
		fmt.Fprintln(os.Stderr, "insert:", err)
		os.Exit(5)
	}
	rows, err := db.Query("SELECT sku, quantity FROM orders ORDER BY id")
	if err != nil {
		os.Exit(6)
	}
	defer rows.Close()
	for rows.Next() {
		var sku string
		var quantity int
		rows.Scan(&sku, &quantity)
		fmt.Printf("%s=%d\n", sku, quantity)
	}
}
