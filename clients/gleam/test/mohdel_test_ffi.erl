-module(mohdel_test_ffi).
-export([queue_new/1, queue_next/1, log_new/0, log_push/2, log_all/1, refusing_gate/2]).

%% Replays a list of byte slices, one per recv, via the process dictionary.
queue_new(Slices) ->
    Ref = make_ref(),
    put(Ref, Slices),
    Ref.

queue_next(Ref) ->
    case get(Ref) of
        [] -> {ok, none};
        [H | T] -> put(Ref, T), {ok, {some, H}}
    end.

log_new() ->
    Ref = make_ref(),
    put(Ref, []),
    Ref.

log_push(Ref, Item) ->
    put(Ref, [Item | get(Ref)]),
    nil.

log_all(Ref) ->
    lists:reverse(get(Ref)).

%% A gate that reads 1 MiB of the request, answers `Status` and closes.
refusing_gate(Status, Body) ->
    Path = filename:join(os:getenv("TMPDIR", "/tmp"),
                         "mohdel-gleam-" ++ integer_to_list(erlang:unique_integer([positive])) ++ ".sock"),
    {ok, Listener} = gen_tcp:listen(0, [{ifaddr, {local, Path}}, binary, {active, false}, {packet, raw}]),
    Pid = spawn(fun() ->
        {ok, Conn} = gen_tcp:accept(Listener),
        drain(Conn, 0),
        ok = gen_tcp:send(Conn, [<<"HTTP/1.1 ">>, Status,
                                 <<"\r\ncontent-type: application/json\r\ncontent-length: ">>,
                                 integer_to_binary(byte_size(Body)), <<"\r\n\r\n">>, Body]),
        gen_tcp:close(Conn),
        gen_tcp:close(Listener),
        file:delete(Path)
    end),
    ok = gen_tcp:controlling_process(Listener, Pid),
    list_to_binary(Path).

drain(Conn, Seen) when Seen < 1048576 ->
    case gen_tcp:recv(Conn, 0) of
        {ok, Bin} -> drain(Conn, Seen + byte_size(Bin));
        _ -> ok
    end;
drain(_, _) -> ok.
