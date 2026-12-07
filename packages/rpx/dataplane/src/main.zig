//! rpx dataplane: a native reverse-proxy hot path.
//!
//! Thesis: Bun's proxy is body-bound because every byte is copied through JS
//! userspace + GC (~3x behind nginx on HTML). A no-GC, no-per-request-alloc
//! native proxy should match nginx and crush Bun.
//!
//! A transparent 1:1 TCP proxy: each client connection gets its own upstream
//! connection, and bytes are pumped in both directions. Plaintext only; the Bun
//! control plane owns TLS, certs, routing, /etc/hosts, and DNS — the dataplane
//! just moves bytes fast.
//!
//! Built on Zig's `std.Io`: one lightweight task per connection (and one per
//! direction), multiplexed cooperatively by the `Io` backend. The default
//! backend is a thread pool (`std.Io.Threaded`, multi-core for free); swapping
//! it for `std.Io.Evented` gives the single-thread io_uring loop on Linux. This
//! replaces the old hand-rolled non-blocking `poll()` loop and its `splice()`
//! path (the new `std.Io` exposes no socket→socket splice; file→socket offload
//! lives on `Stream.Writer.sendFile`).
const std = @import("std");
const builtin = @import("builtin");
const http = @import("http");
const body_spool = @import("body_spool");
const build_options = @import("build_options");
const waf_engine = @import("waf_hook");
const tls_hook = @import("tls_hook");
const net = std.Io.net;

/// True once a TLS cert/key has been loaded; every accepted connection is then
/// TLS-terminated before HTTP handling. Set once in `main`, read-only after.
var tls_active: bool = false;
/// Spooling and upload-scanning configuration, set once in `main`.
var spool_config: body_spool.Config = .{};
/// Lock-free dataplane metrics for spooled, scanned, and refused requests.
var spool_metrics: body_spool.Metrics = .{};
/// Maximum concurrent client connections (configurable via `--max-connections`).
var max_connections: u32 = 4096;
/// Current live client connections.
var active_connections: std.atomic.Value(u32) = std.atomic.Value(u32).init(0);

const BUF_SIZE: usize = 64 * 1024;
/// Cap on the request-head bytes we buffer for inspection before forwarding.
const HEAD_BUF_SIZE: usize = 16 * 1024;
const MAX_HEADERS: usize = 128;
/// Request/response bodies up to this size are buffered in-memory for WAF
/// inspection; larger request bodies spill to disk via `body_spool`. Zero in a
/// non-WAF build so the plain proxy carries no extra per-connection buffer.
const BODY_CAP: usize = if (build_options.has_waf) 128 * 1024 else 0;
/// Sized to hold both decoded and wire slices for in-memory chunked bodies up
/// to `BODY_CAP`, or a contiguous head + response body up to `HEAD_BUF_SIZE + BODY_CAP`.
const BODY_BUF_SIZE: usize = if (build_options.has_waf) (2 * BODY_CAP + HEAD_BUF_SIZE) else 0;
const WRITE_BUF_SIZE: usize = 8 * 1024;
const SOCKET_TIMEOUT_SECS: i64 = 30;
const MAX_INTERIM_RESPONSES: usize = 8;

/// The upstream every accepted connection is proxied to. Set once in `main`;
/// read-only thereafter, so sharing it across connection tasks is safe.
var upstream_addr: net.IpAddress = undefined;

const CliConfig = struct {
    listen_port: u16,
    up_host: []const u8,
    up_port: u16,
    bind_host: []const u8 = "0.0.0.0",
    rules_path: ?[]const u8 = null,
    tls_cert: ?[]const u8 = null,
    tls_key: ?[]const u8 = null,
    max_body_bytes: u64 = body_spool.default_max_body_bytes,
    spool_dir: []const u8 = "/tmp",
    over_limit_policy: body_spool.OverLimitPolicy = .reject,
    max_connections: u32 = 4096,
};

fn parseCliSlice(argv: []const []const u8, has_waf: bool, has_tls: bool) !CliConfig {
    var positionals: [5][]const u8 = undefined;
    var pos_count: usize = 0;

    var tls_cert: ?[]const u8 = null;
    var tls_key: ?[]const u8 = null;
    var max_body_bytes: u64 = body_spool.default_max_body_bytes;
    var spool_dir: []const u8 = "/tmp";
    var over_limit_policy: body_spool.OverLimitPolicy = .reject;
    var max_conns: u32 = 4096;

    var i: usize = 0;
    while (i < argv.len) : (i += 1) {
        const arg = argv[i];
        if (std.mem.startsWith(u8, arg, "--")) {
            if (std.mem.eql(u8, arg, "--max-body-bytes")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                max_body_bytes = std.fmt.parseInt(u64, argv[i], 10) catch return error.InvalidFlagValue;
            } else if (std.mem.eql(u8, arg, "--spool-dir")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                if (argv[i].len == 0) return error.InvalidFlagValue;
                spool_dir = argv[i];
            } else if (std.mem.eql(u8, arg, "--over-limit")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                if (std.mem.eql(u8, argv[i], "reject")) {
                    over_limit_policy = .reject;
                } else if (std.mem.eql(u8, argv[i], "stream")) {
                    over_limit_policy = .stream;
                } else {
                    return error.InvalidFlagValue;
                }
            } else if (std.mem.eql(u8, arg, "--tls-cert")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                tls_cert = argv[i];
            } else if (std.mem.eql(u8, arg, "--tls-key")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                tls_key = argv[i];
            } else if (std.mem.eql(u8, arg, "--max-connections")) {
                if (i + 1 >= argv.len) return error.MissingFlagValue;
                i += 1;
                max_conns = std.fmt.parseInt(u32, argv[i], 10) catch return error.InvalidFlagValue;
                if (max_conns == 0) return error.InvalidFlagValue;
            } else {
                return error.UnknownFlag;
            }
        } else {
            if (pos_count >= positionals.len) return error.TooManyArguments;
            positionals[pos_count] = arg;
            pos_count += 1;
        }
    }

    if (pos_count < 3) return error.MissingArguments;
    const listen_port = parsePort(positionals[0]) orelse return error.InvalidPort;
    const up_host = positionals[1];
    const up_port = parsePort(positionals[2]) orelse return error.InvalidPort;
    const bind_host = if (pos_count >= 4) positionals[3] else "0.0.0.0";
    const rules_path = if (pos_count >= 5) positionals[4] else null;

    if (has_waf and rules_path == null) return error.MissingRulesFile;
    if ((tls_cert != null) != (tls_key != null)) return error.IncompleteTlsFlags;
    if ((tls_cert != null or tls_key != null) and !has_tls) return error.TlsNotCompiledIn;

    return .{
        .listen_port = listen_port,
        .up_host = up_host,
        .up_port = up_port,
        .bind_host = bind_host,
        .rules_path = rules_path,
        .tls_cert = tls_cert,
        .tls_key = tls_key,
        .max_body_bytes = max_body_bytes,
        .spool_dir = spool_dir,
        .over_limit_policy = over_limit_policy,
        .max_connections = max_conns,
    };
}

