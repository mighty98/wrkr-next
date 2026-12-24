package main

import (
	"net/http"
	"os"
	"strconv"

	"example.com/storefront/billing"
	"github.com/gin-gonic/gin"
)

type server struct {
	processor billing.Processor
}

func (s *server) order(c *gin.Context) {
	quantity, _ := strconv.Atoi(c.DefaultQuery("quantity", "1"))
	quote, err := billing.Price(c.Param("sku"), quantity)
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	charge, err := s.processor.Charge(quote)
	if err != nil {
		c.JSON(http.StatusPaymentRequired, gin.H{"error": err.Error(), "total": quote.Total})
		return
	}
	c.JSON(http.StatusOK, gin.H{"charge": charge, "total": quote.Total, "currency": quote.Currency})
}

func router() *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	engine := gin.New()
	s := &server{processor: &billing.Provider{Endpoint: os.Getenv("PAYMENTS_ENDPOINT")}}
	engine.POST("/orders/:sku", s.order)
	return engine
}

func main() {
	engine := router()
	// One request served in process: the framework's routing, binding and
	// rendering run exactly as they do behind a listener.
	if len(os.Args) > 1 && os.Args[1] == "once" {
		request, _ := http.NewRequest(http.MethodPost, "/orders/"+os.Args[2]+"?quantity="+os.Args[3], nil)
		recorder := &responseRecorder{header: http.Header{}}
		engine.ServeHTTP(recorder, request)
		os.Stdout.Write(recorder.body)
		os.Stdout.WriteString("\n")
		os.Exit(recorder.status / 100)
	}
	addr := os.Getenv("PORT")
	if addr == "" {
		addr = "8080"
	}
	_ = engine.Run(":" + addr)
}
