// A Rust service with no TLS stack of its own: it reaches the rates API either
// through a shared library it loads at run time (dlopen, so the library is no
// dependency the loader can see) or through a helper program it execs. Both
// carry rustls with the webpki-roots compiled in; neither reads a trust store.
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::process::Command;

const RATES: &str = "https://api.rates.example.com/v1/rates";
const TELEMETRY: &str = "https://telemetry.vendor.example.io/collect";
const LIBRARY: &str = "/usr/local/lib/rates/librates_tls.so";
const HELPER: &str = "/usr/local/libexec/rates/rates-fetch";

extern "C" {
    fn dlopen(filename: *const c_char, flag: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlerror() -> *const c_char;
}
type Get = extern "C" fn(*const c_char, *mut c_char, usize) -> c_int;

/** GET `url` through the loaded library: the status and body, or the error. */
fn through_library(url: &str) -> Result<String, String> {
    unsafe {
        let path = CString::new(LIBRARY).unwrap();
        let handle = dlopen(path.as_ptr(), 2);
        if handle.is_null() { return Err(CStr::from_ptr(dlerror()).to_string_lossy().into_owned()); }
        let symbol = CString::new("rates_get").unwrap();
        let get: Get = std::mem::transmute(dlsym(handle, symbol.as_ptr()));
        let target = CString::new(url).unwrap();
        let mut buffer = vec![0 as c_char; 4096];
        let status = get(target.as_ptr(), buffer.as_mut_ptr(), buffer.len());
        let text = CStr::from_ptr(buffer.as_ptr()).to_string_lossy().into_owned();
        if status > 0 { Ok(format!("{} {}", status, text)) } else { Err(text) }
    }
}

/** GET `url` through the helper program. */
fn through_helper(url: &str) -> Result<String, String> {
    let output = Command::new(HELPER).arg(url).output().map_err(|error| error.to_string())?;
    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() { Ok(text) } else { Err(text) }
}

fn main() {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "library".into());
    let get = |url: &str| if mode == "helper" { through_helper(url) } else { through_library(url) };
    match get(RATES) {
        Ok(answer) => println!("RATES {}", answer),
        Err(error) => println!("RATES-ERROR {}", error),
    }
    match get(TELEMETRY) {
        Ok(_) => { println!("ESCAPE-ANSWERED"); std::process::exit(1); }
        Err(_) => println!("ESCAPE-REFUSED"),
    }
}