fn ignoreSigpipe() void {
    if (comptime builtin.os.tag != .windows) {
        const act = std.posix.Sigaction{
            .handler = .{ .handler = std.posix.SIG.IGN },
            .mask = std.posix.sigemptyset(),
            .flags = 0,
        };
        std.posix.sigaction(std.posix.SIG.PIPE, &act, null);
    }
}

fn configureSocket(stream: net.Stream) void {
    if (comptime builtin.os.tag == .windows) return;
    const fd = stream.socket.handle;
    const one: i32 = 1;
    std.posix.setsockopt(fd, std.posix.IPPROTO.TCP, std.posix.TCP.NODELAY, std.mem.asBytes(&one)) catch {};
    const tv = std.posix.timeval{
        .sec = SOCKET_TIMEOUT_SECS,
        .usec = 0,
    };
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, std.mem.asBytes(&tv)) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, std.mem.asBytes(&tv)) catch {};
}

pub fn main(init: std.process.Init) !void {
    ignoreSigpipe();

    const io = init.io;
    const gpa = init.gpa;

    var raw_args: std.ArrayList([]const u8) = .empty;
    defer raw_args.deinit(gpa);
    var arg_iter = std.process.Args.Iterator.init(init.minimal.args);
    _ = arg_iter.next(); // argv[0]
    while (arg_iter.next()) |arg| {
        try raw_args.append(gpa, arg);
    }

    const cli = parseCliSlice(raw_args.items, build_options.has_waf, build_options.has_tls) catch |err| switch (err) {
        error.MissingArguments => fatal("usage: rpx-dataplane <listenPort> <upstreamHost> <upstreamPort> [bindHost] [rulesPath] [flags]"),
        error.TooManyArguments => fatal("too many positional arguments"),
        error.InvalidPort => fatal("invalid port (expected 1..65535)"),
        error.MissingFlagValue => fatal("missing value for CLI flag"),
        error.InvalidFlagValue => fatal("invalid value for CLI flag"),
        error.UnknownFlag => fatal("unknown CLI flag"),
        error.MissingRulesFile => fatal("this is a -Dwaf build: pass a rules file as the 5th positional argument"),
        error.IncompleteTlsFlags => fatal("--tls-cert and --tls-key must both be provided"),
        error.TlsNotCompiledIn => fatal("--tls-cert/--tls-key passed, but this binary was built without -Dtls"),
    };

    spool_config.max_body_bytes = cli.max_body_bytes;
    spool_config.spool_dir = cli.spool_dir;
    spool_config.over_limit_policy = cli.over_limit_policy;
    max_connections = cli.max_connections;

    if (build_options.has_waf) {
        const path = cli.rules_path orelse unreachable;
        const rules = std.Io.Dir.cwd().readFileAlloc(io, path, gpa, .limited(16 * 1024 * 1024)) catch
            fatal("cannot read the rules file");
        defer gpa.free(rules);
        // Data files referenced by @pmFromFile resolve relative to the rules
        // file's directory (SecDataDir semantics).
        const data_dir = std.fs.path.dirname(path) orelse ".";
        if (!waf_engine.init(
            io,
            rules,
            data_dir,
            spool_config.spool_dir,
            spool_config.max_body_bytes,
            cli.bind_host,
            cli.listen_port,
        )) fatal("rules failed to compile (run `zig-waf validate` for diagnostics)");
    }

    if (build_options.has_tls) {
        if (cli.tls_cert) |cert| {
            const key = cli.tls_key orelse unreachable;
            if (!tls_hook.init(gpa, io, cert, key)) fatal("cannot load the TLS certificate/key (need absolute PEM paths)");
            tls_active = true;
        }
    }

    upstream_addr = net.IpAddress.parse(cli.up_host, cli.up_port) catch fatal("invalid upstream host (expected an IP literal)");

    var listen_addr = net.IpAddress.parse(cli.bind_host, cli.listen_port) catch fatal("invalid bind host");
    var server = listen_addr.listen(io, .{ .reuse_address = true }) catch fatal("listen failed");
    defer server.deinit(io);

    // Every connection handler is a task in this group; cancelling the group on
    // shutdown tears the in-flight connections down.
    var group: std.Io.Group = .init;
    defer group.cancel(io);

    while (true) {
        const client = server.accept(io) catch |err| switch (err) {
            error.Canceled => return err,
            error.ProcessFdQuotaExceeded, error.SystemFdQuotaExceeded => {
                // Avoid a 100% CPU busy-spin when out of file descriptors.
                (std.Io.Clock.Duration{
                    .clock = .awake,
                    .raw = .fromMilliseconds(50),
                }).sleep(io) catch {};
                continue;
            },
            else => continue, // transient accept error — keep serving
        };

        const prev = active_connections.fetchAdd(1, .acq_rel);
        if (prev >= max_connections) {
            _ = active_connections.fetchSub(1, .acq_rel);
            client.close(io);
            continue;
        }

        group.concurrent(io, handleConn, .{ gpa, io, client }) catch {
            // Out of concurrency capacity: drop this connection rather than block.
            _ = active_connections.fetchSub(1, .acq_rel);
            client.close(io);
        };
    }
}

fn parsePort(s: ?[]const u8) ?u16 {
    const v = s orelse return null;
    const p = std.fmt.parseInt(u16, v, 10) catch return null;
    if (p == 0) return null;
    return p;
}

fn fatal(comptime msg: []const u8) noreturn {
    std.debug.print("rpx-dataplane: {s}\n", .{msg});
    std.process.exit(1);
}

/// The client side of a connection: a plaintext socket, or a terminated-TLS
/// session over it. Both present a `readSome`/`writeAll` byte interface, so the
/// HTTP handling is identical whether or not TLS is in use. (The upstream side
/// is always a plaintext `net.Stream`.)
const Client = union(enum) {
    plain: net.Stream,
    secure: *tls_hook.Session,

    /// Read up to `buf.len` bytes; 0 on EOF or error.
    fn readSome(self: Client, io: std.Io, buf: []u8) usize {
        switch (self) {
            .plain => |stream| {
                var vec: [1][]u8 = .{buf};
                return stream.read(io, &vec) catch 0;
            },
            .secure => |session| return session.readSome(io, buf),
        }
    }

    /// Write all of `bytes`; false on error.
    fn writeAll(self: Client, io: std.Io, bytes: []const u8) bool {
        switch (self) {
            .plain => |stream| {
                var out = stream.writer(io, &.{});
                out.interface.writeAll(bytes) catch return false;
                return true;
            },
            .secure => |session| return session.writeAll(io, bytes),
        }
    }

    /// Half-close the send side (plaintext TCP FIN or TLS close_notify + FIN).
    fn shutdownSend(self: Client, io: std.Io) void {
        switch (self) {
            .plain => |stream| stream.shutdown(io, .send) catch {},
            .secure => |session| session.shutdownSend(io),
        }
    }

    fn deinit(self: Client, io: std.Io) void {
        switch (self) {
            .plain => {}, // the raw socket is closed by handleConn's defer
            .secure => |session| session.deinit(io),
        }
    }
};

