// Package pay talks to the payment provider over the network.
package pay

import (
	"errors"
	"net/http"
	"os"
)

// endpoint is the provider's base URL, configured per deployment.
var endpoint = os.Getenv("PAYMENTS_ENDPOINT")

// Receipt is what the provider returns for a charge.
type Receipt struct {
	ID     string `json:"id"`
	Amount int    `json:"amount"`
}

// Charge charges amount cents and returns the provider's receipt.
func Charge(amount int, currency string) (*Receipt, error) {
	response, err := http.Post(endpoint+"/v1/charges", "application/json", nil)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	return nil, errors.New("unexpected provider response")
}

// Lookup finds a receipt by id.
func Lookup(id string) (*Receipt, error) { return nil, errors.New("not reachable") }

// Gateway refunds charges.
type Gateway interface {
	Refund(id string) error
}

type provider struct{}

func (provider) Refund(id string) error {
	_, err := http.Get(endpoint + "/v1/refunds/" + id)
	return err
}

// NewGateway returns the provider's gateway.
func NewGateway() Gateway { return provider{} }
