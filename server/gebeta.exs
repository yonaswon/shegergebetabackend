defmodule Gebeta do
  use GenServer

  @mobile ~w(foodBatch dailySales assignMeals operations approveOrder cancelOrder approveBudget reviewLeave approvePenalty fetchProof collect declarePayment closeVisit moveVisit assignVisit replenish openDay ticket request approveRequest confirmTransfer return refund fund replace tip purchase supplier customer category mergeCategory supplierReturn purchaseDoc receiveOrder asset fixedAsset extractReceipt transfer count minimum waste stock materialUpdate pack product unitCatalog materialPrice deliveryApp deliverySettle ptCost ptPurchase ptMaterial ptApprove ptApproveAll ptCategory ptReverse employeeCategory employeeWork punch payroll release draft post reject reverse close station wastageApprove staffFoodProduct staffFoodProgram staffFoodLimit staffFoodServe staffFoodReprint)
  @cashier ["Main cashier", "Butcher cashier"]
  def start_link(key), do: GenServer.start_link(__MODULE__, key, name: __MODULE__)

  # A separate adapter uses the same transactional SQLite store and sessions.
  # Start it on demand so first setup still has a single database initializer.
  def init({:payproof, key}), do: {:ok, %{adapter: nil, key: key, subscribers: %{}}}
  def init(key) do
    Process.send_after(self(), :poll_changes, 750)
    {:ok, %{adapter: open_adapter(), key: key, attempts: %{}, subscribers: %{}, change_seq: 0}}
  end

  defp open_adapter do
      Port.open({:spawn_executable, System.find_executable("node")}, [
        :binary,
        {:packet, 4},
        :use_stdio,
        :exit_status,
        args: ["server/central.js"]
      ])

  end

  def rpc(req) do
    c = req["command"] || %{}
    verification = req["op"] == "command" and
      (c["action"] == "fetchProof" or
       (c["action"] == "collect" and c["grouped"] == true and match?([_ | _], c["transfers"])) or
       (c["provider"] not in [nil, false, ""] and
        (c["action"] in ~w(matchSpecial employeeSale collect) or
         (c["action"] == "operations" and c["op"] == "correct"))))
    if req["op"] == "payproof" or verification do
      GenServer.call(Gebeta.PayProof, {:provider, req, System.monotonic_time(:millisecond)}, 150_000)
    else
      GenServer.call(Gebeta, req, 150_000)
    end
  end

  defp query(port, args) do
    Port.command(port, JSON.encode!(args))

    receive do
      {^port, {:data, data}} -> JSON.decode!(data)
      {^port, {:exit_status, _}} -> exit(:storage_stopped)
    after
      150_000 -> exit(:storage_timeout)
    end
  end

  defp session_key?(token), do: is_binary(token) and byte_size(token) > 0

  defp get_session(port, token) do
    if session_key?(token) do
      case query(port, %{op: "sessionGet", command: %{"token" => token}}) do
        %{"session" => %{"token" => _, "user" => _, "platform" => _, "role" => _, "expires" => expires} = session}
        when is_integer(expires) ->
          session

        _ ->
          nil
      end
    else
      nil
    end
  end

  defp put_session(port, token, user, platform, role, expires) do
    query(port, %{
      op: "sessionPut",
      command: %{"token" => token, "user" => user, "platform" => platform, "role" => role, "expires" => expires}
    })
  end

  defp delete_session(port, token) do
    if session_key?(token), do: query(port, %{op: "sessionDelete", command: %{"token" => token}})
  end

  defp auth(s, platform, op, c, now) do
    user = c["user"]
    attempts = Map.get(s.attempts, user, []) |> Enum.filter(&(&1 > now - 60))

    cond do
      op == "setup" and platform != "windows" ->
        {%{error: "Admin setup requires Windows"}, s}

      length(attempts) >= 8 ->
        {%{error: "Try again in one minute"}, s}

      true ->
        out = query(s.adapter, %{op: op, command: c, user: user, platform: platform})

        if out["error"] do
          {out, put_in(s.attempts[user], [now | attempts])}
        else
          token = Base.url_encode64(:crypto.strong_rand_bytes(32))
          put_session(s.adapter, token, user, platform, out["role"], now + 28800)

          {Map.put(out, "token", token),
           %{
             s
             | attempts: Map.delete(s.attempts, user)
           }}
        end
    end
  end

  def handle_call({:subscribe, token, pid}, _, s) do
    now = System.system_time(:second)

    case get_session(s.adapter, token) do
      %{"expires" => until} when until > now ->
        Process.monitor(pid)
        subscribers = Map.put(s.subscribers, pid, %{token: token, expires: until})
        {:reply, {:ok, until}, %{s | subscribers: subscribers}}

      _ ->
        {:reply, :denied, s}
    end
  end

  def handle_call({:public, req}, _, s) do
    {:reply, query(s.adapter, req), s}
  end

  def handle_call({:cenet, token, msg}, _, s) do
    {:reply, query(s.adapter, %{op: "cenet", command: Map.put(msg, "token", token)}), s}
  end

  def handle_call({:sms_auth, token}, _, s) do
    {:reply, query(s.adapter, %{op: "smsSourceAuth", command: %{"token" => token}}), s}
  end

  def handle_call({:sms_touch, token}, _, s) do
    {:reply, query(s.adapter, %{op: "smsSourceTouch", command: %{"token" => token}}), s}
  end

  def handle_call({:sms_ingest, token, payload}, _, s) do
    out = query(s.adapter, %{op: "smsIngest", command: Map.put(payload, "token", token)})
    if !out["error"] do
      now = System.system_time(:second)
      for {pid, sub} <- s.subscribers do
        if sub.expires > now, do: send(pid, :changed)
      end
    end
    {:reply, out, s}
  end

  def handle_call({:provider, req, queued}, from, s) do
    if System.monotonic_time(:millisecond) - queued >= 4000 do
      {:reply, %{error: "PayProof busy. Retry shortly."}, s}
    else
      handle_call(req, from, %{s | adapter: s.adapter || open_adapter()})
    end
  end

  def handle_call(req, _, s) do
    now = System.system_time(:second)
    platform = if req["bridge"] == s.key, do: "windows", else: "android"
    op = req["op"]
    token = req["token"]
    c = req["command"] || %{}
    session = if op in ["login", "setup", "configured", "attendanceAgent"], do: nil, else: get_session(s.adapter, token)

    {out, next, revoked} =
      cond do
        req["bridge"] != nil and platform != "windows" ->
          {%{error: "Another workspace owns this server port"}, s, []}

        op == "configured" ->
          {query(s.adapter, %{op: op}), s, []}

        op in ["deviceStatus", "devicePush"] and platform == "windows" ->
          {query(s.adapter, %{op: op, platform: platform, command: c}), s, []}

        op == "attendanceAgent" ->
          if req["bridge"] == s.key and platform == "windows" do
            {query(s.adapter, %{op: op, user: "attendance-agent", command: c}), s, []}
          else
            {%{error: "Attendance agent requires the local Windows backend"}, s, []}
          end

        op in ["login", "setup"] ->
          {out, next} = auth(s, platform, op, c, now)
          {out, next, []}

        op == "logout" ->
          delete_session(s.adapter, token)
          {%{}, s, if(session_key?(token), do: [token], else: [])}

        is_nil(session) or session["expires"] <= now or session["platform"] != platform ->
          expired = session && session["expires"] <= now && session_key?(token)

          next =
            if expired do
              delete_session(s.adapter, token)
              close_subscribers(s, [token], 4001, "Sign in again")
            else
              s
            end

          {%{error: "Sign in again"}, next, []}

        op not in ~w(state deviceAdmin deviceEnroll payproof purchaseFile invoiceEvidence ptEvidence inventory version command push replica switchRole printers printReceipt printTest parse menuAssetPut menuAssetGet siteInfo smsSourceRegister smsSourceStatus smsSourceRevoke smsList smsMessage smsEnrich) ->
          {%{error: "Unknown request"}, s, []}

        op in ~w(printers printReceipt printTest parse siteInfo) and session["role"] != "Admin" ->
          {%{error: "Admin access required"}, s, []}

        platform == "android" and
            (op == "push" or (op == "replica" and (session["role"] != "Admin" or c["adminCache"] != true)) or
               (op == "command" and
                  c["action"] in
                    ["sale", "employeeSale", "specialSale", "punch", "attendanceShift",
                     "attendanceGroup", "attendanceAssign", "attendanceHoliday", "attendanceMap",
                     "attendancePolicy", "attendanceCorrection", "attendanceRecalculate",
                     "attendanceCollector"]) or
               (op == "command" and c["action"] == "payroll" and
                  c["includeAttendance"] in [true, "true", "on", "1", 1]) or
               (session["role"] != "Admin" and op == "command" and c["action"] not in @mobile)) ->
          {%{error: "This operation requires Windows"}, s, []}

        session["role"] in @cashier and op == "command" and c["action"] in ["sale", "settle"] ->
          {%{error: "Use local POS queue"}, s, []}

        true ->
          result = query(s.adapter, %{op: op, command: c, user: session["user"], role: session["role"], platform: platform})

          revoked =
            if op == "command" and c["action"] == "user" and !result["error"] do
              target = if c["op"] == "update", do: c["originalUser"], else: c["user"]
              target = String.trim(target)
              tokens =
                case query(s.adapter, %{op: "sessionUserTokens", command: %{"user" => target}}) do
                  %{"tokens" => list} when is_list(list) -> list
                  _ -> []
                end

              query(s.adapter, %{op: "sessionDeleteUser", command: %{"user" => target}})
              tokens
            else
              []
            end

          if op == "switchRole" and !result["error"] and session_key?(token) do
            query(s.adapter, %{op: "sessionSetRole", command: %{"token" => token, "role" => result["role"]}})
          end

          {result, s, revoked}
      end

    # Logout and user changes revoke tokens: close live event sockets on this instance.
    next =
      if revoked == [] do
        next
      else
        if op == "logout",
          do: close_subscribers(next, revoked, 1000, "Signed out"),
          else: close_subscribers(next, revoked, 4001, "Sign in again")
      end

    if (op in ["push", "command"] or (op == "attendanceAgent" and out["changed"] == true)) and !out["error"] do
      for {pid, sub} <- next.subscribers do
        if sub.expires > now, do: send(pid, :changed)
      end
    end

    {:reply, out, next}
  end

  def handle_info(:poll_changes, s) do
    seq =
      case query(s.adapter, %{op: "changeSeq"}) do
        %{"seq" => n} when is_integer(n) -> n
        _ -> s.change_seq
      end

    if seq > s.change_seq and map_size(s.subscribers) > 0 do
      for {pid, _} <- s.subscribers, do: send(pid, :changed)
    end

    Process.send_after(self(), :poll_changes, 750)
    {:noreply, %{s | change_seq: seq}}
  end

  def handle_info({:DOWN, _, :process, pid, _}, s),
    do: {:noreply, %{s | subscribers: Map.delete(s.subscribers, pid)}}

  def handle_info({_, {:exit_status, status}}, s), do: {:stop, {:adapter_exit, status}, s}

  defp close_subscribers(s, tokens, code, reason) do
    {closing, keeping} =
      Enum.reduce(s.subscribers, {[], %{}}, fn {pid, sub}, {closing, keeping} ->
        if sub.token in tokens do
          {[pid | closing], keeping}
        else
          {closing, Map.put(keeping, pid, sub)}
        end
      end)

    Enum.each(closing, fn pid -> send(pid, {:close, code, reason}) end)
    %{s | subscribers: keeping}
  end