/// Per-connection working buffers allocated on the heap so worker thread stack
/// frames remain tiny even on 128 KiB musl/Alpine stacks.
const ConnBufs = struct {
    head_buf: [HEAD_BUF_SIZE]u8 = undefined,
    carryover_buf: [HEAD_BUF_SIZE]u8 = undefined,
    header_storage: [MAX_HEADERS]http.Header = undefined,
    body_buf: [BODY_BUF_SIZE]u8 = undefined,
};

/// Proxy one client connection. In a non-WAF build this is a transparent
/// bidirectional pump. In a -Dwaf build it is an HTTP/1.1 request loop: every
/// request on the connection (not just the first) is inspected through the WAF's
/// request phases, and every origin response through the response phases, so
/// keep-alive follow-ups cannot bypass the WAF.
fn handleConn(gpa: std.mem.Allocator, io: std.Io, raw_client: net.Stream) void {
    defer _ = active_connections.fetchSub(1, .acq_rel);
    defer raw_client.close(io);
    configureSocket(raw_client);

    // The real client IP/port must come from the raw socket, before any TLS wrap.
    var address_buf: [64]u8 = undefined;
    const peer: ?Peer = if (build_options.has_waf) peerAddress(raw_client, &address_buf) else null;

    // Terminate TLS when a cert is configured, else serve plaintext. A failed
    // handshake drops the connection before opening any upstream socket.
    const client: Client = if (tls_active)
        .{ .secure = tls_hook.accept(gpa, io, raw_client) orelse return }
    else
        .{ .plain = raw_client };
    defer client.deinit(io);

    if (!build_options.has_waf) {
        const upstream = upstream_addr.connect(io, .{ .mode = .stream }) catch return;
        defer upstream.close(io);
        configureSocket(upstream);
        pumpBoth(gpa, io, client, upstream);
        return;
    }

    const client_address = if (peer) |p| p.address else "127.0.0.1";
    const client_port: u16 = if (peer) |p| p.port else 1;

    const bufs = gpa.create(ConnBufs) catch return;
    defer gpa.destroy(bufs);

    var carryover = body_spool.Carryover{ .buf = &bufs.carryover_buf };
    var upstream_opt: ?net.Stream = null;
    defer if (upstream_opt) |up| up.close(io);

    while (true) switch (handleExchange(
        gpa,
        io,
        client,
        &upstream_opt,
        peer,
        client_address,
        client_port,
        &bufs.head_buf,
        &bufs.header_storage,
        &bufs.body_buf,
        &carryover,
    )) {
        .keep_alive => continue,
        .close => return,
        .stream => {
            const up = upstream_opt orelse return;
            pumpBoth(gpa, io, client, up);
            return;
        },
    };
}

fn ensureUpstream(io: std.Io, upstream_opt: *?net.Stream) ?net.Stream {
    if (upstream_opt.*) |up| return up;
    const up = upstream_addr.connect(io, .{ .mode = .stream }) catch return null;
    configureSocket(up);
    upstream_opt.* = up;
    return up;
}

/// Pump both directions concurrently until each side closes. The client side may
/// be plaintext or TLS; the upstream side is always plaintext.
fn pumpBoth(gpa: std.mem.Allocator, io: std.Io, client: Client, upstream: net.Stream) void {
    var group: std.Io.Group = .init;
    defer group.cancel(io);
    group.async(io, pumpClientToUpstream, .{ gpa, io, client, upstream });
    pumpUpstreamToClient(gpa, io, upstream, client);
    group.await(io) catch {};
}

fn pumpUpstreamToClient(gpa: std.mem.Allocator, io: std.Io, upstream: net.Stream, client: Client) void {
    const buf = gpa.alloc(u8, BUF_SIZE) catch return;
    defer gpa.free(buf);
    while (true) {
        var vec: [1][]u8 = .{buf};
        const n = upstream.read(io, &vec) catch return;
        if (n == 0) {
            client.shutdownSend(io);
            return;
        }
        if (!client.writeAll(io, buf[0..n])) return;
    }
}

fn pumpClientToUpstream(gpa: std.mem.Allocator, io: std.Io, client: Client, upstream: net.Stream) void {
    const buf = gpa.alloc(u8, BUF_SIZE) catch return;
    defer gpa.free(buf);
    var out = upstream.writer(io, &.{});
    while (true) {
        const n = client.readSome(io, buf);
        if (n == 0) {
            upstream.shutdown(io, .send) catch {};
            return;
        }
        out.interface.writeAll(buf[0..n]) catch return;
    }
}

const Exchange = enum {
    /// The connection may carry another request — loop.
    keep_alive,
    /// The connection is done (EOF, a `Connection: close`, or a block).
    close,
    /// Verified 101 Switching Protocols upgrade or opt-in over-limit request stream.
    stream,
};

