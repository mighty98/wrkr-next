package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"math"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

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
	response, err := http.Get("https://api.rates.example.com/v1/rates")
	if err != nil {
		c.JSON(http.StatusBadGateway, gin.H{"error": err.Error()})
		return
	}
	defer response.Body.Close()
	var rates struct{ Rate float64 }
	json.NewDecoder(response.Body).Decode(&rates)
	id := make([]byte, 8)
	rand.Read(id)
	c.JSON(http.StatusOK, gin.H{"charge": charge, "total": quote.Total, "currency": quote.Currency, "greeting": os.Getenv("GREETING"), "at": time.Now().UTC().Format(time.RFC3339Nano),
		"id": hex.EncodeToString(id), "quote": int(math.Round(100 * rates.Rate)), "visits": visits()})
}

// visits increments a counter in the cache REDIS_URL names, in the cache's own protocol.
func visits() int {
	cache, err := url.Parse(os.Getenv("REDIS_URL"))
	if err != nil {
		return -1
	}
	host := cache.Host
	if !strings.Contains(host, ":") {
		host += ":6379"
	}
	conn, err := net.Dial("tcp", host)
	if err != nil {
		return -1
	}
	defer conn.Close()
	conn.Write([]byte("*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n"))
	line, _ := bufio.NewReader(conn).ReadString('\n')
	count, _ := strconv.Atoi(strings.TrimSpace(strings.TrimPrefix(line, ":")))
	return count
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
