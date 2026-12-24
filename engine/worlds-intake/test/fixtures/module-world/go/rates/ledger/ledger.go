// Package ledger books quotes in the company ledger service.
package ledger

import (
	"errors"
	"net/http"
	"os"
)

// Record books one quote and returns the ledger entry id.
func Record(base string, rate float64) (string, error) {
	response, err := http.Post(os.Getenv("LEDGER_ENDPOINT")+"/v1/entries", "application/json", nil)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	return "", errors.New("unexpected ledger response")
}
