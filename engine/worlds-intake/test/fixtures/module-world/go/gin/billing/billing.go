// Package billing prices orders and charges them through the payment provider.
package billing

import (
	"errors"
	"net/http"
	"os"
)

// Quote is the price of an order.
type Quote struct {
	Total    int    `json:"total"`
	Currency string `json:"currency"`
}

// Price asks the pricing service for an order's quote.
func Price(sku string, quantity int) (Quote, error) {
	if _, err := http.Get(os.Getenv("PRICING_ENDPOINT") + "/v1/quotes/" + sku); err != nil {
		return Quote{}, err
	}
	return Quote{}, errors.New("unexpected pricing response")
}

// Processor charges a quote.
type Processor interface {
	Charge(quote Quote) (string, error)
}

// Provider is the real payment provider client.
type Provider struct{ Endpoint string }

// Charge charges the quote at the provider.
func (p *Provider) Charge(quote Quote) (string, error) {
	if _, err := http.Post(p.Endpoint+"/v1/charges", "application/json", nil); err != nil {
		return "", err
	}
	return "", errors.New("unexpected provider response")
}
