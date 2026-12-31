%%% SPDX-License-Identifier: Apache-2.0
%%% Resident Erlang debug daemon for LeetCode problems (AST instrumentation + erl_eval).
%%% Protocol: line-delimited JSON over stdin/stdout.
%%% Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
%%% Events:   ready, stopped, evalResult, exited, error.

-module(lc_dbg_daemon).
-export([main/0, main/1, step/3, enter/0, exit_fn/0]).

-define(TIME_LIMIT_DEFAULT_MS, 15000).

main(_) ->
    main().

main() ->
    ProtoGL = erlang:group_leader(),
    io:setopts(ProtoGL, [{encoding, unicode}, binary]),
    put(proto_gl, ProtoGL),
    emit(ProtoGL, #{<<"event">> => <<"ready">>}),
    loop(ProtoGL, 0).

loop(ProtoGL, Seq) ->
    case io:get_line(ProtoGL, <<"">>) of
        eof ->
            init:stop();
        {error, _} ->
            init:stop();
        LineBin ->
            Line = string:trim(to_bin(LineBin)),
            case Line of
                <<>> ->
                    loop(ProtoGL, Seq);
                _ ->
                    case safe_json_decode(Line) of
                        {ok, Msg} when is_map(Msg) ->
                            case maps:get(<<"cmd">>, Msg, undefined) of
                                <<"quit">> ->
                                    init:stop();
                                <<"start">> ->
                                    NextSeq = Seq + 1,
                                    case handle_start(ProtoGL, Msg, NextSeq) of
                                        quit -> init:stop();
                                        ok -> loop(ProtoGL, NextSeq)
                                    end;
                                Other ->
                                    emit(ProtoGL, #{
                                        <<"event">> => <<"error">>,
                                        <<"message">> => iolist_to_binary([<<"Unknown command: ">>, to_bin_str(Other)])
                                    }),
                                    loop(ProtoGL, Seq)
                            end;
                        {ok, _} ->
                            emit(ProtoGL, #{<<"event">> => <<"error">>, <<"message">> => <<"Expected JSON object">>}),
                            loop(ProtoGL, Seq);
                        {error, Reason} ->
                            emit(ProtoGL, #{
                                <<"event">> => <<"error">>,
                                <<"message">> => iolist_to_binary([<<"Invalid JSON: ">>, to_bin_str(Reason)])
                            }),
                            loop(ProtoGL, Seq)
                    end
            end
    end.

handle_start(ProtoGL, Msg, Seq) ->
    Code = to_bin(maps:get(<<"code">>, Msg, <<>>)),
    TestCase = to_bin(maps:get(<<"testCase">>, Msg, <<>>)),
    Meta = case maps:get(<<"metaData">>, Msg, #{}) of
        M when is_map(M) -> M;
        _ -> #{}
    end,
    Bps = parse_breakpoints(maps:get(<<"breakpoints">>, Msg, [])),
    TimeLimitMs = get_time_limit_ms(),

    ModName = list_to_atom("lc_sol_" ++ integer_to_list(Seq)),
    SrcPath = "/tmp/lc_sol_" ++ integer_to_list(Seq) ++ ".erl",
    {FullCode, HeaderLines} = build_module_source(ModName, Code),

    case file:write_file(SrcPath, FullCode) of
        ok -> ok;
        {error, WReason} ->
            emit(ProtoGL, #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => null,
                <<"stdout">> => <<>>,
                <<"error">> => iolist_to_binary(io_lib:format("Write error: ~p", [WReason]))
            }),
            ok
    end,

    ParseRes = epp:parse_file(SrcPath, [{includes, ["/tmp"]}]),
    _ = file:delete(SrcPath),
    case ParseRes of
        {error, PReason} ->
            emit(ProtoGL, #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => null,
                <<"stdout">> => <<>>,
                <<"error">> => format_epp_error(PReason)
            }),
            ok;
        {ok, Forms} ->
            case find_syntax_errors(Forms) of
                [ErrStr | _] ->
                    emit(ProtoGL, #{
                        <<"event">> => <<"exited">>,
                        <<"returnValue">> => null,
                        <<"stdout">> => <<>>,
                        <<"error">> => ErrStr
                    }),
                    ok;
                [] ->
                    InstrForms = instrument_forms(Forms, HeaderLines),
                    case compile:forms(InstrForms, [return_errors]) of
                        {error, Errors, _Warnings} ->
                            emit(ProtoGL, #{
                                <<"event">> => <<"exited">>,
                                <<"returnValue">> => null,
                                <<"stdout">> => <<>>,
                                <<"error">> => format_compile_errors(Errors)
                            }),
                            ok;
                        {ok, LoadedMod, Bin} ->
                            _ = code:purge(LoadedMod),
                            _ = code:delete(LoadedMod),
                            {module, LoadedMod} = code:load_binary(LoadedMod, "solution.erl", Bin),
                            run_loaded(ProtoGL, LoadedMod, Meta, TestCase, Bps, TimeLimitMs)
                    end
            end
    end.

run_loaded(ProtoGL, Mod, Meta, TestCase, Bps, TimeLimitMs) ->
    ParamDefs = case maps:get(<<"params">>, Meta, []) of
        L when is_list(L) -> L;
        _ -> []
    end,
    FnName = to_bin(maps:get(<<"name">>, Meta, <<>>)),
    SnakeName = camel_to_snake(FnName),
    Arity = length(ParamDefs),
    TargetFn = case maps:get(<<"design">>, Meta, undefined) of
        undefined -> resolve_target_fn(Mod, SnakeName, FnName, Arity);
        Design -> {design, Design}
    end,

    case TargetFn of
        undefined ->
            cleanup_module(Mod),
            emit(ProtoGL, #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => null,
                <<"stdout">> => <<>>,
                <<"error">> => iolist_to_binary(io_lib:format("Function '~s/~p' not found", [SnakeName, Arity]))
            }),
            ok;
        FnAtom ->
            RawLines = [string:trim(L) || L <- binary:split(TestCase, <<"\n">>, [global]), string:trim(L) =/= <<>>],
            case deserialize_args(ParamDefs, RawLines) of
                {error, ArgErr} ->
                    cleanup_module(Mod),
                    emit(ProtoGL, #{
                        <<"event">> => <<"exited">>,
                        <<"returnValue">> => null,
                        <<"stdout">> => <<>>,
                        <<"error">> => ArgErr
                    }),
                    ok;
                {ok, Args} ->
                    RetType = case maps:get(<<"return">>, Meta, #{}) of
                        RM when is_map(RM) -> to_bin(maps:get(<<"type">>, RM, <<>>));
                        _ -> <<>>
                    end,
                    CapturePid = spawn(fun() -> capture_loop(<<>>) end),
                    DaemonPid = self(),
                    StartMs = erlang:monotonic_time(millisecond),
                    {WorkerPid, MonRef} = spawn_monitor(fun() ->
                        erlang:group_leader(CapturePid, self()),
                        put(lc_dbg, #{
                            daemon => DaemonPid,
                            capture => CapturePid,
                            mode => run,
                            target_depth => -1,
                            depth => 0,
                            bps => Bps,
                            steps => 0,
                            start_ms => StartMs,
                            time_limit_ms => TimeLimitMs
                        }),
                        try
                            Result = case FnAtom of
                                {design, Plan} -> run_design(Mod, Plan);
                                _ -> serialize_return(RetType, apply(Mod, FnAtom, Args))
                            end,
                            DaemonPid ! {worker_ok, self(), Result}
                        catch
                            throw:lc_abort_run ->
                                DaemonPid ! {worker_abort, self()};
                            throw:lc_daemon_quit ->
                                DaemonPid ! {worker_quit, self()};
                            throw:lc_time_limit ->
                                DaemonPid ! {worker_err, self(), <<"Time limit exceeded">>, undefined};
                            Class:Reason:Stack ->
                                ErrBin = format_runtime_error(Class, Reason, Stack),
                                Snap = case get(lc_dbg) of
                                    #{last_line := LL, last_func := LF, last_bindings := LB} when is_integer(LL), LL >= 1 ->
                                        put(lc_refs, #{}),
                                        #{line => LL, func => LF, locals => bindings_to_locals(LB)};
                                    _ -> undefined
                                end,
                                DaemonPid ! {worker_err, self(), ErrBin, Snap}
                        end
                    end),
                    ResStatus = drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid),
                    CapturePid ! stop,
                    cleanup_module(Mod),
                    ResStatus
            end
    end.