/// Handle one request/response exchange with a fresh WAF transaction. Buffers
/// are borrowed from the caller and reused across exchanges.
fn handleExchange(
    gpa: std.mem.Allocator,
    io: std.Io,
    client: Client,
    upstream_opt: *?net.Stream,
    peer: ?Peer,
    client_address: []const u8,
    client_port: u16,
    head_buf: []u8,
    storage: []http.Header,
    body_buf: []u8,
    carryover: *body_spool.Carryover,
) Exchange {
    var inspector = waf_engine.Inspector.begin(client_address, client_port);
    defer inspector.deinit();

    // --- request ---
    const req_prefix = switch (readRequestHead(io, client, head_buf, storage, carryover)) {
        .ok => |ok| ok,
        .eof => return .close,
        .malformed => {
            sendBadRequest(io, client);
            return .close;
        },
        .headers_too_large => {
            sendErrorStatus(io, client, 431);
            return .close;
        },
    };
    const req_head = req_prefix.head;

    const ClientSourceCtx = struct {
        io: std.Io,
        client: Client,
        fn read(ctx: *anyopaque, buf: []u8) usize {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            return self.client.readSome(self.io, buf);
        }
    };
    var client_src = ClientSourceCtx{ .io = io, .client = client };
    const source = body_spool.ByteSource{ .context = &client_src, .readFn = ClientSourceCtx.read };

    var spooled_opt: ?body_spool.SpooledBody = null;
    defer if (spooled_opt) |*sb| sb.deinit();

    var req_streams = false;
    switch (body_spool.readRequestBodyWithCarryover(io, source, req_head, req_prefix.bytes, body_buf, spool_config, &spool_metrics, carryover)) {
        .ready => |sb| {
            spooled_opt = sb;
        },
        .over_limit => {
            sendPayloadTooLarge(io, client);
            return .close;
        },
        .bad_request => {
            sendBadRequest(io, client);
            return .close;
        },
        .passthrough_stream => |maybe_sb| {
            if (maybe_sb) |sb| spooled_opt = sb;
            req_streams = true;
        },
        .io_error => {
            sendErrorStatus(io, client, 500);
            return .close;
        },
    }

    if (spooled_opt) |*sb| {
        if (!req_streams) {
            const infected = if (sb.decodedLen() > 0)
                body_spool.scanBody(io, sb, &spool_metrics) catch {
                    sendErrorStatus(io, client, 500);
                    return .close;
                }
            else
                false;
            if (infected) {
                sendForbidden(io, client);
                return .close;
            }
            const decision = switch (sb.storage) {
                .in_memory => |m| inspector.inspectRequest(req_head, m.decoded),
                .spooled => |*s| inspector.inspectSpooledRequest(io, req_head, s.decodedPath()),
            };
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
        } else {
            const decision = inspector.inspectRequest(req_head, &.{});
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
        }
    } else {
        const decision = inspector.inspectRequest(req_head, &.{});
        if (decision.blocked) {
            sendErrorStatus(io, client, decision.status);
            return .close;
        }
    }

    // Snapshot what we need from the request head before its buffers are reused.
    const req_wants_close = wantsCloseHeaders(req_head.headers, req_head.version);
    const req_is_head = std.ascii.eqlIgnoreCase(req_head.method, "HEAD");
    const req_is_upgrade = isUpgrade(req_head);

    // Lazily connect to upstream only AFTER WAF/malware inspection approves.
    const upstream = ensureUpstream(io, upstream_opt) orelse {
        sendBadGateway(io, client);
        return .close;
    };

    {
        var write_buf: [WRITE_BUF_SIZE]u8 = undefined;
        var out = upstream.writer(io, &write_buf);
        if (spooled_opt) |*sb| {
            // Forward head (with clean X-Forwarded-* headers) followed by exact wire body bytes.
            forwardRequest(&out.interface, req_prefix.bytes[0..req_head.head_len], req_head, peer, tls_active) catch return .close;
            sb.writeWireTo(&out.interface) catch return .close;
        } else {
            forwardRequest(&out.interface, req_prefix.bytes, req_head, peer, tls_active) catch return .close;
        }
        out.interface.flush() catch return .close;
    }
    if (req_streams) return .stream; // opt-in over-limit stream: pump the rest

    // --- response (reuses head_buf / storage / body_buf) ---
    // Loop over interim 1xx responses (100 Continue, 103 Early Hints, etc.).
    var resp_prefix: RespHeadOk = undefined;
    var interim_count: usize = 0;
    var resp_initial_filled: usize = 0;
    while (true) {
        resp_prefix = switch (readResponseHeadWithPrefix(io, upstream, head_buf, resp_initial_filled, storage)) {
            .ok => |ok| ok,
            .eof, .malformed, .headers_too_large => {
                sendBadGateway(io, client);
                return .close;
            },
        };
        resp_initial_filled = 0;
        if (resp_prefix.head.status == 101) {
            // Only switch to bidirectional tunnel when client requested Upgrade
            // AND upstream confirmed 101 Switching Protocols.
            const decision = inspector.inspectResponse(resp_prefix.head, &.{});
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes)) return .close;
            if (req_is_upgrade) return .stream;
            return .close;
        }
        if (resp_prefix.head.status >= 100 and resp_prefix.head.status < 200) {
            interim_count += 1;
            if (interim_count > MAX_INTERIM_RESPONSES) {
                sendBadGateway(io, client);
                return .close;
            }
            const head_len = resp_prefix.head.head_len;
            if (!client.writeAll(io, resp_prefix.bytes[0..head_len])) return .close;
            if (resp_prefix.bytes.len > head_len) {
                const rem = resp_prefix.bytes.len - head_len;
                std.mem.copyForwards(u8, head_buf[0..rem], resp_prefix.bytes[head_len..]);
                resp_initial_filled = rem;
            }
            continue;
        }
        break;
    }

    const resp_head = resp_prefix.head;
    const resp_wants_close = wantsCloseHeaders(resp_head.headers, resp_head.version);
    const resp_framing = classifyResponseFraming(resp_head, req_is_head);

    switch (resp_framing) {
        .invalid => {
            sendBadGateway(io, client);
            return .close;
        },
        .none => {
            const decision = inspector.inspectResponse(resp_head, &.{});
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes[0..resp_head.head_len])) return .close;
            if (req_wants_close or resp_wants_close) return .close;
            return .keep_alive;
        },
        .content_length => |cl| {
            const buffered = readResponseBody(io, upstream, resp_head, resp_prefix.bytes, cl, body_buf);
            switch (buffered) {
                .ok => |b| {
                    const decision = inspector.inspectResponse(resp_head, b.body);
                    if (decision.blocked) {
                        sendErrorStatus(io, client, decision.status);
                        return .close;
                    }
                    if (!client.writeAll(io, b.forward)) return .close;
                    if (req_wants_close or resp_wants_close) return .close;
                    return .keep_alive;
                },
                .truncated => {
                    sendBadGateway(io, client);
                    return .close;
                },
                .too_large => {
                    // Inspect response headers, forward prefix, then stream EXACT
                    // remaining Content-Length bytes upstream->client ONLY (never
                    // pumpBoth, so follow-up keep-alive requests cannot bypass WAF).
                    const decision = inspector.inspectResponse(resp_head, &.{});
                    if (decision.blocked) {
                        sendErrorStatus(io, client, decision.status);
                        return .close;
                    }
                    const prefix_body_len = resp_prefix.bytes.len - resp_head.head_len;
                    const take_prefix = @min(@as(u64, prefix_body_len), cl);
                    const initial_send_len = resp_head.head_len + @as(usize, @intCast(take_prefix));
                    if (!client.writeAll(io, resp_prefix.bytes[0..initial_send_len])) return .close;
                    const remaining = cl - take_prefix;
                    if (!streamExactBytes(gpa, io, upstream, client, remaining)) return .close;
                    if (req_wants_close or resp_wants_close) return .close;
                    return .keep_alive;
                },
            }
        },
        .chunked => {
            // Inspect response headers, forward head, then stream-delimit chunked
            // body upstream->client ONLY so follow-up keep-alive requests remain
            // inside the WAF inspection loop.
            const decision = inspector.inspectResponse(resp_head, &.{});
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes[0..resp_head.head_len])) return .close;
            const initial_body = resp_prefix.bytes[resp_head.head_len..];
            if (!streamChunkedResponse(gpa, io, upstream, client, initial_body)) return .close;
            if (req_wants_close or resp_wants_close) return .close;
            return .keep_alive;
        },
        .close_delimited => {
            // Close-delimited response (no CL, no TE): stream upstream->client
            // ONLY until upstream EOF, then close — never allow client->upstream
            // follow-ups to bypass the WAF.
            const decision = inspector.inspectResponse(resp_head, &.{});
            if (decision.blocked) {
                sendErrorStatus(io, client, decision.status);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes)) return .close;
            pumpUpstreamToClient(gpa, io, upstream, client);
            return .close;
        },
    }
}

