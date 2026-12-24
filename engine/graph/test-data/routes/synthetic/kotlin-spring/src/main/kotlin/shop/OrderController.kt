package shop

import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/orders")
class OrderController(private val service: OrderService) {
    @GetMapping
    fun list(): List<Order> = service.all()

    @GetMapping("/{id}")
    fun get(@PathVariable id: Long): Order {
        return service.find(id)
    }

    @PostMapping(value = ["", "/bulk"])
    fun create(@RequestBody order: Order): Order {
        return service.save(order)
    }

    @RequestMapping(path = ["/{id}"], method = [RequestMethod.DELETE])
    fun delete(@PathVariable id: Long) {
        service.delete(id)
    }
}
