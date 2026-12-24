package app.web;

import java.security.Principal;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;

@RestController
public class OrderController {
    private final OrderRepository orders;

    public OrderController(OrderRepository orders) {
        this.orders = orders;
    }

    @GetMapping("/orders/{id}")
    public Order one(@PathVariable Long id) {
        return orders.findById(id).orElseThrow();
    }

    @GetMapping("/my/orders/{id}")
    public Order mine(@PathVariable Long id, Principal principal) {
        return orders.findByIdAndOwner(id, principal.getName()).orElseThrow();
    }

    @GetMapping("/orders/{id}/again")
    public Order again(@PathVariable Long id, Principal principal) {
        return orders.findById(id).filter(o -> o.owner().equals(principal.getName())).orElseThrow();
    }
}