run_design(Mod, #{<<"calls">> := Calls, <<"className">> := Class}) ->
    Prefix = camel_to_snake(Class),
    lists:map(fun(Call) ->
        Params = maps:get(<<"args">>, Call),
        {ok, Values} = deserialize_args(Params, [maps:get(<<"raw">>, Param) || Param <- Params]),
        Name = camel_to_snake(maps:get(<<"method">>, Call)),
        Candidates = case maps:get(<<"ctor">>, Call) of
            true -> [<<"init">>, <<"constructor">>, <<"new">>, <<Prefix/binary, "_create">>, Prefix];
            false -> [Name, <<Prefix/binary, "_", Name/binary>>, maps:get(<<"method">>, Call)]
        end,
        Functions = [safe_existing_atom(Item) || Item <- Candidates],
        case [Fn || Fn <- Functions, erlang:function_exported(Mod, Fn, length(Values))] of
            [Target | _] ->
                serialize_return(maps:get(<<"returns">>, Call), apply(Mod, Target, Values));
            [] -> error({method_not_found, Name, length(Values)})
        end
    end, Calls).

drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid) ->
    receive
        {emit, WorkerPid, EvMap} ->
            emit(ProtoGL, EvMap),
            drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid);
        {need_cmd, WorkerPid} ->
            case io:get_line(ProtoGL, <<"">>) of
                eof ->
                    WorkerPid ! {cmd, #{<<"cmd">> => <<"daemon_quit">>}},
                    drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid);
                {error, _} ->
                    WorkerPid ! {cmd, #{<<"cmd">> => <<"daemon_quit">>}},
                    drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid);
                LineBin ->
                    Line = string:trim(to_bin(LineBin)),
                    case Line of
                        <<>> ->
                            self() ! {need_cmd, WorkerPid},
                            drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid);
                        _ ->
                            case safe_json_decode(Line) of
                                {ok, CmdMap} when is_map(CmdMap) ->
                                    WorkerPid ! {cmd, CmdMap};
                                {ok, _} ->
                                    emit(ProtoGL, #{<<"event">> => <<"error">>, <<"message">> => <<"Expected JSON object">>}),
                                    self() ! {need_cmd, WorkerPid};
                                {error, Reason} ->
                                    emit(ProtoGL, #{<<"event">> => <<"error">>, <<"message">> => iolist_to_binary([<<"Invalid JSON: ">>, to_bin_str(Reason)])}),
                                    self() ! {need_cmd, WorkerPid}
                            end,
                            drive_worker(ProtoGL, WorkerPid, MonRef, CapturePid)
                    end
            end;
        {worker_ok, WorkerPid, RetVal} ->
            wait_down(MonRef, WorkerPid),
            Stdout = drain_capture(CapturePid),
            emit(ProtoGL, #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => RetVal,
                <<"stdout">> => Stdout,
                <<"error">> => null
            }),
            ok;
        {worker_abort, WorkerPid} ->
            wait_down(MonRef, WorkerPid),
            emit(ProtoGL, #{<<"event">> => <<"cancelled">>}),
            ok;
        {worker_quit, WorkerPid} ->
            wait_down(MonRef, WorkerPid),
            quit;
        {worker_err, WorkerPid, ErrBin, Snap} ->
            wait_down(MonRef, WorkerPid),
            Stdout = drain_capture(CapturePid),
            Base = #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => null,
                <<"stdout">> => Stdout,
                <<"error">> => ErrBin
            },
            Ev = case Snap of
                #{line := LL, func := LF, locals := Locs} ->
                    Base#{<<"line">> => LL, <<"function">> => LF, <<"locals">> => Locs};
                _ -> Base
            end,
            emit(ProtoGL, Ev),
            ok;
        {'DOWN', MonRef, process, WorkerPid, Reason} ->
            Stdout = drain_capture(CapturePid),
            emit(ProtoGL, #{
                <<"event">> => <<"exited">>,
                <<"returnValue">> => null,
                <<"stdout">> => Stdout,
                <<"error">> => iolist_to_binary(io_lib:format("Process exited: ~p", [Reason]))
            }),
            ok
    end.

wait_down(MonRef, WorkerPid) ->
    receive
        {'DOWN', MonRef, process, WorkerPid, _} -> ok
    after 2000 ->
        erlang:demonitor(MonRef, [flush])
    end.

cleanup_module(Mod) ->
    _ = code:purge(Mod),
    _ = code:delete(Mod),
    _ = code:purge(Mod),
    ok.

%%% --- Runtime Debug Hooks ---