end

defmodule Transport do
  def serve(listener) do
    {:ok, socket} = :gen_tcp.accept(listener)
    {:ok, pid} =
      Task.start(fn ->
        receive do
          :go -> handle(socket)
        end
      end)

    :ok = :gen_tcp.controlling_process(socket, pid)
    send(pid, :go)
    serve(listener)
  end

  defp headers(socket, size, count, gzip) when count < 40 do
    case :gen_tcp.recv(socket, 0, 15000) do
      {:ok, :http_eoh} ->
        {size, gzip}

      {:ok, {:http_header, _, :"Content-Length", _, n}} ->
        headers(socket, String.to_integer(n), count + 1, gzip)

      {:ok, {:http_header, _, :Origin, _, _}} ->
        raise "Browser clients disabled"

      {:ok, {:http_header, _, key, _, value}} ->
        accepts = String.downcase(to_string(key)) == "accept-encoding" and
          Enum.any?(String.split(String.downcase(to_string(value)), ","), fn coding ->
            String.trim(coding) == "gzip"
          end)
        headers(socket, size, count + 1, gzip or accepts)

      _ ->
        raise "Bad headers"
    end
  end

  defp socket_headers(socket, headers) when map_size(headers) < 32 do
    case :gen_tcp.recv(socket, 0, 15000) do
      {:ok, :http_eoh} ->
        headers

      {:ok, {:http_header, _, key, _, v}} ->
        socket_headers(socket, Map.put(headers, String.downcase(to_string(key)), v))

      _ ->
        raise "Bad upgrade"
    end
  end

  @heartbeat_ms 15_000
  @dead_after_ms 45_000
  @max_frame 65_536
  @sms_max_frame 1_048_576
  @sms_heartbeat_ms 20_000
  @sms_dead_after_ms 90_000

  defp events(socket) do
    headers = socket_headers(socket, %{})
    auth = headers["authorization"] || ""
    upgrade = String.downcase(headers["upgrade"] || "")

    if upgrade != "websocket" or not is_nil(headers["origin"]) or
         not String.starts_with?(auth, "Bearer ") do
      raise "Bad upgrade"
    end

    token = String.replace_prefix(auth, "Bearer ", "")

    case GenServer.call(Gebeta, {:subscribe, token, self()}) do
      :denied ->
        :denied

      {:ok, expires} ->
        accept =
          :crypto.hash(:sha, headers["sec-websocket-key"] <> "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          |> Base.encode64()

        :ok = :inet.setopts(socket, packet: :raw, nodelay: true)

        :ok =
          :gen_tcp.send(socket, [
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ",
            accept,
            "\r\n\r\n"
          ])

        :ok = :inet.setopts(socket, active: true)
        mode = if headers["x-gebeta-heartbeat"] == "1", do: :legacy, else: :modern
        now = now_ms()
        state = %{buffer: <<>>, last_seen: now, last_beat: now}

        try do
          event_loop(socket, mode, expires, state)
        catch
          :closed -> :ok
        end
    end
  end

  defp now_ms, do: System.monotonic_time(:millisecond)

  defp event_loop(socket, mode, expires, state) do
    now = now_ms()
    now_sec = System.system_time(:second)

    cond do
      now_sec >= expires ->
        send_close(socket, 4001, "Sign in again")
        :ok

      mode == :modern and now - state.last_seen > @dead_after_ms ->
        send_close(socket, 1001, "Idle")
        :ok

      true ->
        wait =
          max(0, min(state.last_beat + @heartbeat_ms - now, (expires - now_sec) * 1000))

        state =
          receive do
            :changed ->
              send_text(socket, "refresh")
              state

            {:close, code, reason} ->
              send_close(socket, code, reason)
              throw(:closed)

            {:tcp, ^socket, data} ->
              handle_tcp_data(socket, data, state)

            {:tcp_closed, ^socket} ->
              throw(:closed)

            {:tcp_error, ^socket, _} ->
              throw(:closed)
          after
            wait ->
              if mode == :legacy,
                do: send_text(socket, ""),
                else: send_ping(socket, "hb")

              %{state | last_beat: now_ms()}
          end

        event_loop(socket, mode, expires, state)
    end
  end

  defp sms_socket(socket, mode) do
    headers = socket_headers(socket, %{})
    auth = headers["authorization"] || ""
    upgrade = String.downcase(headers["upgrade"] || "")
    key = headers["sec-websocket-key"]

    if upgrade != "websocket" or not is_nil(headers["origin"]) or
         not String.starts_with?(auth, "Bearer ") or is_nil(key) do
      raise "Bad upgrade"
    end

    token = String.replace_prefix(auth, "Bearer ", "")

    request = if mode == :cenet, do: {:cenet, token, %{"type" => "hello"}}, else: {:sms_auth, token}
    case GenServer.call(Gebeta, request) do
      %{"ok" => true} ->
        accept =
          :crypto.hash(:sha, key <> "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          |> Base.encode64()

        :ok = :inet.setopts(socket, packet: :raw, nodelay: true)

        :ok =
          :gen_tcp.send(socket, [
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ",
            accept,
            "\r\n\r\n"
          ])

        :ok = :inet.setopts(socket, active: true)
        now = now_ms()
        if mode == :cenet, do: send_sms_json(socket, %{ok: true})
        state = %{buffer: <<>>, token: token, last_seen: now, last_beat: now, mode: mode}

        try do
          sms_loop(socket, state)
        catch
          :closed -> :ok
        end

      _ ->
        :denied
    end
  end

  defp sms_loop(socket, state) do
    now = now_ms()

    if now - state.last_seen > @sms_dead_after_ms do
      send_close(socket, 1001, "Idle")
      :ok
    else
      wait = max(0, min(state.last_beat + @sms_heartbeat_ms - now, 1000))

      state =
        receive do
          {:tcp, ^socket, data} ->
            sms_tcp_data(socket, data, state)

          {:tcp_closed, ^socket} ->
            throw(:closed)

          {:tcp_error, ^socket, _} ->
            throw(:closed)
        after
          wait ->
            send_ping(socket, "hb")
            %{state | last_beat: now_ms()}
        end

      sms_loop(socket, state)
    end
  end

  defp sms_tcp_data(socket, data, state) do
    buffer = state.buffer <> data
    if byte_size(buffer) > @sms_max_frame, do: throw(:closed)
    sms_drain(socket, %{state | buffer: buffer, last_seen: now_ms()})
  end

  defp sms_drain(socket, state) do
    case parse_frame(state.buffer, @sms_max_frame) do
      :more ->
        state

      {:ok, opcode, payload, tail} ->
        state = sms_handle_frame(socket, opcode, payload, %{state | buffer: tail})
        sms_drain(socket, state)
    end
  end

  defp sms_handle_frame(socket, 0x1, payload, %{mode: :cenet} = state) do
    msg = JSON.decode!(payload)
    if !is_map(msg) or msg["type"] not in ["sync", "receipt"], do: throw(:closed)
    reply = GenServer.call(Gebeta, {:cenet, state.token, msg}, 15_000)
    send_sms_json(socket, reply)
    state
  end

  defp sms_handle_frame(_socket, 0xA, _, %{mode: :cenet} = state), do: state

  defp sms_handle_frame(socket, 0x9, payload, state) do
    send_pong(socket, payload)
    state
  end

  defp sms_handle_frame(_socket, 0xA, _payload, state) do
    GenServer.call(Gebeta, {:sms_touch, state.token})
    state
  end

  defp sms_handle_frame(socket, 0x8, payload, _state) do
    code =
      case payload do
        <<c::16, _::binary>> when c in 1000..4999 -> c
        _ -> 1000
      end

    send_close(socket, code, "")
    throw(:closed)
  end

  defp sms_handle_frame(socket, 0x1, payload, state) do
    sms_handle_text(socket, payload, state)
  end

  defp sms_handle_frame(_socket, _opcode, _payload, state), do: state

  defp send_sms_json(socket, map), do: send_text(socket, JSON.encode!(map))

  defp sms_handle_text(socket, payload, state) do
    try do
      msg = JSON.decode!(payload)

      cond do
        is_map(msg) and msg["type"] == "hello" ->
          GenServer.call(Gebeta, {:sms_touch, state.token})
          send_sms_json(socket, %{type: "hello", ok: true})
          state

        is_map(msg) and msg["type"] == "ping" ->
          GenServer.call(Gebeta, {:sms_touch, state.token})
          send_sms_json(socket, %{type: "pong"})
          state

        is_map(msg) and msg["type"] == "sms" ->
          out = GenServer.call(Gebeta, {:sms_ingest, state.token, msg}, 60_000)

          reply =
            case out do
              %{"error" => e} ->
                %{type: "ack", batchId: msg["batchId"], ok: false, error: e}

              _ ->
                %{type: "ack", batchId: msg["batchId"], ok: true, result: out}
            end

          send_sms_json(socket, reply)
          state

        true ->
          send_sms_json(socket, %{type: "error", error: "Unknown message type"})
          state
      end
    rescue
      _ ->
        send_sms_json(socket, %{type: "error", error: "Invalid JSON"})
        state
    end
  end

  defp handle_tcp_data(socket, data, state) do
    buffer = state.buffer <> data
    if byte_size(buffer) > @max_frame, do: throw(:closed)
    drain_frames(socket, %{state | buffer: buffer, last_seen: now_ms()})
  end

  defp drain_frames(socket, state) do
    case parse_frame(state.buffer) do
      :more ->
        state

      {:ok, opcode, payload, tail} ->
        state = handle_frame(socket, opcode, payload, %{state | buffer: tail})
        drain_frames(socket, state)
    end
  end

  defp parse_frame(frame, max \\ @max_frame)
  defp parse_frame(<<_fin::1, _rsv::3, opcode::4, masked::1, len::7, rest::binary>>, max) do
    {payload_len, rest2} =
      cond do
        len < 126 ->
          {len, rest}

        len == 126 ->
          case rest do
            <<n::16, tail::binary>> -> {n, tail}
            _ -> {:more, <<>>}
          end

        true ->
          case rest do
            <<n::64, tail::binary>> -> {n, tail}
            _ -> {:more, <<>>}
          end
      end

    cond do
      payload_len == :more ->
        :more

      payload_len > max ->
        throw(:closed)

      true ->
        {mask, rest3} =
          if masked == 1 do
            case rest2 do
              <<m::binary-size(4), tail::binary>> -> {m, tail}
              _ -> {nil, <<>>}
            end
          else
            {nil, rest2}
          end

        cond do
          masked == 1 and is_nil(mask) ->
            :more

          byte_size(rest3) < payload_len ->
            :more

          true ->
            <<payload::binary-size(payload_len), tail::binary>> = rest3

            payload =
              if is_nil(mask), do: payload, else: unmask(payload, mask)

            {:ok, opcode, payload, tail}
        end
    end
  end

  defp parse_frame(_, _), do: :more

  defp handle_frame(socket, 0x9, payload, state) do
    send_pong(socket, payload)
    state
  end

  defp handle_frame(_socket, 0xA, _payload, state), do: state

  defp handle_frame(socket, 0x8, payload, _state) do
    code =
      case payload do
        <<c::16, _::binary>> when c in 1000..4999 -> c
        _ -> 1000
      end

    send_close(socket, code, "")
    throw(:closed)
  end

  defp handle_frame(_socket, _opcode, _payload, state), do: state

  defp unmask(payload, <<m0, m1, m2, m3>>),
    do: unmask(payload, {m0, m1, m2, m3}, 0, <<>>)

  defp unmask(<<>>, _mask, _i, out), do: out

  defp unmask(<<byte, rest::binary>>, {m0, m1, m2, m3} = mask, i, out) do
    key =
      case rem(i, 4) do
        0 -> m0
        1 -> m1
        2 -> m2
        _ -> m3
      end

    masked = Bitwise.bxor(byte, key)
    unmask(rest, mask, i + 1, <<out::binary, masked>>)
  end

  defp send_frame(socket, opcode, payload) do
    len = byte_size(payload)

    header =
      cond do
        len < 126 -> <<1::1, 0::3, opcode::4, 0::1, len::7>>
        len < 65_536 -> <<1::1, 0::3, opcode::4, 0::1, 126::7, len::16>>
        true -> <<1::1, 0::3, opcode::4, 0::1, 127::7, len::64>>
      end

    :gen_tcp.send(socket, [header, payload])
  end

  defp send_text(socket, text), do: send_frame(socket, 1, text)
  defp send_ping(socket, payload), do: send_frame(socket, 9, payload)
  defp send_pong(socket, payload), do: send_frame(socket, 10, payload)

  defp send_close(socket, code, reason) do
    send_frame(socket, 8, <<code::16, reason::binary>>)
    :ok
  end

  defp handle(socket) do
    case :gen_tcp.recv(socket, 0, 15000) do
      {:ok, {:http_request, :GET, {:abs_path, public_path = "/public/" <> _}, _}} ->
        public_request(socket, public_path)

      {:ok, {:http_request, :GET, {:abs_path, "/events"}, _}} ->
        case events(socket) do
          :denied ->
            :gen_tcp.send(
              socket,
              "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            )

          _ ->
            :ok
        end

      {:ok, {:http_request, :GET, {:abs_path, source}, _}} when source in ["/sms-source", "/cenet-source"] ->
        case sms_socket(socket, if(source == "/cenet-source", do: :cenet, else: :sms)) do
          :denied ->
            :gen_tcp.send(
              socket,
              "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
            )

          _ ->
            :ok
        end

      {:ok, {:http_request, :POST, {:abs_path, "/rpc"}, _}} ->
        rpc(socket)

      _ ->
        raise "Unknown route"
    end
  rescue
    _ -> :gen_tcp.send(socket, "HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n")
  after
    :gen_tcp.close(socket)
  end

  # Public, read-only website routes. They never expose admin RPCs or session data.
  defp public_request(socket, raw) do
    {path, query_string} =
      case String.split(raw, "?", parts: 2) do
        [p, q] -> {p, q}
        [p] -> {p, ""}
      end

    case path do
      "/public/menu" ->
        table =
          try do
            URI.decode_query(query_string) |> Map.get("table", "") |> String.slice(0, 80)
          rescue
            _ -> ""
          end

        out = GenServer.call(Gebeta, {:public, %{op: "publicMenu", command: %{"table" => table}}}, 15_000)

        if out["error"] do
          send_json(socket, 503, %{error: "Menu temporarily unavailable"})
        else
          send_json(socket, 200, out)
        end

      "/public/media/" <> hash ->
        if Regex.match?(~r/^[0-9a-f]{64}$/, hash) do
          out = GenServer.call(Gebeta, {:public, %{op: "publicMedia", command: %{"hash" => hash}}}, 15_000)

          case out do
            %{"base64" => encoded, "mime" => mime} ->
              case Base.decode64(encoded) do
                {:ok, bytes} -> send_binary(socket, 200, mime, bytes)
                :error -> send_json(socket, 404, %{error: "Image not found"})
              end

            _ ->
              send_json(socket, 404, %{error: "Image not found"})
          end
        else
          send_json(socket, 404, %{error: "Image not found"})
        end

      _ ->
        send_json(socket, 404, %{error: "Not found"})
    end
  end

  defp send_json(socket, status, value) do
    body = JSON.encode!(value)

    :gen_tcp.send(socket, [
      "HTTP/1.1 #{status} #{status_text(status)}\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: ",
      Integer.to_string(byte_size(body)),
      "\r\n\r\n",
      body
    ])
  end

  defp send_binary(socket, status, mime, bytes) do
    mime = if mime in ["image/jpeg", "image/png", "image/webp"], do: mime, else: "application/octet-stream"

    :gen_tcp.send(socket, [
      "HTTP/1.1 #{status} #{status_text(status)}\r\nConnection: close\r\nContent-Type: #{mime}\r\nCache-Control: public, max-age=31536000, immutable\r\nX-Content-Type-Options: nosniff\r\nContent-Length: ",
      Integer.to_string(byte_size(bytes)),
      "\r\n\r\n",
      bytes
    ])
  end

  defp status_text(200), do: "OK"
  defp status_text(404), do: "Not Found"
  defp status_text(503), do: "Service Unavailable"
  defp status_text(_), do: "Error"

  defp rpc(socket) do
    {n, gzip} = headers(socket, 0, 0, false)
    true = n in 1..15_000_000
    :ok = :inet.setopts(socket, packet: :raw)
    {:ok, body} = :gen_tcp.recv(socket, n, 60000)
    req = JSON.decode!(body)
    true = is_map(req) and is_binary(req["op"]) and is_map(req["command"] || %{})
    json = Gebeta.rpc(req) |> JSON.encode!()
    # Compress outside the serialized ledger process, only for compatible clients.
    {encoding, out} =
      if gzip and byte_size(json) >= 2048 and req["op"] in ~w(login replica state inventory command switchRole) do
        {"Content-Encoding: gzip\r\n", :zlib.gzip(json)}
      else
        {"", json}
      end

    :gen_tcp.send(socket, [
      "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nVary: Accept-Encoding\r\n",
      encoding, "Content-Length: ",
      Integer.to_string(byte_size(out)),
      "\r\n\r\n",
      out
    ])
  end
end

File.mkdir_p!("data")
keypath = System.get_env("SG_KEY", "data/bridge.key")

unless File.exists?(keypath),
  do: File.write!(keypath, Base.url_encode64(:crypto.strong_rand_bytes(32)))

key = File.read!(keypath)
{:ok, _} = Gebeta.start_link(key)
{:ok, _} = GenServer.start_link(Gebeta, {:payproof, key}, name: Gebeta.PayProof)
port = System.get_env("SG_PORT", "4488") |> String.to_integer()

{:ok, listener} =
  :gen_tcp.listen(port, [
    :binary,
    ip: {127, 0, 0, 1},
    active: false,
    packet: :http_bin,
    reuseaddr: true
  ])

IO.puts("Gebeta Elixir backend on 127.0.0.1:#{port}")
Transport.serve(listener)
