//! The libuv symbols the lane uses. They resolve from the `node` process when the addon loads
//! (like `napi_*`), so one `.node` serves every Node version that exports them.
//!
//! libuv's struct layouts change between releases, so handles and requests are opaque buffers:
//! sized at run time with `uv_handle_size` / `uv_req_size`, reached only through the
//! `*_get_data` / `*_set_data` accessors. Only `uv_buf_t` (a public, frozen layout) is mirrored.
use std::{
  alloc::{alloc_zeroed, dealloc, Layout},
  ffi::{c_char, c_int, c_void, CStr},
  io,
};

pub type Handle = c_void;
pub type Req = c_void;

pub const UV_RUN_NOWAIT: c_int = 2;
pub const UV_ASYNC: c_int = 1;
pub const UV_TCP: c_int = 12;
pub const UV_TIMER: c_int = 13;
pub const UV_WRITE: c_int = 3;
pub const UV_SHUTDOWN: c_int = 4;
pub const UV_EOF: isize = -4095;
#[cfg(target_os = "linux")]
pub const UV_EAGAIN: c_int = -11;
#[cfg(target_os = "macos")]
pub const UV_EAGAIN: c_int = -35;
#[cfg(windows)]
pub const UV_EAGAIN: c_int = -4088;

/// `uv_buf_t`: `{ base, len }` on unix, `{ len: u32, base }` on Windows.
#[cfg(unix)]
#[repr(C)]
pub struct Buf {
  pub base: *mut c_char,
  pub len: usize,
}
#[cfg(windows)]
#[repr(C)]
pub struct Buf {
  pub len: u32,
  pub base: *mut c_char,
}

impl Buf {
  pub fn new(base: *mut u8, len: usize) -> Self {
    Self {
      base: base.cast(),
      len: len as _,
    }
  }
}

pub type AllocCb = extern "C" fn(*mut Handle, usize, *mut Buf);
pub type ReadCb = extern "C" fn(*mut Handle, isize, *const Buf);
pub type ConnectionCb = extern "C" fn(*mut Handle, c_int);
pub type WriteCb = extern "C" fn(*mut Req, c_int);
pub type ShutdownCb = extern "C" fn(*mut Req, c_int);
pub type CloseCb = extern "C" fn(*mut Handle);
pub type AsyncCb = extern "C" fn(*mut Handle);
pub type TimerCb = extern "C" fn(*mut Handle);

extern "C" {
  pub fn uv_handle_size(ty: c_int) -> usize;
  pub fn uv_req_size(ty: c_int) -> usize;
  pub fn uv_handle_get_data(h: *const Handle) -> *mut c_void;
  pub fn uv_handle_set_data(h: *mut Handle, data: *mut c_void);
  pub fn uv_req_get_data(r: *const Req) -> *mut c_void;
  pub fn uv_req_set_data(r: *mut Req, data: *mut c_void);
  pub fn uv_tcp_init(lp: *mut c_void, h: *mut Handle) -> c_int;
  pub fn uv_tcp_open(h: *mut Handle, fd: c_int) -> c_int;
  pub fn uv_tcp_nodelay(h: *mut Handle, on: c_int) -> c_int;
  pub fn uv_tcp_getpeername(h: *const Handle, name: *mut c_void, len: *mut c_int) -> c_int;
  pub fn uv_listen(h: *mut Handle, backlog: c_int, cb: ConnectionCb) -> c_int;
  pub fn uv_accept(server: *mut Handle, client: *mut Handle) -> c_int;
  pub fn uv_read_start(h: *mut Handle, alloc: AllocCb, read: ReadCb) -> c_int;
  pub fn uv_read_stop(h: *mut Handle) -> c_int;
  pub fn uv_write(r: *mut Req, h: *mut Handle, bufs: *const Buf, n: u32, cb: WriteCb) -> c_int;
  pub fn uv_try_write(h: *mut Handle, bufs: *const Buf, n: u32) -> c_int;
  pub fn uv_shutdown(r: *mut Req, h: *mut Handle, cb: ShutdownCb) -> c_int;
  pub fn uv_close(h: *mut Handle, cb: CloseCb);
  pub fn uv_run(lp: *mut c_void, mode: c_int) -> c_int;
  pub fn uv_ref(h: *mut Handle);
  pub fn uv_unref(h: *mut Handle);
  pub fn uv_async_init(lp: *mut c_void, h: *mut Handle, cb: AsyncCb) -> c_int;
  pub fn uv_async_send(h: *mut Handle) -> c_int;
  pub fn uv_timer_init(lp: *mut c_void, h: *mut Handle) -> c_int;
  pub fn uv_timer_start(h: *mut Handle, cb: TimerCb, timeout: u64, repeat: u64) -> c_int;
  pub fn uv_timer_stop(h: *mut Handle) -> c_int;
  pub fn uv_strerror(code: c_int) -> *const c_char;
}

pub fn error(code: c_int) -> io::Error {
  // SAFETY: uv_strerror returns a static NUL-terminated string.
  let msg = unsafe { CStr::from_ptr(uv_strerror(code)) };
  io::Error::other(msg.to_string_lossy().into_owned())
}

/// A zeroed, 16-byte aligned block for a libuv handle or request of `size` bytes.
pub fn alloc(size: usize) -> *mut c_void {
  let layout = Layout::from_size_align(size, 16).expect("uv size");
  // SAFETY: size is non-zero (libuv struct sizes), layout is valid.
  unsafe { alloc_zeroed(layout).cast() }
}

/// # Safety
/// `p` came from `alloc(size)` with the same `size`, and libuv no longer uses it.
pub unsafe fn free(p: *mut c_void, size: usize) {
  dealloc(p.cast(), Layout::from_size_align(size, 16).expect("uv size"));
}
