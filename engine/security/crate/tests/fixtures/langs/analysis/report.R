library(shiny)

server <- function(input, output) {
  output$result <- renderText({
    eval(parse(text = input$formula))
  })
  output$safe <- renderText({
    as.numeric(input$amount) * 2
  })
}
