package main

import (
	"fmt"
	"os"
	"strconv"

	"example.com/shop/pay"
)

type checkout struct {
	gateway pay.Gateway
}

func (c checkout) run(amount int) int {
	receipt, err := pay.Charge(amount, "eur")
	if err != nil {
		fmt.Println("charge failed:", err)
		return 2
	}
	fmt.Printf("charged %s for %d\n", receipt.ID, receipt.Amount)
	if amount > 100 {
		if err := c.gateway.Refund(receipt.ID); err != nil {
			fmt.Println("refund failed:", err)
			return 3
		}
		fmt.Println("refunded", receipt.ID)
	}
	return 0
}

func main() {
	amount, _ := strconv.Atoi(os.Args[1])
	os.Exit(checkout{gateway: pay.NewGateway()}.run(amount))
}
