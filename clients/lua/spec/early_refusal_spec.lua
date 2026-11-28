-- As the README asks of a program: LuaSocket's core ignores SIGPIPE.
require('socket')
local mohdel = require('mohdel')

local SERVER = [[
local unix = require('socket.unix')
local path, status, body = arg[1], arg[2], arg[3]
local server = assert(unix.stream())
assert(server:bind(path))
assert(server:listen(1))
io.write('ready\n')
io.flush()
local conn = assert(server:accept())
local seen = 0
while seen < 1024 * 1024 do
  local data, _, partial = conn:receive(65536)
  local got = data or partial
  if not got or #got == 0 then break end
  seen = seen + #got
end
conn:send('HTTP/1.1 ' .. status .. '\r\ncontent-type: application/json\r\ncontent-length: '
  .. #body .. '\r\n\r\n' .. body)
conn:close()
server:close()
]]

local REFUSAL = '{"message":"request body exceeds maximum size","severity":"error",'
  .. '"retryable":false,"type":"PROTOCOL_PAYLOAD_TOO_LARGE"}'

local function quote(s)
  return "'" .. s:gsub("'", "'\\''") .. "'"
end

local function call_refusing_gate(status, body)
  local path = os.tmpname()
  os.remove(path)
  local script = os.tmpname()
  local f = assert(io.open(script, 'wb'))
  f:write(SERVER)
  f:close()
  local server = assert(io.popen(table.concat({ 'lua', quote(script), quote(path), quote(status), quote(body) }, ' ')))
  assert.are.equal('ready', server:read('*l'))

  local client = mohdel.connect({ socket = path })
  local ok, err = pcall(client.call, client, {
    callId = 'c-1', authId = 'u-1', auth = { key = '' },
    model = 'local/llama3.1-8b', prompt = string.rep('x', 32 * 1024 * 1024),
  })
  server:close()
  os.remove(script)
  os.remove(path)
  assert.is_false(ok)
  return err
end

describe('a refusal sent before the body is read', function()
  it('is the gate typed error', function()
    local err = call_refusing_gate('413 Payload Too Large', REFUSAL)
    assert.are.equal('PROTOCOL_PAYLOAD_TOO_LARGE', err.type)
    assert.is_false(err.retryable)
  end)

  it('stays NET_ERROR when the answer is a 200', function()
    local err = call_refusing_gate('200 OK', '{}')
    assert.are.equal('NET_ERROR', err.type)
    assert.is_true(err.retryable)
  end)
end)
