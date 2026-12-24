use actix_web::{get, post, web, App, HttpResponse, HttpServer, Responder};

#[get("/")]
async fn index() -> impl Responder {
    HttpResponse::Ok().body("hello")
}

#[post("/echo")]
async fn echo(body: String) -> impl Responder {
    HttpResponse::Ok().body(body)
}

async fn health() -> impl Responder {
    HttpResponse::Ok()
}

fn config(cfg: &mut web::ServiceConfig) {
    cfg.service(web::resource("/settings").route(web::get().to(health)).route(web::put().to(health)));
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    HttpServer::new(|| {
        App::new()
            .service(index)
            .service(web::scope("/api").service(echo).route("/health", web::get().to(health)))
            .configure(config)
    })
    .bind(("127.0.0.1", 8080))?
    .run()
    .await
}
