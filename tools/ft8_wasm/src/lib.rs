// SPDX-License-Identifier: GPL-3.0-only
//! ft8-rs's C interface (ffi/include/ft8.h, exported as is) plus a byte allocator, so that the page can
//! put samples, strings and structs in the module's memory.
pub use ft8ffi;

use std::alloc::{alloc, dealloc, Layout};

/// `n` bytes, 8-aligned (f64 fields); null for 0 or failure.
#[no_mangle]
pub extern "C" fn ft8w_alloc(n: usize) -> *mut u8 {
    match Layout::from_size_align(n.max(1), 8) {
        Ok(layout) => unsafe { alloc(layout) },
        Err(_) => std::ptr::null_mut(),
    }
}

/// Frees what ft8w_alloc returned, with the same size.
#[no_mangle]
pub unsafe extern "C" fn ft8w_free(p: *mut u8, n: usize) {
    if !p.is_null() {
        if let Ok(layout) = Layout::from_size_align(n.max(1), 8) {
            dealloc(p, layout);
        }
    }
}