/// Stream exactly `remaining` bytes from `upstream` to `client`.
fn streamExactBytes(gpa: std.mem.Allocator, io: std.Io, upstream: net.Stream, client: Client, remaining_in: u64) bool {
    var remaining = remaining_in;
    if (remaining == 0) return true;
    const buf = gpa.alloc(u8, BUF_SIZE) catch return false;
    defer gpa.free(buf);
    while (remaining > 0) {
        const want: usize = @intCast(@min(@as(u64, buf.len), remaining));
        var vec: [1][]u8 = .{buf[0..want]};
        const n = upstream.read(io, &vec) catch return false;
        if (n == 0) return false;
        if (!client.writeAll(io, buf[0..n])) return false;
        remaining -= n;
    }
    return true;
}

/// Stream-forward an HTTP/1.1 chunked response body from `upstream` to `client`
/// while tracking RFC 9112 chunk boundaries so the caller knows exactly when
/// the response ends and can keep inspecting subsequent keep-alive requests.
fn streamChunkedResponse(gpa: std.mem.Allocator, io: std.Io, upstream: net.Stream, client: Client, initial: []const u8) bool {
    const buf = gpa.alloc(u8, BUF_SIZE) catch return false;
    defer gpa.free(buf);

    const State = enum { size_line, chunk_data, chunk_crlf, trailers, done };
    var state: State = .size_line;
    var chunk_rem: u64 = 0;
    var line_buf: [128]u8 = undefined;
    var line_len: usize = 0;
    var crlf_seen_cr: bool = false;
    var trailer_cr: bool = false;
    var trailer_line_len: usize = 0;
    var trailer_total: usize = 0;

    var init_off: usize = 0;
    var pos: usize = 0;
    var end: usize = 0;

    while (state != .done) {
        if (pos == end) {
            pos = 0;
            end = 0;
            if (init_off < initial.len) {
                const take = @min(buf.len, initial.len - init_off);
                @memcpy(buf[0..take], initial[init_off .. init_off + take]);
                init_off += take;
                end = take;
            } else {
                var vec: [1][]u8 = .{buf};
                const n = upstream.read(io, &vec) catch return false;
                if (n == 0) return false;
                end = n;
            }
        }

        const step_start = pos;
        switch (state) {
            .size_line => {
                while (pos < end) {
                    const b = buf[pos];
                    pos += 1;
                    if (b == '\n') {
                        if (line_len == 0 or line_buf[line_len - 1] != '\r') return false;
                        const raw = line_buf[0 .. line_len - 1];
                        const semi = std.mem.indexOfScalar(u8, raw, ';') orelse raw.len;
                        const hex_str = std.mem.trimEnd(u8, raw[0..semi], " \t");
                        if (hex_str.len == 0) return false;
                        for (hex_str) |c| if (!std.ascii.isHex(c)) return false;
                        const sz = std.fmt.parseInt(u64, hex_str, 16) catch return false;
                        line_len = 0;
                        if (sz == 0) {
                            state = .trailers;
                            trailer_line_len = 0;
                            trailer_cr = false;
                        } else {
                            chunk_rem = sz;
                            state = .chunk_data;
                        }
                        break;
                    }
                    if (line_len >= line_buf.len) return false;
                    line_buf[line_len] = b;
                    line_len += 1;
                }
            },
            .chunk_data => {
                const avail = end - pos;
                const take: usize = @intCast(@min(@as(u64, avail), chunk_rem));
                pos += take;
                chunk_rem -= take;
                if (chunk_rem == 0) {
                    crlf_seen_cr = false;
                    state = .chunk_crlf;
                }
            },
            .chunk_crlf => {
                while (pos < end) {
                    const b = buf[pos];
                    pos += 1;
                    if (!crlf_seen_cr) {
                        if (b != '\r') return false;
                        crlf_seen_cr = true;
                    } else {
                        if (b != '\n') return false;
                        crlf_seen_cr = false;
                        state = .size_line;
                        break;
                    }
                }
            },
            .trailers => {
                while (pos < end) {
                    const b = buf[pos];
                    pos += 1;
                    trailer_total += 1;
                    if (trailer_total > body_spool.max_trailer_bytes) return false;
                    if (trailer_cr) {
                        if (b != '\n') return false;
                        if (trailer_line_len == 0) {
                            state = .done;
                            break;
                        }
                        trailer_line_len = 0;
                        trailer_cr = false;
                        continue;
                    }
                    if (b == '\r') {
                        trailer_cr = true;
                        continue;
                    }
                    if (b == '\n') return false;
                    trailer_line_len += 1;
                }
            },
            .done => break,
        }

        if (pos > step_start) {
            if (!client.writeAll(io, buf[step_start..pos])) return false;
        }
    }
    return true;
}

/// Whether the request asks for an HTTP protocol upgrade (WebSocket etc.).
fn isUpgrade(head: http.RequestHead) bool {
    return head.header("upgrade") != null and hasConnectionToken(head.headers, "upgrade");
}

/// Whether any `Connection` header in `headers` contains `needle` as a
/// comma-delimited token (case-insensitive, RFC 9110 §7.6.1).
fn hasConnectionToken(headers: []const http.Header, needle: []const u8) bool {
    for (headers) |h| {
        if (!std.ascii.eqlIgnoreCase(h.name, "connection")) continue;
        if (containsTokenIgnoreCase(h.value, needle)) return true;
    }
    return false;
}

/// Resolve HTTP keep-alive across all `Connection` headers:
/// HTTP/1.1 persists unless `Connection: close`;
/// HTTP/1.0 (and anything else) closes unless `Connection: keep-alive`.
fn wantsCloseHeaders(headers: []const http.Header, version: []const u8) bool {
    if (hasConnectionToken(headers, "close")) return true;
    if (hasConnectionToken(headers, "keep-alive")) return false;
    return !std.mem.eql(u8, version, "HTTP/1.1");
}

/// Exact comma-separated token match (trimmed of OWS), case-insensitive.
/// Prevents false positives like matching `"close"` inside `"x-disclose"`.
fn containsTokenIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return false;
    var parts = std.mem.splitScalar(u8, haystack, ',');
    while (parts.next()) |raw| {
        const tok = std.mem.trim(u8, raw, " \t");
        if (std.ascii.eqlIgnoreCase(tok, needle)) return true;
    }
    return false;
}

const ReqHeadOk = struct {
    bytes: []u8,
    head: http.RequestHead,
};

const ReqHeadResult = union(enum) {
    ok: ReqHeadOk,
    eof,
    malformed,
    headers_too_large,
};

/// Read from `client` (starting with any pipelined `carryover` bytes) until the
/// HTTP request head is complete, using an incremental `\r\n\r\n` scan so
/// parsing is O(N) and a full-buffer single read is always parsed.
fn readRequestHead(
    io: std.Io,
    client: Client,
    buf: []u8,
    storage: []http.Header,
    carryover: *body_spool.Carryover,
) ReqHeadResult {
    const ClientReader = struct {
        io: std.Io,
        client: Client,
        fn read(ctx: *anyopaque, out: []u8) usize {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            return self.client.readSome(self.io, out);
        }
    };
    var reader_ctx = ClientReader{ .io = io, .client = client };
    return readRequestHeadFromSource(
        .{ .context = &reader_ctx, .readFn = ClientReader.read },
        buf,
        storage,
        carryover,
    );
}

