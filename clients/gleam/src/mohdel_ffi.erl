-module(mohdel_ffi).
-export([connect/1, send/2, refusal/1, recv/1, close/1, call_id/0]).

reason(Reason) -> list_to_binary(io_lib:format("~p", [Reason])).

%% `socket`, not `gen_tcp`: after a failed send gen_tcp reports the socket
%% closed and drops what the peer sent before closing.
connect(Path) ->
    case socket:open(local, stream, default) of
        {ok, Sock} ->
            case socket:connect(Sock, #{family => local, path => Path}) of
                ok -> {ok, Sock};
                {error, Reason} -> socket:close(Sock), {error, reason(Reason)}
            end;
        {error, Reason} -> {error, reason(Reason)}
    end.

send(Sock, Bin) ->
    case socket:send(Sock, Bin) of
        ok -> {ok, nil};
        {error, {Reason, _Rest}} -> {error, reason(Reason)};
        {error, Reason} -> {error, reason(Reason)}
    end.

%% {ok, nil} when a non-200 status line waits in the socket, left unread.
refusal(Sock) ->
    case socket:recv(Sock, 0, [peek], infinity) of
        {ok, <<"HTTP/1.", _, " ", Code:3/binary, _/binary>>} when Code =/= <<"200">> -> {ok, nil};
        _ -> {error, nil}
    end.

%% {ok, {some, Bytes}} | {ok, none} at EOF | {error, Reason}
recv(Sock) ->
    case socket:recv(Sock, 0, infinity) of
        {ok, Bin} -> {ok, {some, Bin}};
        {error, closed} -> {ok, none};
        {error, Reason} -> {error, reason(Reason)}
    end.

close(Sock) ->
    socket:close(Sock),
    nil.

call_id() ->
    Ts = integer_to_binary(erlang:system_time(millisecond)),
    N = integer_to_binary(erlang:unique_integer([positive])),
    <<"g_", Ts/binary, "_", N/binary>>.
