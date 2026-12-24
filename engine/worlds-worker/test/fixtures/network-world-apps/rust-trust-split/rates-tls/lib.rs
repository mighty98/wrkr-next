// The service's TLS client, as a shared library: rustls with webpki-roots.
use std::ffi::{c_char, c_int, CStr};

fn answer(url: &str) -> Result<(u16, String), String> {
    let agent = ureq::AgentBuilder::new().timeout(std::time::Duration::from_secs(10)).build();
    match agent.get(url).call() {
        Ok(response) => { let status = response.status(); Ok((status, response.into_string().unwrap_or_default())) }
        Err(error) => Err(error.to_string()),
    }
}

/// GET `url`; write the body (or the error) into `out` and return the status, or -1.
#[no_mangle]
pub extern "C" fn rates_get(url: *const c_char, out: *mut c_char, capacity: usize) -> c_int {
    let url = unsafe { CStr::from_ptr(url) }.to_string_lossy().into_owned();
    let (status, text) = match answer(&url) { Ok((status, body)) => (status as c_int, body), Err(error) => (-1, error) };
    let bytes = text.as_bytes();
    let length = bytes.len().min(capacity.saturating_sub(1));
    unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr() as *const c_char, out, length); *out.add(length) = 0; }
    status
}
