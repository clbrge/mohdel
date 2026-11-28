--- Transport over LuaSocket's `socket.unix` stream sockets.
local unix = require('socket.unix')
local protocol = require('mohdel.protocol')

local M = {}

local function fail(err)
  error(protocol.typed_error('NET_ERROR', 'thin-gate socket error',
    { detail = tostring(err), retryable = true }), 0)
end

-- A gate refusing a request may answer and close before reading all of
-- it, so the send fails with the refusal already in the socket. A 200
-- cannot answer a request the gate never had in full.
local function refusal(sock)
  local line = sock:receive('*l')
  local status = line and tonumber(line:match('^HTTP/%d%.%d (%d%d%d)'))
  if status and status ~= 200 then return line end
  return nil
end

function M.request(socket_path, method, path, body)
  local sock = unix.stream()
  local ok, err = sock:connect(socket_path)
  if not ok then fail(err) end
  local sent, send_err = sock:send(protocol.request(method, path, body))
  local status_line
  if not sent then
    status_line = refusal(sock)
    if not status_line then
      sock:close()
      fail(send_err)
    end
  end

  local src = {}

  function src:read_line()
    if status_line then
      local line = status_line
      status_line = nil
      return line
    end
    local line, rerr = sock:receive('*l')
    if line ~= nil then return line end
    if rerr == 'closed' then return nil end
    fail(rerr)
  end

  function src:read(n)
    local data, rerr, partial = sock:receive(n)
    if data ~= nil then return data end
    if rerr == 'closed' then
      if partial ~= nil and #partial > 0 then return partial end
      return nil
    end
    fail(rerr)
  end

  function src:close()
    sock:close()
  end

  return src
end

return M
