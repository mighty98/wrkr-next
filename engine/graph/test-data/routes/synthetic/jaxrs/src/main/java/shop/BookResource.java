package shop;

import jakarta.ws.rs.*;
import jakarta.ws.rs.core.Response;

@Path("/books")
@Produces("application/json")
public class BookResource {
    @GET
    public Response list() {
        return Response.ok().build();
    }

    @GET
    @Path("{isbn}")
    public Response get(@PathParam("isbn") String isbn) {
        return Response.ok(isbn).build();
    }

    @POST
    public Response create(Book book) {
        return Response.status(201).build();
    }
}