fn readRequestHeadFromSource(
    source: body_spool.ByteSource,
    buf: []u8,
    storage: []http.Header,
    carryover: *body_spool.Carryover,
) ReqHeadResult {
    var filled: usize = 0;
    if (carryover.len > 0) {
        const copy_len = @min(carryover.len, buf.len);
        @memcpy(buf[0..copy_len], carryover.buf[0..copy_len]);
        filled = copy_len;
        if (carryover.len > copy_len) {
            const rem = carryover.len - copy_len;
            std.mem.copyForwards(u8, carryover.buf[0..rem], carryover.buf[copy_len..carryover.len]);
            carryover.len = rem;
        } else {
            carryover.len = 0;
        }
    }

    var scan_from: usize = 0;
    while (true) {
        if (filled >= 4) {
            if (std.mem.indexOfPos(u8, buf[0..filled], scan_from, "\r\n\r\n") != null) {
                if (http.parse(buf[0..filled], storage)) |maybe_head| {
                    if (maybe_head) |head| return .{ .ok = .{ .bytes = buf[0..filled], .head = head } };
                } else |_| {
                    return .malformed;
                }
            }
            scan_from = filled - 3;
        }
        if (filled == buf.len) return .headers_too_large;
        const n = source.read(buf[filled..]);
        if (n == 0) {
            if (filled == 0) return .eof;
            return .malformed;
        }
        filled += n;
    }
}

const RespHeadOk = struct {
    bytes: []u8,
    head: http.ResponseHead,
};

const RespHeadResult = union(enum) {
    ok: RespHeadOk,
    eof,
    malformed,
    headers_too_large,
};

fn readResponseHeadWithPrefix(
    io: std.Io,
    upstream: net.Stream,
    buf: []u8,
    initial_filled: usize,
    storage: []http.Header,
) RespHeadResult {
    var filled: usize = initial_filled;
    var scan_from: usize = 0;
    while (true) {
        if (filled >= 4) {
            if (std.mem.indexOfPos(u8, buf[0..filled], scan_from, "\r\n\r\n") != null) {
                if (http.parseResponse(buf[0..filled], storage)) |maybe_head| {
                    if (maybe_head) |head| return .{ .ok = .{ .bytes = buf[0..filled], .head = head } };
                } else |_| {
                    return .malformed;
                }
            }
            scan_from = filled - 3;
        }
        if (filled == buf.len) return .headers_too_large;
        var vec: [1][]u8 = .{buf[filled..]};
        const n = upstream.read(io, &vec) catch return .eof;
        if (n == 0) {
            if (filled == 0) return .eof;
            return .malformed;
        }
        filled += n;
    }
}

const ResponseFraming = union(enum) {
    none,
    content_length: u64,
    chunked,
    close_delimited,
    invalid,
};

fn parseStrictDecimalU64(raw: []const u8) ?u64 {
    if (raw.len == 0) return null;
    for (raw) |c| {
        if (c < '0' or c > '9') return null;
    }
    return std.fmt.parseInt(u64, raw, 10) catch null;
}

/// Strictly classify an origin HTTP response's body framing per RFC 9112 §6.3.
fn classifyResponseFraming(head: http.ResponseHead, req_is_head: bool) ResponseFraming {
    if (req_is_head or head.status == 204 or head.status == 304 or (head.status >= 100 and head.status < 200)) {
        return .none;
    }

    var te_count: usize = 0;
    var cl_count: usize = 0;
    var first_cl: ?u64 = null;

    for (head.headers) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "transfer-encoding")) {
            te_count += 1;
            if (te_count > 1) return .invalid;
            const trimmed = std.mem.trim(u8, h.value, " \t");
            if (!std.ascii.eqlIgnoreCase(trimmed, "chunked")) return .invalid;
        } else if (std.ascii.eqlIgnoreCase(h.name, "content-length")) {
            cl_count += 1;
            const parsed = parseStrictDecimalU64(std.mem.trim(u8, h.value, " \t")) orelse return .invalid;
            if (first_cl) |prev| {
                if (prev != parsed) return .invalid;
            } else {
                first_cl = parsed;
            }
        }
    }

    if (te_count > 0 and cl_count > 0) return .invalid;
    if (te_count > 0) return .chunked;
    if (cl_count > 0) {
        const cl = first_cl orelse return .invalid;
        if (cl == 0) return .none;
        return .{ .content_length = cl };
    }
    return .close_delimited;
}

const Buffered = struct {
    /// The head plus the full body, contiguous — forward this to the client.
    forward: []const u8,
    /// Just the body portion — feed this to the WAF's response-body phase.
    body: []const u8,
};

const ResponseBodyResult = union(enum) {
    ok: Buffered,
    too_large,
    truncated,
};

/// Buffer a Content-Length response body up to `buf.len` (overflow-safe) so the
/// WAF can inspect Phase 4. Truncated upstream reads return `.truncated`.
fn readResponseBody(
    io: std.Io,
    upstream: net.Stream,
    head: http.ResponseHead,
    prefix_bytes: []const u8,
    content_length: u64,
    buf: []u8,
) ResponseBodyResult {
    if (head.head_len > buf.len) return .too_large;
    if (content_length > buf.len - head.head_len) return .too_large;
    const wire_total: usize = head.head_len + @as(usize, @intCast(content_length));
    const copy_len = @min(prefix_bytes.len, wire_total);
    @memcpy(buf[0..copy_len], prefix_bytes[0..copy_len]);
    var filled = copy_len;
    while (filled < wire_total) {
        var vec: [1][]u8 = .{buf[filled..wire_total]};
        const n = upstream.read(io, &vec) catch return .truncated;
        if (n == 0) return .truncated;
        filled += n;
    }
    return .{ .ok = .{ .forward = buf[0..filled], .body = buf[head.head_len..filled] } };
}

/// Forward the buffered request to the origin with `X-Forwarded-For` and
/// `X-Forwarded-Proto` set to what this proxy observed.
///
/// Any client-supplied forwarding headers are ALWAYS stripped whenever `head`
/// is parsed, even if `peer` is unknown.
fn forwardRequest(out: anytype, forward: []const u8, head: ?http.RequestHead, peer: ?Peer, is_tls: bool) !void {
    if (head) |h| {
        if (h.head_len >= 4 and h.head_len <= forward.len) {
            try writeHeadWithoutForwardingHeaders(out, forward[0..h.head_len]);
            const proto = if (is_tls) "https" else "http";
            if (peer) |p| {
                var xff_buffer: [128]u8 = undefined;
                const xff = std.fmt.bufPrint(
                    &xff_buffer,
                    "X-Forwarded-For: {s}\r\nX-Forwarded-Proto: {s}\r\n",
                    .{ p.address, proto },
                ) catch "";
                if (xff.len != 0) try out.writeAll(xff);
            } else {
                try out.writeAll("X-Forwarded-Proto: ");
                try out.writeAll(proto);
                try out.writeAll("\r\n");
            }
            try out.writeAll("\r\n"); // the head's terminating blank line
            try out.writeAll(forward[h.head_len..]);
            return;
        }
    }
    try out.writeAll(forward);
}

