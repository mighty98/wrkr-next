package main

import (
	"database/sql"
	"fmt"
	"os"

	_ "github.com/lib/pq"
)

// An order CLI: it records one order and prints every order. Its database
// is reached through DATABASE_URL, which a storage world binds to an owned
// postgres seeded with synthetic orders.
func main() {
	db, err := sql.Open("postgres", os.Getenv("DATABASE_URL"))
	if err != nil {
		fmt.Fprintln(os.Stderr, "open:", err)
		os.Exit(2)
	}
	defer db.Close()
	sku := "W-1"
	if len(os.Args) > 1 {
		sku = os.Args[1]
	}
	if _, err := db.Exec("INSERT INTO orders (sku, quantity) VALUES ($1, $2)", sku, 3); err != nil {
		fmt.Fprintln(os.Stderr, "insert:", err)
		os.Exit(3)
	}
	rows, err := db.Query("SELECT sku, quantity FROM orders ORDER BY id")
	if err != nil {
		fmt.Fprintln(os.Stderr, "select:", err)
		os.Exit(4)
	}
	defer rows.Close()
	for rows.Next() {
		var sku string
		var quantity int
		if err := rows.Scan(&sku, &quantity); err != nil {
			os.Exit(5)
		}
		fmt.Printf("%s=%d\n", sku, quantity)
	}
}
