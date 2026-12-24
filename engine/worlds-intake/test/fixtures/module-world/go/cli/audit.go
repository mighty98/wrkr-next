package main

import "example.com/shop/pay"

// lookups resolves receipts through a function value, which no cut can follow.
var lookups = pay.Lookup

func audit(id string) {
	if _, err := pay.Lookup(id); err == nil {
		_, _ = lookups(id)
	}
}
