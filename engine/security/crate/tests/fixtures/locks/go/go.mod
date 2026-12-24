module example.com/shop

go 1.21

require golang.org/x/net v0.38.0 // indirect

require (
	golang.org/x/text v0.3.7
	"github.com/pkg/errors" v0.9.1 // indirect
	example.com/lib v1.0.0
	github.com/acme/forked v1.0.0
)

replace example.com/lib => ../lib

replace (
	github.com/acme/forked v1.0.0 => github.com/dgrijalva/jwt-go v3.2.0+incompatible
)

exclude golang.org/x/text v0.3.6