enter() ->
    case get(lc_dbg) of
        undefined -> ok;
        St = #{depth := D} ->
            put(lc_dbg, St#{depth := D + 1}),
            ok
    end.

exit_fn() ->
    case get(lc_dbg) of
        undefined -> ok;
        St = #{depth := D} ->
            NewD = if D > 0 -> D - 1; true -> 0 end,
            put(lc_dbg, St#{depth := NewD}),
            ok
    end.

step(Line, FuncBin, Bindings) ->
    case get(lc_dbg) of
        undefined -> ok;
        St0 ->
            Steps = maps:get(steps, St0) + 1,
            TimeLimitMs = maps:get(time_limit_ms, St0),
            StartMs = maps:get(start_ms, St0),
            case (Steps band 1023) =:= 0 andalso TimeLimitMs > 0 of
                true ->
                    case erlang:monotonic_time(millisecond) - StartMs > TimeLimitMs of
                        true -> throw(lc_time_limit);
                        false -> ok
                    end;
                false -> ok
            end,
            St1 = St0#{steps := Steps, last_line => Line, last_func => FuncBin, last_bindings => Bindings},
            put(lc_dbg, St1),

            Mode = maps:get(mode, St1),
            Depth = maps:get(depth, St1),
            TargetDepth = maps:get(target_depth, St1),
            Bps = maps:get(bps, St1),
            ShouldPause = maps:is_key(Line, Bps) orelse
                Mode =:= stepInto orelse
                (Mode =:= stepOver andalso Depth =< TargetDepth) orelse
                (Mode =:= stepOut andalso Depth < TargetDepth),
            case ShouldPause of
                false -> ok;
                true ->
                    DaemonPid = maps:get(daemon, St1),
                    CapturePid = maps:get(capture, St1),
                    put(lc_refs, #{}),
                    LocalsMap = bindings_to_locals(Bindings),
                    Stdout = drain_capture(CapturePid),
                    DaemonPid ! {emit, self(), #{
                        <<"event">> => <<"stopped">>,
                        <<"line">> => Line,
                        <<"function">> => FuncBin,
                        <<"locals">> => LocalsMap,
                        <<"stdout">> => Stdout
                    }},
                    pause_loop(St1, Bindings)
            end
    end.

pause_loop(St0, Bindings) ->
    DaemonPid = maps:get(daemon, St0),
    DaemonPid ! {need_cmd, self()},
    receive
        {cmd, CmdMap} ->
            St1 = case maps:get(<<"breakpoints">>, CmdMap, undefined) of
                BpList when is_list(BpList) ->
                    St0#{bps := parse_breakpoints(BpList)};
                _ ->
                    St0
            end,
            Depth = maps:get(depth, St1),
            case maps:get(<<"cmd">>, CmdMap, undefined) of
                <<"continue">> ->
                    put(lc_dbg, St1#{mode := run, target_depth := -1}),
                    ok;
                <<"stepInto">> ->
                    put(lc_dbg, St1#{mode := stepInto, target_depth := Depth}),
                    ok;
                <<"stepOver">> ->
                    put(lc_dbg, St1#{mode := stepOver, target_depth := Depth}),
                    ok;
                <<"stepOut">> ->
                    put(lc_dbg, St1#{mode := stepOut, target_depth := Depth}),
                    ok;
                <<"expand">> ->
                    DaemonPid ! {emit, self(), expand_value(CmdMap)},
                    pause_loop(St1, Bindings);
                <<"eval">> ->
                    ExprBin = to_bin(maps:get(<<"expr">>, CmdMap, <<>>)),
                    EvRes = eval_expr(ExprBin, Bindings),
                    DaemonPid ! {emit, self(), EvRes},
                    pause_loop(St1, Bindings);
                Command when Command =:= <<"stop">>; Command =:= <<"quit">> ->
                    throw(lc_abort_run);
                <<"daemon_quit">> ->
                    throw(lc_daemon_quit);
                Other ->
                    DaemonPid ! {emit, self(), #{
                        <<"event">> => <<"error">>,
                        <<"message">> => iolist_to_binary([<<"Unknown command while paused: ">>, to_bin_str(Other)])
                    }},
                    pause_loop(St1, Bindings)
            end
    end.

eval_expr(ExprBin, Bindings) ->
    ExprStr = string:trim(binary_to_list(ExprBin)),
    case ExprStr of
        "" ->
            #{<<"event">> => <<"evalResult">>, <<"result">> => null, <<"error">> => <<"Empty expression">>};
        _ ->
            WithDot = case lists:last(ExprStr) of
                $. -> ExprStr;
                _ -> ExprStr ++ "."
            end,
            case erl_scan:string(WithDot) of
                {error, ErrInfo, _} ->
                    #{<<"event">> => <<"evalResult">>, <<"result">> => null, <<"error">> => format_scan_error(ErrInfo)};
                {ok, Tokens, _} ->
                    case erl_parse:parse_exprs(Tokens) of
                        {error, PErr} ->
                            #{<<"event">> => <<"evalResult">>, <<"result">> => null, <<"error">> => format_parse_error(PErr)};
                        {ok, Exprs} ->
                            try
                                {value, Val, _NewBindings} = erl_eval:exprs(Exprs, Bindings),
                                #{<<"event">> => <<"evalResult">>, <<"result">> => summarize_dval(Val, 0)}
                            catch
                                Class:Reason ->
                                    #{
                                        <<"event">> => <<"evalResult">>,
                                        <<"result">> => null,
                                        <<"error">> => iolist_to_binary(io_lib:format("~p:~p", [Class, Reason]))
                                    }
                            end
                    end
            end
    end.

bindings_to_locals(Bindings) ->
    lists:foldl(fun({NameAtom, Val}, Acc) ->
        NameBin = atom_to_binary(NameAtom, utf8),
        case NameBin of
            <<"_", _/binary>> -> Acc;
            _ -> Acc#{NameBin => summarize_dval(Val, 0)}
        end
    end, #{}, Bindings).

%%% --- Capture Group Leader ---

capture_loop(Buf) ->
    receive
        {io_request, From, ReplyAs, Req} ->
            {NewBuf, Reply} = handle_io_req(Req, Buf),
            From ! {io_reply, ReplyAs, Reply},
            capture_loop(NewBuf);
        {drain, From, Ref} ->
            From ! {drained, Ref, Buf},
            capture_loop(<<>>);
        stop ->
            ok;
        _ ->
            capture_loop(Buf)
    end.

handle_io_req({put_chars, Encoding, Chars}, Buf) ->
    Bin = chars_to_bin(Chars, Encoding),
    {<<Buf/binary, Bin/binary>>, ok};
handle_io_req({put_chars, Encoding, Mod, Func, Args}, Buf) ->
    Chars = apply(Mod, Func, Args),
    Bin = chars_to_bin(Chars, Encoding),
    {<<Buf/binary, Bin/binary>>, ok};
handle_io_req({put_chars, Chars}, Buf) ->
    Bin = chars_to_bin(Chars, unicode),
    {<<Buf/binary, Bin/binary>>, ok};
handle_io_req({put_chars, Mod, Func, Args}, Buf) ->
    Chars = apply(Mod, Func, Args),
    Bin = chars_to_bin(Chars, unicode),
    {<<Buf/binary, Bin/binary>>, ok};
handle_io_req({requests, Reqs}, Buf) ->
    lists:foldl(fun(R, {B, _}) -> handle_io_req(R, B) end, {Buf, ok}, Reqs);
handle_io_req(_, Buf) ->
    {Buf, {error, request}}.

chars_to_bin(Chars, Encoding) ->
    case unicode:characters_to_binary(Chars, Encoding) of
        B when is_binary(B) -> B;
        _ -> iolist_to_binary(io_lib:format("~p", [Chars]))
    end.

drain_capture(CapturePid) ->
    Ref = make_ref(),
    CapturePid ! {drain, self(), Ref},
    receive
        {drained, Ref, Bin} ->
            case byte_size(Bin) > 65536 of
                true -> binary:part(Bin, 0, 65536);
                false -> Bin
            end
    after 1000 ->
        <<>>
    end.

%%% --- Source Preprocessing & AST Instrumentation ---

build_module_source(ModName, UserCode) ->
    ModStr = atom_to_list(ModName),
    HasListRec = re:run(UserCode, "^\\s*-record\\s*\\(\\s*list_node\\b", [multiline]) =/= nomatch,
    HasTreeRec = re:run(UserCode, "^\\s*-record\\s*\\(\\s*tree_node\\b", [multiline]) =/= nomatch,
    RecList = if HasListRec -> ""; true -> "-record(list_node, {val = 0, next = null}). " end,
    RecTree = if HasTreeRec -> ""; true -> "-record(tree_node, {val = 0, left = null, right = null}). " end,
    case re:run(UserCode, "^\\s*-module\\s*\\([^)]+\\)\\s*\\.", [multiline]) of
        nomatch ->
            Header = ["-module(", ModStr, "). -compile([export_all, nowarn_export_all]). ", RecList, RecTree, "\n"],
            {iolist_to_binary([Header, UserCode, "\n"]), 1};
        _ ->
            Repl = "-module(" ++ ModStr ++ "). -compile([export_all, nowarn_export_all]). " ++ RecList ++ RecTree,
            CleanCode = re:replace(UserCode, "^\\s*-module\\s*\\([^)]+\\)\\s*\\.", Repl, [multiline, {return, binary}]),
            {iolist_to_binary([CleanCode, "\n"]), 0}
    end.

instrument_forms([], _HeaderLines) ->
    [];
instrument_forms([Form | Rest], HeaderLines) ->
    case Form of
        {function, Anno, Name, Arity, Clauses} ->
            RawLine = get_line(Form),
            case RawLine > HeaderLines of
                true ->
                    FuncBin = atom_to_binary(Name, utf8),
                    NewClauses = [instrument_top_clause(C, FuncBin, HeaderLines) || C <- Clauses],
                    [{function, Anno, Name, Arity, NewClauses} | instrument_forms(Rest, HeaderLines)];
                false ->
                    [Form | instrument_forms(Rest, HeaderLines)]
            end;
        _ ->
            [Form | instrument_forms(Rest, HeaderLines)]
    end.

instrument_top_clause({clause, Anno, Pats, Guards, Body}, FuncBin, HeaderLines) ->
    Env0 = collect_pat_vars(Pats),
    {InstrBody, _EnvOut} = instr_body(Body, Env0, FuncBin, HeaderLines),
    EnterCall = make_call(Anno, lc_dbg_daemon, enter, []),
    ExitCall = make_call(Anno, lc_dbg_daemon, exit_fn, []),
    TryExpr = {'try', Anno, InstrBody, [], [], [ExitCall]},
    {clause, Anno, Pats, Guards, [EnterCall, TryExpr]}.

instr_body([], Env, _FuncBin, _HeaderLines) ->
    {[], Env};
instr_body([Expr | Rest], Env, FuncBin, HeaderLines) ->
    Expr1 = instr_expr(Expr, Env, FuncBin, HeaderLines),
    UserLine = get_line(Expr) - HeaderLines,
    StepPrefix = case UserLine > 0 of
        true ->
            Anno = element(2, Expr),
            [make_step_call(Anno, UserLine, FuncBin, Env)];
        false ->
            []
    end,
    EnvNext = ordsets:union(Env, exported_vars(Expr)),
    {RestInstr, EnvOut} = instr_body(Rest, EnvNext, FuncBin, HeaderLines),
    {StepPrefix ++ [Expr1 | RestInstr], EnvOut}.

instr_expr({match, Anno, Lhs, Rhs}, Env, FuncBin, HeaderLines) ->
    {match, Anno, Lhs, instr_expr(Rhs, Env, FuncBin, HeaderLines)};
instr_expr({block, Anno, Body}, Env, FuncBin, HeaderLines) ->
    {Body1, _} = instr_body(Body, Env, FuncBin, HeaderLines),
    {block, Anno, Body1};
instr_expr({'case', Anno, Scr, Clauses}, Env, FuncBin, HeaderLines) ->
    Scr1 = instr_expr(Scr, Env, FuncBin, HeaderLines),
    EnvScr = ordsets:union(Env, exported_vars(Scr)),
    Clauses1 = [instr_clause(C, EnvScr, FuncBin, HeaderLines) || C <- Clauses],
    {'case', Anno, Scr1, Clauses1};
instr_expr({'if', Anno, Clauses}, Env, FuncBin, HeaderLines) ->
    Clauses1 = [instr_clause(C, Env, FuncBin, HeaderLines) || C <- Clauses],
    {'if', Anno, Clauses1};
instr_expr({'receive', Anno, Clauses}, Env, FuncBin, HeaderLines) ->
    Clauses1 = [instr_clause(C, Env, FuncBin, HeaderLines) || C <- Clauses],
    {'receive', Anno, Clauses1};
instr_expr({'receive', Anno, Clauses, AfterExpr, AfterBody}, Env, FuncBin, HeaderLines) ->
    Clauses1 = [instr_clause(C, Env, FuncBin, HeaderLines) || C <- Clauses],
    AfterExpr1 = instr_expr(AfterExpr, Env, FuncBin, HeaderLines),
    {AfterBody1, _} = instr_body(AfterBody, Env, FuncBin, HeaderLines),
    {'receive', Anno, Clauses1, AfterExpr1, AfterBody1};
instr_expr({'try', Anno, Body, OfClauses, CatchClauses, AfterBody}, Env, FuncBin, HeaderLines) ->
    {Body1, EnvAfterTry} = instr_body(Body, Env, FuncBin, HeaderLines),
    OfClauses1 = [instr_clause(C, EnvAfterTry, FuncBin, HeaderLines) || C <- OfClauses],
    CatchClauses1 = [instr_clause(C, Env, FuncBin, HeaderLines) || C <- CatchClauses],
    {AfterBody1, _} = instr_body(AfterBody, Env, FuncBin, HeaderLines),
    {'try', Anno, Body1, OfClauses1, CatchClauses1, AfterBody1};
instr_expr({'fun', Anno, {clauses, Clauses}}, Env, FuncBin, HeaderLines) ->
    Clauses1 = [instr_clause(C, Env, FuncBin, HeaderLines) || C <- Clauses],
    {'fun', Anno, {clauses, Clauses1}};
instr_expr({named_fun, Anno, FName, Clauses}, Env, FuncBin, HeaderLines) ->
    Env1 = ordsets:add_element(FName, Env),
    Clauses1 = [instr_clause(C, Env1, FuncBin, HeaderLines) || C <- Clauses],
    {named_fun, Anno, FName, Clauses1};
instr_expr(Other, _Env, _FuncBin, _HeaderLines) ->
    Other.

instr_clause({clause, Anno, Pats, Guards, Body}, Env, FuncBin, HeaderLines) ->
    Env1 = ordsets:union(Env, collect_pat_vars(Pats)),
    {Body1, _} = instr_body(Body, Env1, FuncBin, HeaderLines),
    {clause, Anno, Pats, Guards, Body1}.

make_step_call(Anno, Line, FuncBin, Env) ->
    BindingsListAst = lists:foldr(fun(VarAtom, TailAst) ->
        PairAst = {tuple, Anno, [{atom, Anno, VarAtom}, {var, Anno, VarAtom}]},
        {cons, Anno, PairAst, TailAst}
    end, {nil, Anno}, Env),
    make_call(Anno, lc_dbg_daemon, step, [
        {integer, Anno, Line},
        {bin, Anno, [{bin_element, Anno, {string, Anno, binary_to_list(FuncBin)}, default, default}]},
        BindingsListAst
    ]).

make_call(Anno, Mod, Fun, Args) ->
    {call, Anno, {remote, Anno, {atom, Anno, Mod}, {atom, Anno, Fun}}, Args}.

get_line(Form) when is_tuple(Form), tuple_size(Form) >= 2 ->
    Anno = element(2, Form),
    try erl_anno:line(Anno) of
        L when is_integer(L) -> L;
        _ -> 0
    catch
        _:_ -> 0
    end;
get_line(_) ->
    0.

collect_pat_vars(T) when is_list(T) ->
    lists:foldl(fun(X, Acc) -> ordsets:union(Acc, collect_pat_vars(X)) end, ordsets:new(), T);
collect_pat_vars({var, _, '_'}) ->
    ordsets:new();
collect_pat_vars({var, _, V}) when is_atom(V) ->
    ordsets:from_list([V]);
collect_pat_vars({match, _, L, R}) ->
    ordsets:union(collect_pat_vars(L), collect_pat_vars(R));
collect_pat_vars({cons, _, H, T}) ->
    ordsets:union(collect_pat_vars(H), collect_pat_vars(T));
collect_pat_vars({tuple, _, Es}) ->
    collect_pat_vars(Es);
collect_pat_vars({map, _, Fs}) ->
    collect_pat_vars(Fs);
collect_pat_vars({map_field_exact, _, _K, V}) ->
    collect_pat_vars(V);
collect_pat_vars({map_field_assoc, _, _K, V}) ->
    collect_pat_vars(V);
collect_pat_vars({record, _, _Name, Fs}) ->
    collect_pat_vars(Fs);
collect_pat_vars({record_field, _, _F, V}) ->
    collect_pat_vars(V);
collect_pat_vars({bin, _, Es}) ->
    lists:foldl(fun({bin_element, _, Pat, _, _}, Acc) -> ordsets:union(Acc, collect_pat_vars(Pat)) end, ordsets:new(), Es);
collect_pat_vars(_) ->
    ordsets:new().

%% Variables guaranteed to be bound in all normal exits of Expr.
exported_vars({match, _, Lhs, Rhs}) ->
    ordsets:union(collect_pat_vars(Lhs), exported_vars(Rhs));
exported_vars({block, _, Es}) ->
    lists:foldl(fun(E, Acc) -> ordsets:union(Acc, exported_vars(E)) end, ordsets:new(), Es);
exported_vars({'case', _, Scr, Clauses}) ->
    ordsets:union(exported_vars(Scr), intersect_clauses_vars(Clauses));
exported_vars({'if', _, Clauses}) ->
    intersect_clauses_vars(Clauses);
exported_vars({'receive', _, Clauses}) ->
    intersect_clauses_vars(Clauses);
exported_vars({'receive', _, Clauses, _AfterExpr, AfterBody}) ->
    AfterVars = lists:foldl(fun(E, Acc) -> ordsets:union(Acc, exported_vars(E)) end, ordsets:new(), AfterBody),
    case Clauses of
        [] -> AfterVars;
        _ -> ordsets:intersection(intersect_clauses_vars(Clauses), AfterVars)
    end;
exported_vars(_) ->
    ordsets:new().

intersect_clauses_vars([]) ->
    ordsets:new();
intersect_clauses_vars([C | Rest]) ->
    V0 = clause_exported_vars(C),
    lists:foldl(fun(Cl, Acc) -> ordsets:intersection(Acc, clause_exported_vars(Cl)) end, V0, Rest).

clause_exported_vars({clause, _, Pats, _Guards, Body}) ->
    PSet = collect_pat_vars(Pats),
    BSet = lists:foldl(fun(E, Acc) -> ordsets:union(Acc, exported_vars(E)) end, ordsets:new(), Body),
    ordsets:union(PSet, BSet).

%%% --- LeetCode Param / Return Serialization ---

resolve_target_fn(Mod, SnakeName, FnName, Arity) ->
    SnakeAtom = safe_existing_atom(SnakeName),
    FnAtom = safe_existing_atom(FnName),
    Exports = Mod:module_info(exports),
    case SnakeAtom =/= undefined andalso lists:member({SnakeAtom, Arity}, Exports) of
        true -> SnakeAtom;
        false ->
            case FnAtom =/= undefined andalso lists:member({FnAtom, Arity}, Exports) of
                true -> FnAtom;
                false -> undefined
            end
    end.

safe_existing_atom(Bin) ->
    try binary_to_existing_atom(Bin, utf8) of
        A -> A
    catch
        _:_ -> undefined
    end.

deserialize_args(ParamDefs, RawLines) ->
    deserialize_args(ParamDefs, RawLines, 1, []).

deserialize_args([], _Lines, _Idx, Acc) ->
    {ok, lists:reverse(Acc)};
deserialize_args([PDef | Rest], Lines, Idx, Acc) ->
    TypeBin = case is_map(PDef) of
        true -> to_bin(maps:get(<<"type">>, PDef, <<>>));
        false -> <<>>
    end,
    RawLine = case Idx =< length(Lines) of
        true -> lists:nth(Idx, Lines);
        false -> <<"null">>
    end,
    case safe_json_decode(RawLine) of
        {error, Reason} ->
            {error, iolist_to_binary([<<"Invalid testcase JSON: ">>, to_bin_str(Reason)])};
        {ok, Val} ->
            Arg = convert_param(TypeBin, Val),
            deserialize_args(Rest, Lines, Idx + 1, [Arg | Acc])
    end.

convert_param(<<"ListNode">>, Val) ->
    deserialize_list(Val);
convert_param(<<"TreeNode">>, Val) ->
    deserialize_tree(Val);
convert_param(<<"list<ListNode>">>, Val) when is_list(Val) ->
    [deserialize_list(X) || X <- Val];
convert_param(<<"ListNode[]">>, Val) when is_list(Val) ->
    [deserialize_list(X) || X <- Val];
convert_param(<<"character">>, <<C/utf8, _/binary>>) ->
    C;
convert_param(<<"character[]">>, Val) when is_list(Val) ->
    [case X of <<C/utf8, _/binary>> -> C; _ -> X end || X <- Val];
convert_param(_, Val) ->
    Val.

deserialize_list(Val) when is_list(Val), Val =/= [] ->
    lists:foldr(fun(V, Next) -> {list_node, V, Next} end, null, Val);
deserialize_list(_) ->
    null.

deserialize_tree([RootVal | Rest]) when RootVal =/= null ->
    Root = {tree_node, RootVal, null, null},
    build_tree_bfs([Root], Rest);
deserialize_tree(_) ->
    null.

%% Build tree iteratively using a map of ID -> {Val, LeftId, RightId} then materialize bottom-up.
build_tree_bfs([Root | _], Rest) ->
    Nodes0 = #{1 => Root},
    {Nodes1, _NextId} = fill_tree_queue(queue:from_list([1]), Rest, Nodes0, 2),
    materialize_tree(1, Nodes1).

fill_tree_queue(_Q, [], Nodes, NextId) ->
    {Nodes, NextId};
fill_tree_queue(Q, Vals, Nodes, NextId) ->
    case queue:out(Q) of
        {empty, _} ->
            {Nodes, NextId};
        {{value, Id}, Q1} ->
            {tree_node, V, _, _} = maps:get(Id, Nodes),
            {LeftId, Q2, Nodes1, NextId1, Vals1} = case Vals of
                [null | T1] -> {null, Q1, Nodes, NextId, T1};
                [LV | T1] ->
                    LId = NextId,
                    {LId, queue:in(LId, Q1), Nodes#{LId => {tree_node, LV, null, null}}, NextId + 1, T1};
                [] -> {null, Q1, Nodes, NextId, []}
            end,
            {RightId, Q3, Nodes2, NextId2, Vals2} = case Vals1 of
                [null | T2] -> {null, Q2, Nodes1, NextId1, T2};
                [RV | T2] ->
                    RId = NextId1,
                    {RId, queue:in(RId, Q2), Nodes1#{RId => {tree_node, RV, null, null}}, NextId1 + 1, T2};
                [] -> {null, Q2, Nodes1, NextId1, []}
            end,
            fill_tree_queue(Q3, Vals2, Nodes2#{Id => {tree_node, V, LeftId, RightId}}, NextId2)
    end.

materialize_tree(null, _Nodes) ->
    null;
materialize_tree(Id, Nodes) ->
    {tree_node, V, LId, RId} = maps:get(Id, Nodes),
    {tree_node, V, materialize_tree(LId, Nodes), materialize_tree(RId, Nodes)}.

serialize_return(<<"void">>, _) ->
    null;
serialize_return(_, {list_node, _, _} = Head) ->
    serialize_list(Head, result);
serialize_return(_, {tree_node, _, _, _} = Root) ->
    serialize_tree(Root, result);
serialize_return(_, null) ->
    null;
serialize_return(_, nil) ->
    null;
serialize_return(_, Val) when is_binary(Val) ->
    Val;
serialize_return(_, Val) when is_list(Val) ->
    [serialize_return(undefined, Item) || Item <- Val];
serialize_return(_, Val) ->
    summarize(Val, 0).

serialize_list(Head, result) ->
    serialize_list(Head, {result, 100000}, []);
serialize_list(Head, MaxNodes) ->
    serialize_list(Head, MaxNodes, []).

serialize_list(null, _Max, Acc) ->
    lists:reverse(Acc);
serialize_list(nil, _Max, Acc) ->
    lists:reverse(Acc);
serialize_list(_, 0, Acc) ->
    lists:reverse(Acc);
serialize_list(_, {result, 0}, _) ->
    error(list_node_result_exceeds_node_limit);
serialize_list({list_node, V, Next}, {result, Remaining}, Acc) ->
    serialize_list(Next, {result, Remaining - 1}, [V | Acc]);
serialize_list({list_node, V, Next}, Max, Acc) ->
    serialize_list(Next, Max - 1, [summarize(V, 1) | Acc]);
serialize_list(_, _Max, Acc) ->
    lists:reverse(Acc).

serialize_tree(null, _MaxNodes) ->
    [];
serialize_tree(nil, _MaxNodes) ->
    [];
serialize_tree(Root, MaxNodes) ->
    Out = bfs_tree(queue:from_list([Root]), MaxNodes, 0, []),
    trim_trailing_nulls(lists:reverse(Out)).

bfs_tree(_Q, MaxNodes, Count, Acc) when is_integer(MaxNodes), Count >= MaxNodes ->
    Acc;
bfs_tree(Q, MaxNodes, Count, Acc) ->
    case queue:out(Q) of
        {empty, _} ->
            Acc;
        {{value, null}, Q1} ->
            bfs_tree(Q1, MaxNodes, Count, [null | Acc]);
        {{value, nil}, Q1} ->
            bfs_tree(Q1, MaxNodes, Count, [null | Acc]);
        _ when Count >= 100000 ->
            error(tree_node_result_exceeds_node_limit);
        {{value, {tree_node, V, L, R}}, Q1} ->
            Q2 = queue:in(R, queue:in(L, Q1)),
            bfs_tree(Q2, MaxNodes, Count + 1, [summarize(V, 1) | Acc]);
        {{value, Other}, Q1} ->
            bfs_tree(Q1, MaxNodes, Count + 1, [summarize(Other, 1) | Acc])
    end.

trim_trailing_nulls(List) ->
    lists:reverse(lists:dropwhile(fun(X) -> X =:= null end, lists:reverse(List))).

track_value(Preview, Values, Visible) ->
    case length(Visible) < maps:get(<<"len">>, Preview) of
        true ->
            Ref = erlang:unique_integer([positive, monotonic]),
            put(lc_refs, maps:put(Ref, {maps:get(<<"k">>, Preview), Values}, get(lc_refs))),
            Preview#{<<"ref">> => Ref};
        false -> Preview
    end.

expand_value(Command) ->
    Ref = maps:get(<<"ref">>, Command, 0),
    Reply = #{<<"event">> => <<"expandResult">>, <<"reqId">> => maps:get(<<"reqId">>, Command), <<"ref">> => Ref},
    Start = max(0, maps:get(<<"start">>, Command, 0)),
    Count = min(128, max(1, maps:get(<<"count">>, Command, 32))),
    case maps:get(Ref, get(lc_refs), undefined) of
        undefined -> Reply#{<<"error">> => <<"Invalid ref">>};
        {Kind, Values} ->
            Slice = lists:sublist(Values, Start + 1, Count),
            Data = case Kind of
                <<"map">> -> #{<<"entries">> => [[summarize_dval(Key, 1), summarize_dval(Item, 1)] || {Key, Item} <- Slice]};
                _ -> #{<<"items">> => [summarize_dval(Item, 1) || Item <- Slice]}
            end,
            Reply#{<<"value">> => Data#{<<"k">> => Kind, <<"len">> => length(Values)}}
    end.

summarize_dval(null, _) -> #{<<"k">> => <<"null">>};
summarize_dval(nil, _) -> #{<<"k">> => <<"null">>, <<"t">> => <<"nil">>};
summarize_dval(true, _) -> #{<<"k">> => <<"bool">>, <<"v">> => true};
summarize_dval(false, _) -> #{<<"k">> => <<"bool">>, <<"v">> => false};
summarize_dval(V, _) when is_integer(V) -> #{<<"k">> => <<"int">>, <<"v">> => integer_to_binary(V)};
summarize_dval(V, _) when is_float(V) -> #{<<"k">> => <<"float">>, <<"v">> => V};
summarize_dval(V, _) when is_binary(V) ->
    case byte_size(V) > 256 of
        true -> #{<<"k">> => <<"str">>, <<"v">> => binary:part(V, 0, 256), <<"len">> => byte_size(V), <<"trunc">> => true};
        false -> #{<<"k">> => <<"str">>, <<"v">> => V}
    end;
summarize_dval(V, _) when is_atom(V) ->
    #{<<"k">> => <<"raw">>, <<"t">> => <<"atom">>, <<"text">> => atom_to_binary(V, utf8)};
summarize_dval({list_node, Val, _Next} = Node, _) ->
    Preview = serialize_list(Node, 65),
    Nodes = [summarize_dval(X, 1) || X <- lists:sublist(Preview, 64)],
    #{<<"k">> => <<"list">>, <<"val">> => summarize_dval(Val, 1),
      <<"nodes">> => Nodes, <<"trunc">> => length(Preview) > 64};
summarize_dval({tree_node, Val, _L, _R} = Node, _) ->
    Nodes = [case X of null -> null; _ -> summarize_dval(X, 1) end || X <- serialize_tree(Node, 64)],
    #{<<"k">> => <<"tree">>, <<"val">> => summarize_dval(Val, 1), <<"nodes">> => Nodes};
summarize_dval(V, D) when is_list(V) ->
    Len = length(V),
    Items = case D < 3 of
        true -> [summarize_dval(X, D + 1) || X <- lists:sublist(V, 32)];
        false -> []
    end,
    track_value(#{<<"k">> => <<"seq">>, <<"t">> => <<"list">>, <<"len">> => Len, <<"items">> => Items}, V, Items);
summarize_dval(V, D) when is_map(V) ->
    Len = maps:size(V),
    Pairs = maps:to_list(V),
    Entries = case D < 3 of
        true -> [[summarize_dval(K, D + 1), summarize_dval(Val, D + 1)] || {K, Val} <- lists:sublist(Pairs, 32)];
        false -> []
    end,
    track_value(#{<<"k">> => <<"map">>, <<"t">> => <<"map">>, <<"len">> => Len, <<"entries">> => Entries}, Pairs, Entries);
summarize_dval(V, D) when is_tuple(V) ->
    L = tuple_to_list(V),
    Items = case D < 3 of
        true -> [summarize_dval(X, D + 1) || X <- lists:sublist(L, 32)];
        false -> []
    end,
    track_value(#{<<"k">> => <<"seq">>, <<"sub">> => <<"tuple">>, <<"t">> => <<"tuple">>, <<"len">> => length(L), <<"items">> => Items}, L, Items);
summarize_dval(V, _) ->
    S = iolist_to_binary(io_lib:format("~p", [V])),
    Text = case byte_size(S) > 160 of
        true -> <<(binary:part(S, 0, 160))/binary, "...">>;
        false -> S
    end,
    #{<<"k">> => <<"raw">>, <<"text">> => Text}.

summarize(null, _) -> null;
summarize(nil, _) -> null;
summarize(true, _) -> true;
summarize(false, _) -> false;
summarize(V, _) when is_integer(V) -> V;
summarize(V, _) when is_float(V) -> V;
summarize(V, _) when is_binary(V) ->
    case byte_size(V) > 256 of
        true -> <<(binary:part(V, 0, 256))/binary, "...">>;
        false -> V
    end;
summarize(V, _) when is_atom(V) ->
    atom_to_binary(V, utf8);
summarize({list_node, Val, _Next} = Node, _) ->
    #{
        <<"$type">> => <<"ListNode">>,
        <<"val">> => summarize(Val, 1),
        <<"list">> => serialize_list(Node, 64)
    };
summarize({tree_node, Val, _L, _R} = Node, _) ->
    #{
        <<"$type">> => <<"TreeNode">>,
        <<"val">> => summarize(Val, 1),
        <<"tree">> => serialize_tree(Node, 64)
    };
summarize(V, D) when D >= 3 ->
    S = iolist_to_binary(io_lib:format("~p", [V])),
    case byte_size(S) > 120 of
        true -> <<(binary:part(S, 0, 120))/binary, "...">>;
        false -> S
    end;
summarize(V, D) when is_list(V) ->
    summarize_list(V, D, 0, []);
summarize(V, D) when is_map(V) ->
    summarize_map(maps:to_list(V), maps:size(V), D, 0, #{});
summarize(V, D) when is_tuple(V) ->
    summarize_list(tuple_to_list(V), D, 0, []);
summarize(V, _) ->
    S = iolist_to_binary(io_lib:format("~p", [V])),
    case byte_size(S) > 120 of
        true -> <<(binary:part(S, 0, 120))/binary, "...">>;
        false -> S
    end.

summarize_list([], _D, _Idx, Acc) ->
    lists:reverse(Acc);
summarize_list(_, _D, 32, Acc) ->
    lists:reverse([<<"...">> | Acc]);
summarize_list([H | T], D, Idx, Acc) ->
    summarize_list(T, D, Idx + 1, [summarize(H, D + 1) | Acc]);
summarize_list(ImproperTail, D, _Idx, Acc) ->
    lists:reverse([summarize(ImproperTail, D + 1) | Acc]).

summarize_map([], _Total, _D, _Idx, Acc) ->
    Acc;
summarize_map(_, Total, _D, 32, Acc) ->
    Acc#{<<"...">> => iolist_to_binary(io_lib:format("(~p items)", [Total]))};
summarize_map([{K, V} | Rest], Total, D, Idx, Acc) ->
    KBin = case K of
        B when is_binary(B) -> B;
        A when is_atom(A) -> atom_to_binary(A, utf8);
        I when is_integer(I) -> integer_to_binary(I);
        _ -> iolist_to_binary(io_lib:format("~p", [K]))
    end,
    summarize_map(Rest, Total, D, Idx + 1, Acc#{KBin => summarize(V, D + 1)}).

%%% --- Helpers & Formatting ---

camel_to_snake(NameBin) ->
    S1 = re:replace(NameBin, "([A-Z]+)([A-Z][a-z])", "\\1_\\2", [global, {return, binary}]),
    S2 = re:replace(S1, "([a-z0-9])([A-Z])", "\\1_\\2", [global, {return, binary}]),
    string:lowercase(S2).

parse_breakpoints(List) when is_list(List) ->
    lists:foldl(fun
        (N, Acc) when is_integer(N) -> Acc#{N => true};
        (N, Acc) when is_float(N) -> Acc#{trunc(N) => true};
        (_, Acc) -> Acc
    end, #{}, List);
parse_breakpoints(_) ->
    #{}.

get_time_limit_ms() ->
    case os:getenv("LC_TIME_LIMIT") of
        false -> ?TIME_LIMIT_DEFAULT_MS;
        Str ->
            try round(list_to_float(Str) * 1000)
            catch _:_ ->
                try list_to_integer(Str) * 1000
                catch _:_ -> ?TIME_LIMIT_DEFAULT_MS
                end
            end
    end.

find_syntax_errors(Forms) ->
    [iolist_to_binary(io_lib:format("Line ~p: ~s", [Line, erl_pp_error(Mod, Desc)]))
     || {error, {Line, Mod, Desc}} <- Forms].

erl_pp_error(Mod, Desc) ->
    try Mod:format_error(Desc)
    catch _:_ -> io_lib:format("~p", [Desc])
    end.

format_epp_error(Reason) ->
    iolist_to_binary(io_lib:format("Parse error: ~p", [Reason])).

format_compile_errors(Errors) ->
    Lines = lists:flatmap(fun({_File, ErrList}) ->
        [iolist_to_binary(io_lib:format("Line ~p: ~s", [Line, erl_pp_error(Mod, Desc)]))
         || {Line, Mod, Desc} <- ErrList]
    end, Errors),
    case Lines of
        [] -> <<"Compilation failed">>;
        _ -> iolist_to_binary(lists:join(<<"\n">>, Lines))
    end.

format_scan_error({Line, Mod, Desc}) ->
    iolist_to_binary(io_lib:format("Line ~p: ~s", [Line, erl_pp_error(Mod, Desc)])).

format_parse_error({Line, Mod, Desc}) ->
    iolist_to_binary(io_lib:format("Line ~p: ~s", [Line, erl_pp_error(Mod, Desc)])).

format_runtime_error(Class, Reason, Stack) ->
    Top = case Stack of
        [{M, F, A, Info} | _] -> io_lib:format(" (~p:~p/~p ~p)", [M, F, if is_list(A) -> length(A); true -> A end, Info]);
        _ -> ""
    end,
    iolist_to_binary(io_lib:format("~p: ~p~s", [Class, Reason, Top])).

to_bin(B) when is_binary(B) -> B;
to_bin(L) when is_list(L) -> unicode:characters_to_binary(L);
to_bin(A) when is_atom(A) -> atom_to_binary(A, utf8);
to_bin(Other) -> iolist_to_binary(io_lib:format("~p", [Other])).

to_bin_str(B) when is_binary(B) -> B;
to_bin_str(L) when is_list(L) -> iolist_to_binary(L);
to_bin_str(Other) -> iolist_to_binary(io_lib:format("~p", [Other])).

emit(ProtoGL, Map) ->
    Json = safe_json_encode(Map),
    io:put_chars(ProtoGL, [Json, $\n]).

%%% --- JSON Codec (OTP 27 json module with built-in fallback) ---

safe_json_decode(Bin) ->
    case erlang:function_exported(json, decode, 1) of
        true ->
            try {ok, json:decode(Bin)}
            catch _:Reason -> {error, Reason}
            end;
        false ->
            try
                {Val, Rest} = jdec(Bin),
                case jws(Rest) of
                    <<>> -> {ok, Val};
                    _ -> {error, trailing_bytes}
                end
            catch _:Reason -> {error, Reason}
            end
    end.

safe_json_encode(Term) ->
    case erlang:function_exported(json, encode, 1) of
        true ->
            iolist_to_binary(json:encode(Term));
        false ->
            iolist_to_binary(jenc(Term))
    end.

jws(<<C, R/binary>>) when C =:= $\s; C =:= $\t; C =:= $\n; C =:= $\r -> jws(R);
jws(R) -> R.

jdec(Bin) ->
    case jws(Bin) of
        <<${, R/binary>> -> jdec_obj(jws(R), #{});
        <<$[, R/binary>> -> jdec_arr(jws(R), []);
        <<$", R/binary>> -> jdec_str(R, []);
        <<"true", R/binary>> -> {true, R};
        <<"false", R/binary>> -> {false, R};
        <<"null", R/binary>> -> {null, R};
        NumBin -> jdec_num(NumBin)
    end.

jdec_obj(<<$}, R/binary>>, Acc) -> {Acc, R};
jdec_obj(Bin, Acc) ->
    <<$", R1/binary>> = jws(Bin),
    {K, R2} = jdec_str(R1, []),
    <<$:, R3/binary>> = jws(R2),
    {V, R4} = jdec(R3),
    Acc1 = Acc#{K => V},
    case jws(R4) of
        <<$,, R5/binary>> -> jdec_obj(jws(R5), Acc1);
        <<$}, R5/binary>> -> {Acc1, R5}
    end.

jdec_arr(<<$], R/binary>>, Acc) -> {lists:reverse(Acc), R};
jdec_arr(Bin, Acc) ->
    {V, R1} = jdec(Bin),
    Acc1 = [V | Acc],
    case jws(R1) of
        <<$,, R2/binary>> -> jdec_arr(jws(R2), Acc1);
        <<$], R2/binary>> -> {lists:reverse(Acc1), R2}
    end.

jdec_str(<<$", R/binary>>, Acc) -> {iolist_to_binary(lists:reverse(Acc)), R};
jdec_str(<<$\\, Esc, R/binary>>, Acc) ->
    case Esc of
        $" -> jdec_str(R, [$" | Acc]);
        $\\ -> jdec_str(R, [$\\ | Acc]);
        $/ -> jdec_str(R, [$/ | Acc]);
        $n -> jdec_str(R, [$\n | Acc]);
        $r -> jdec_str(R, [$\r | Acc]);
        $t -> jdec_str(R, [$\t | Acc]);
        $b -> jdec_str(R, [$\b | Acc]);
        $f -> jdec_str(R, [$\f | Acc]);
        $u ->
            <<H:4/binary, R1/binary>> = R,
            Cp = list_to_integer(binary_to_list(H), 16),
            jdec_str(R1, [unicode:characters_to_binary([Cp]) | Acc]);
        _ -> jdec_str(R, [Esc | Acc])
    end;
jdec_str(<<C, R/binary>>, Acc) -> jdec_str(R, [C | Acc]).

jdec_num(Bin) ->
    {NumBytes, Rest} = take_num(Bin, []),
    Str = lists:reverse(NumBytes),
    Val = case lists:member($., Str) orelse lists:member($e, Str) orelse lists:member($E, Str) of
        true -> list_to_float(ensure_dot_float(Str));
        false -> list_to_integer(Str)
    end,
    {Val, Rest}.

take_num(<<C, R/binary>>, Acc) when (C >= $0 andalso C =< $9); C =:= $-; C =:= $+; C =:= $.; C =:= $e; C =:= $E ->
    take_num(R, [C | Acc]);
take_num(R, Acc) ->
    {Acc, R}.

ensure_dot_float(Str) ->
    case lists:member($., Str) of
        true -> Str;
        false ->
            {Int, Exp} = lists:splitwith(fun(C) -> C =/= $e andalso C =/= $E end, Str),
            Int ++ ".0" ++ Exp
    end.

jenc(null) -> <<"null">>;
jenc(true) -> <<"true">>;
jenc(false) -> <<"false">>;
jenc(I) when is_integer(I) -> integer_to_binary(I);
jenc(F) when is_float(F) -> float_to_binary(F, [short]);
jenc(B) when is_binary(B) -> jenc_str(B);
jenc(A) when is_atom(A) -> jenc_str(atom_to_binary(A, utf8));
jenc(L) when is_list(L) ->
    [$[, lists:join($,, [jenc(X) || X <- L]), $]];
jenc(M) when is_map(M) ->
    Pairs = [[jenc_str(to_bin(K)), $:, jenc(V)] || {K, V} <- maps:to_list(M)],
    [${, lists:join($,, Pairs), $}].

jenc_str(Bin) ->
    [$", jesc(Bin), $"].

jesc(<<>>) -> [];
jesc(<<$", R/binary>>) -> ["\\\"" | jesc(R)];
jesc(<<$\\, R/binary>>) -> ["\\\\" | jesc(R)];
jesc(<<$\n, R/binary>>) -> ["\\n" | jesc(R)];
jesc(<<$\r, R/binary>>) -> ["\\r" | jesc(R)];
jesc(<<$\t, R/binary>>) -> ["\\t" | jesc(R)];
jesc(<<C, R/binary>>) when C < 32 -> [io_lib:format("\\u~4.16.0b", [C]) | jesc(R)];
jesc(<<C, R/binary>>) -> [C | jesc(R)].