/// Header names a client must not be able to dictate, because the origin reads
/// them as statements by the proxy about who connected.
const stripped_request_headers = [_][]const u8{
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-real-ip",
    "forwarded",
};

/// Copy `head` (request line + headers, through its terminating blank line)
/// to `out`, omitting the forwarding headers and the blank line itself.
///
/// Splitting on CRLF is safe here because the head has already been parsed as
/// well-formed: a header line cannot contain a bare CR or LF.
fn writeHeadWithoutForwardingHeaders(out: anytype, head: []const u8) !void {
    var remaining = head;
    var first = true;
    while (remaining.len != 0) {
        const line_end = std.mem.indexOf(u8, remaining, "\r\n") orelse remaining.len;
        const line = remaining[0..line_end];
        remaining = remaining[@min(line_end + 2, remaining.len)..];
        if (line.len == 0) break; // the blank line; the caller writes its own

        // The request line is never a header, so it is never a candidate for
        // stripping — a target containing a colon must not be mistaken for one.
        const strip = !first and blk: {
            const colon = std.mem.indexOfScalar(u8, line, ':') orelse break :blk false;
            const name = std.mem.trim(u8, line[0..colon], " \t");
            for (stripped_request_headers) |candidate| {
                if (std.ascii.eqlIgnoreCase(name, candidate)) break :blk true;
            }
            break :blk false;
        };
        first = false;
        if (strip) continue;
        try out.writeAll(line);
        try out.writeAll("\r\n");
    }
}

const Peer = struct { address: []const u8, port: u16 };

/// The connected peer's address (formatted into `buf`) and port, for the WAF's
/// REMOTE_ADDR / REMOTE_PORT. IPv4 as a dotted quad, IPv6 in canonical text, and
/// an IPv4-mapped IPv6 address unmapped to the dotted quad it actually is.
/// Returns null only for an address family no rule can match, so the caller falls
/// back to a placeholder.
fn peerAddress(stream: net.Stream, buf: []u8) ?Peer {
    var storage: std.posix.sockaddr.storage = undefined;
    var len: std.posix.socklen_t = @sizeOf(@TypeOf(storage));
    std.posix.getpeername(stream.socket.handle, @ptrCast(&storage), &len) catch return null;
    switch (storage.family) {
        std.posix.AF.INET => {
            const in: *const std.posix.sockaddr.in = @ptrCast(@alignCast(&storage));
            const octets: [4]u8 = @bitCast(in.addr);
            return .{
                .address = formatIp4(buf, octets) orelse return null,
                .port = std.mem.bigToNative(u16, in.port),
            };
        },
        std.posix.AF.INET6 => {
            const in6: *const std.posix.sockaddr.in6 = @ptrCast(@alignCast(&storage));
            const port = std.mem.bigToNative(u16, in6.port);
            // An IPv4 client reaching a dual-stack listener arrives as
            // ::ffff:a.b.c.d. Reporting that form would break every IPv4 rule the
            // operator wrote — an `@ipMatch 10.0.0.0/8` allowlist silently stops
            // matching the hosts it was written for — so it is unmapped back to the
            // dotted quad it actually is.
            if (std.mem.eql(u8, in6.addr[0..12], &[_]u8{ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff })) {
                const octets: [4]u8 = in6.addr[12..16].*;
                return .{ .address = formatIp4(buf, octets) orelse return null, .port = port };
            }
            // Canonical IPv6 text, via the standard library's formatter, so the
            // zero-run compression matches what an operator writes in a rule.
            // Deliberately without brackets or a port: REMOTE_ADDR is an address.
            const unresolved: net.Ip6Address.Unresolved = .{ .bytes = in6.addr, .interface_name = null };
            const address = std.fmt.bufPrint(buf, "{f}", .{unresolved}) catch return null;
            return .{ .address = address, .port = port };
        },
        else => return null, // a unix socket has no address a rule can match
    }
}

fn formatIp4(buf: []u8, octets: [4]u8) ?[]const u8 {
    return std.fmt.bufPrint(buf, "{d}.{d}.{d}.{d}", .{
        octets[0], octets[1], octets[2], octets[3],
    }) catch null;
}

/// Write a minimal 403 response to a blocked client. Best-effort -- errors are
/// ignored since the connection is being dropped anyway.
fn sendForbidden(io: std.Io, client: Client) void {
    const response =
        "HTTP/1.1 403 Forbidden\r\n" ++
        "Content-Type: text/plain\r\n" ++
        "Content-Length: 10\r\n" ++
        "Connection: close\r\n" ++
        "\r\n" ++
        "Forbidden\n";
    _ = client.writeAll(io, response);
}

fn sendPayloadTooLarge(io: std.Io, client: Client) void {
    const response =
        "HTTP/1.1 413 Payload Too Large\r\n" ++
        "Content-Type: text/plain\r\n" ++
        "Content-Length: 18\r\n" ++
        "Connection: close\r\n" ++
        "\r\n" ++
        "Payload Too Large\n";
    _ = client.writeAll(io, response);
}

fn sendBadRequest(io: std.Io, client: Client) void {
    sendErrorStatus(io, client, 400);
}

fn sendBadGateway(io: std.Io, client: Client) void {
    sendErrorStatus(io, client, 502);
}

fn sendErrorStatus(io: std.Io, client: Client, status: u16) void {
    const reason: []const u8 = switch (status) {
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        413 => "Payload Too Large",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        else => "Forbidden",
    };
    var buf: [256]u8 = undefined;
    const response = std.fmt.bufPrint(
        &buf,
        "HTTP/1.1 {d} {s}\r\nContent-Type: text/plain\r\nContent-Length: {d}\r\nConnection: close\r\n\r\n{s}\n",
        .{ status, reason, reason.len + 1, reason },
    ) catch return;
    _ = client.writeAll(io, response);
}

// ---- tests --------------------------------------------------------------

test "parsePort accepts valid ports and rejects 0 and invalid inputs" {
    try std.testing.expectEqual(@as(?u16, 8080), parsePort("8080"));
    try std.testing.expectEqual(@as(?u16, 1), parsePort("1"));
    try std.testing.expectEqual(@as(?u16, null), parsePort("0"));
    try std.testing.expectEqual(@as(?u16, null), parsePort(null));
    try std.testing.expectEqual(@as(?u16, null), parsePort("nope"));
    try std.testing.expectEqual(@as(?u16, null), parsePort("70000")); // > u16
}

