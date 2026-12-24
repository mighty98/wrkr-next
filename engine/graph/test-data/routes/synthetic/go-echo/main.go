package main

import (
	"github.com/labstack/echo/v4"
)

func listUsers(c echo.Context) error { return nil }

func getUser(c echo.Context) error {
	return c.JSON(200, nil)
}

func main() {
	e := echo.New()
	api := e.Group("/api")
	v1 := api.Group("/v1")
	v1.GET("/users", listUsers)
	v1.GET("/users/:id", getUser)
	e.POST("/login", func(c echo.Context) error { return nil })
	e.Start(":8080")
}
