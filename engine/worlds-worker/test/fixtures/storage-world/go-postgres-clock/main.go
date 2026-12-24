package main

import (
	"database/sql"
	"fmt"
	"os"
	"time"

	_ "github.com/lib/pq"
)

// An order CLI whose rows are stamped by the database: created_at is the
// engine's DEFAULT now(). It records one order, then prints when it ran and
// every order with the time the engine stamped it.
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
	fmt.Printf("ran=%s\n", time.Now().UTC().Format(time.RFC3339))
	rows, err := db.Query("SELECT sku, quantity, created_at FROM orders ORDER BY id")
	if err != nil {
		fmt.Fprintln(os.Stderr, "select:", err)
		os.Exit(4)
	}
	defer rows.Close()
	for rows.Next() {
		var sku string
		var quantity int
		var created time.Time
		if err := rows.Scan(&sku, &quantity, &created); err != nil {
			os.Exit(5)
		}
		fmt.Printf("%s=%d@%s\n", sku, quantity, created.UTC().Format(time.RFC3339))
	}
}