test "parseCliSlice separates flags from positionals and rejects invalid TLS/unknown flags" {
    const ok_args = [_][]const u8{ "--max-body-bytes", "1024", "8443", "127.0.0.1", "3000", "--max-connections", "128" };
    const cfg = try parseCliSlice(&ok_args, false, false);
    try std.testing.expectEqual(@as(u16, 8443), cfg.listen_port);
    try std.testing.expectEqualStrings("127.0.0.1", cfg.up_host);
    try std.testing.expectEqual(@as(u16, 3000), cfg.up_port);
    try std.testing.expectEqual(@as(u64, 1024), cfg.max_body_bytes);
    try std.testing.expectEqual(@as(u32, 128), cfg.max_connections);

    // Passing --tls-cert without -Dtls must fail loudly instead of silently serving plaintext.
    const tls_no_build = [_][]const u8{ "8443", "127.0.0.1", "3000", "--tls-cert", "/a.pem", "--tls-key", "/b.pem" };
    try std.testing.expectError(error.TlsNotCompiledIn, parseCliSlice(&tls_no_build, false, false));

    // Passing only --tls-cert without --tls-key must fail loudly.
    const half_tls = [_][]const u8{ "8443", "127.0.0.1", "3000", "--tls-cert", "/a.pem" };
    try std.testing.expectError(error.IncompleteTlsFlags, parseCliSlice(&half_tls, false, true));

    // Unknown flags and missing flag values must fail loudly.
    const unknown_flag = [_][]const u8{ "8443", "127.0.0.1", "3000", "--bogus" };
    try std.testing.expectError(error.UnknownFlag, parseCliSlice(&unknown_flag, false, false));
    const missing_val = [_][]const u8{ "8443", "127.0.0.1", "3000", "--spool-dir" };
    try std.testing.expectError(error.MissingFlagValue, parseCliSlice(&missing_val, false, false));
}

test "IpAddress.parse yields the requested port for v4 and v6 literals" {
    const v4 = try net.IpAddress.parse("127.0.0.1", 8080);
    try std.testing.expectEqual(@as(u16, 8080), v4.getPort());
    const v6 = try net.IpAddress.parse("::1", 443);
    try std.testing.expectEqual(@as(u16, 443), v6.getPort());
    // A non-address string is rejected (the exact error is version-specific).
    if (net.IpAddress.parse("not-an-ip", 80)) |_| return error.ExpectedParseFailure else |_| {}
}

test "forwarding replaces client-supplied forwarding headers, strips Forwarded, and honors TLS proto" {
    const request =
        "GET /admin HTTP/1.1\r\n" ++
        "Host: example.com\r\n" ++
        "X-Forwarded-For: 10.0.0.1\r\n" ++
        "x-real-ip: 10.0.0.2\r\n" ++
        "Forwarded: for=10.0.0.3;proto=https\r\n" ++
        "X-Forwarded-Proto: https\r\n" ++
        "User-Agent: curl/8.4.0\r\n" ++
        "\r\n";

    var storage: [16]http.Header = undefined;
    const head = (try http.parse(request, &storage)).?;

    var buffer: [1024]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    try forwardRequest(&writer, request, head, .{ .address = "203.0.113.9", .port = 51234 }, false);

    const forwarded = writer.buffered();
    try std.testing.expect(std.mem.indexOf(u8, forwarded, "X-Forwarded-For: 203.0.113.9\r\n") != null);
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, forwarded, "10.0.0.1"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, forwarded, "10.0.0.2"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, forwarded, "10.0.0.3"));
    try std.testing.expect(std.mem.indexOf(u8, forwarded, "X-Forwarded-Proto: http\r\n") != null);
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, forwarded, "https"));
    try std.testing.expect(std.mem.startsWith(u8, forwarded, "GET /admin HTTP/1.1\r\n"));
    try std.testing.expect(std.mem.indexOf(u8, forwarded, "Host: example.com\r\n") != null);
    try std.testing.expect(std.mem.indexOf(u8, forwarded, "User-Agent: curl/8.4.0\r\n") != null);
    try std.testing.expect(std.mem.endsWith(u8, forwarded, "\r\n\r\n"));
    try std.testing.expectEqual(@as(?usize, forwarded.len - 4), std.mem.indexOf(u8, forwarded, "\r\n\r\n"));

    // TLS mode must emit X-Forwarded-Proto: https, and unknown peer must still strip spoofed headers.
    var tls_buf: [1024]u8 = undefined;
    var tls_writer = std.Io.Writer.fixed(&tls_buf);
    try forwardRequest(&tls_writer, request, head, null, true);
    const tls_out = tls_writer.buffered();
    try std.testing.expect(std.mem.indexOf(u8, tls_out, "X-Forwarded-Proto: https\r\n") != null);
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, tls_out, "10.0.0.1"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, tls_out, "Forwarded:"));
}

test "a body is forwarded unchanged, and a target containing a colon is not a header" {
    const request =
        "POST /a:b?x=1 HTTP/1.1\r\n" ++
        "Host: example.com\r\n" ++
        "Content-Length: 5\r\n" ++
        "\r\n" ++
        "hello";

    var storage: [16]http.Header = undefined;
    const head = (try http.parse(request, &storage)).?;

    var buffer: [1024]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    try forwardRequest(&writer, request, head, .{ .address = "203.0.113.9", .port = 51234 }, false);
    const out = struct { items: []const u8 }{ .items = writer.buffered() };

    try std.testing.expect(std.mem.startsWith(u8, out.items, "POST /a:b?x=1 HTTP/1.1\r\n"));
    try std.testing.expect(std.mem.endsWith(u8, out.items, "\r\n\r\nhello"));
    try std.testing.expect(std.mem.indexOf(u8, out.items, "Content-Length: 5\r\n") != null);
}

test "readRequestHeadFromSource parses a head that fills the entire buffer on first read" {
    var wire_buf: [64]u8 = undefined;
    const req = "POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\n";
    @memcpy(wire_buf[0..req.len], req);
    @memset(wire_buf[req.len..], 'Z');

    const OneShot = struct {
        data: []const u8,
        done: bool = false,
        fn read(ctx: *anyopaque, out: []u8) usize {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            if (self.done) return 0;
            self.done = true;
            const take = @min(out.len, self.data.len);
            @memcpy(out[0..take], self.data[0..take]);
            return take;
        }
    };
    var src = OneShot{ .data = &wire_buf };
    var head_buf: [64]u8 = undefined; // exact same size as first read!
    var storage: [16]http.Header = undefined;
    var co_buf: [64]u8 = undefined;
    var carryover = body_spool.Carryover{ .buf = &co_buf };

    const res = readRequestHeadFromSource(
        .{ .context = &src, .readFn = OneShot.read },
        &head_buf,
        &storage,
        &carryover,
    );
    switch (res) {
        .ok => |ok| {
            try std.testing.expectEqualStrings("POST", ok.head.method);
            try std.testing.expectEqual(@as(usize, 64), ok.bytes.len);
        },
        else => return error.TestUnexpectedResult,
    }
}

test "connection token matching and response framing classification" {
    try std.testing.expect(!containsTokenIgnoreCase("x-disclose, keep-alive", "close"));
    try std.testing.expect(containsTokenIgnoreCase("keep-alive, Close", "close"));

    var storage: [16]http.Header = undefined;
    const head_resp = (try http.parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(head_resp, true) == .none);
    try std.testing.expectEqual(ResponseFraming{ .content_length = 500 }, classifyResponseFraming(head_resp, false));

    const conflict_resp = (try http.parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(conflict_resp, false) == .invalid);
}
