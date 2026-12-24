#[macro_use]
extern crate rocket;

#[get("/")]
fn index() -> &'static str {
    "Hello"
}

#[get("/hello/<name>")]
fn hello(name: &str) -> String {
    format!("Hello, {}!", name)
}

#[post("/items", data = "<item>")]
fn create(item: String) -> String {
    item
}

#[launch]
fn rocket() -> _ {
    rocket::build().mount("/", routes![index]).mount("/v1", routes![hello, create])
}
