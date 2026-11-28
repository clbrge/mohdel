//// Byte transport to the gate. The default opens the unix socket with
//// `gen_tcp`; tests substitute a `Transport` that replays bytes.

import gleam/option.{type Option}
import gleam/result

pub type Socket

/// `recv` yields the next bytes, `Ok(None)` at end of stream.
pub type Source {
  Source(recv: fn() -> Result(Option(BitArray), String), close: fn() -> Nil)
}

/// Opens a connection to the socket path and sends the request bytes.
pub type Transport =
  fn(String, BitArray) -> Result(Source, String)

@external(erlang, "mohdel_ffi", "connect")
fn connect(path: String) -> Result(Socket, String)

@external(erlang, "mohdel_ffi", "send")
fn send(socket: Socket, bytes: BitArray) -> Result(Nil, String)

@external(erlang, "mohdel_ffi", "refusal")
fn refusal(socket: Socket) -> Result(Nil, Nil)

@external(erlang, "mohdel_ffi", "recv")
fn recv(socket: Socket) -> Result(Option(BitArray), String)

@external(erlang, "mohdel_ffi", "close")
fn close(socket: Socket) -> Nil

pub fn unix_socket(path: String, request: BitArray) -> Result(Source, String) {
  use socket <- result.try(connect(path))
  let source =
    Source(recv: fn() { recv(socket) }, close: fn() { close(socket) })
  case send(socket, request) {
    Ok(Nil) -> Ok(source)
    Error(reason) ->
      // A gate refusing a request may answer and close before reading all
      // of it, so the send fails with the refusal already in the socket. A
      // 200 cannot answer a request the gate never had in full.
      case refusal(socket) {
        Ok(Nil) -> Ok(source)
        Error(Nil) -> {
          close(socket)
          Error(reason)
        }
      }
  }
}
