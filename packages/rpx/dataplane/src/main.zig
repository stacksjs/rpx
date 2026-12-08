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
const IDLE_KEEPALIVE_TIMEOUT_MS: i32 = 30_000;
const HEAD_READ_TIMEOUT_MS: i32 = 15_000;
const MAX_INTERIM_RESPONSES: usize = 8;

/// Set by POSIX SIGTERM/SIGINT handlers so `main` exits cleanly, cancels the
/// connection group (unlinking any in-flight spool files), and flushes WAF state.
var shutdown_requested: std.atomic.Value(bool) = std.atomic.Value(bool).init(false);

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
    spool_dir: []const u8 = body_spool.defaultSpoolDir(),
    over_limit_policy: body_spool.OverLimitPolicy = .reject,
    max_connections: u32 = 4096,
};

fn parseCliSlice(argv: []const []const u8, has_waf: bool, has_tls: bool) !CliConfig {
    var positionals: [5][]const u8 = undefined;
    var pos_count: usize = 0;

    var tls_cert: ?[]const u8 = null;
    var tls_key: ?[]const u8 = null;
    var max_body_bytes: u64 = body_spool.default_max_body_bytes;
    var spool_dir: []const u8 = body_spool.defaultSpoolDir();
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

fn handleShutdownSignal(_: std.posix.SIG) callconv(.c) void {
    shutdown_requested.store(true, .release);
}

fn installSignalHandlers() void {
    if (comptime builtin.os.tag != .windows) {
        const ign = std.posix.Sigaction{
            .handler = .{ .handler = std.posix.SIG.IGN },
            .mask = std.posix.sigemptyset(),
            .flags = 0,
        };
        std.posix.sigaction(std.posix.SIG.PIPE, &ign, null);

        const stop = std.posix.Sigaction{
            .handler = .{ .handler = handleShutdownSignal },
            .mask = std.posix.sigemptyset(),
            .flags = 0,
        };
        std.posix.sigaction(std.posix.SIG.TERM, &stop, null);
        std.posix.sigaction(std.posix.SIG.INT, &stop, null);
    }
}

/// Configure low-latency TCP_NODELAY only. Deliberately does NOT set blanket
/// SO_RCVTIMEO / SO_SNDTIMEO because Zig 0.17 `std.Io.Threaded` treats EAGAIN
/// on blocking sockets as `errnoBug` (Debug panic) and kernel socket timeouts
/// would kill idle WebSocket tunnels and keep-alive connections.
fn configureSocket(stream: net.Stream) void {
    if (comptime builtin.os.tag == .windows) return;
    const fd = stream.socket.handle;
    const one: i32 = 1;
    std.posix.setsockopt(fd, std.posix.IPPROTO.TCP, std.posix.TCP.NODELAY, std.mem.asBytes(&one)) catch {};
}

const PollOutcome = enum { ready, timeout, err };

fn pollFdReadable(fd: std.posix.fd_t, timeout_ms: i32) PollOutcome {
    if (comptime builtin.os.tag == .windows) return .ready;
    var fds = [_]std.posix.pollfd{.{
        .fd = fd,
        .events = std.posix.POLL.IN,
        .revents = 0,
    }};
    const rc = std.posix.poll(&fds, timeout_ms) catch return .err;
    if (rc == 0) return .timeout;
    return .ready;
}

pub fn main(init: std.process.Init) !void {
    installSignalHandlers();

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

    // Pre-open spool_dir once so every spool create/open/delete uses the
    // pinned directory handle instead of re-resolving path components.
    var opened_spool_dir: ?std.Io.Dir = std.Io.Dir.cwd().openDir(io, cli.spool_dir, .{}) catch null;
    defer if (opened_spool_dir) |*d| d.close(io);
    spool_config.spool_dir_handle = opened_spool_dir;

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
    defer if (build_options.has_waf) waf_engine.deinit();

    if (build_options.has_tls) {
        if (cli.tls_cert) |cert| {
            const key = cli.tls_key orelse unreachable;
            if (!tls_hook.init(gpa, io, cert, key)) fatal("cannot load the TLS certificate/key (need absolute PEM paths)");
            tls_active = true;
        }
    }

    upstream_addr = net.IpAddress.parse(cli.up_host, cli.up_port) catch fatal("invalid upstream host (expected an IP literal)");

    var listen_addr = net.IpAddress.parse(cli.bind_host, cli.listen_port) catch fatal("invalid bind host");
    var server = listen_addr.listen(io, .{ .reuse_address = true, .kernel_backlog = 512 }) catch fatal("listen failed");
    defer server.deinit(io);

    // Every connection handler is a task in this group; cancelling the group on
    // shutdown tears the in-flight connections down and unlinks temp spool files.
    var group: std.Io.Group = .init;
    defer {
        group.cancel(io);
        const snap = spool_metrics.snapshot();
        if (snap.spooled_requests > 0 or snap.scanned_uploads > 0 or snap.over_limit_refused > 0) {
            std.debug.print(
                "rpx-dataplane: shutdown metrics spooled={d} bytes={d} scanned={d} infected={d} over_limit={d} chunked={d}\n",
                .{ snap.spooled_requests, snap.spooled_bytes, snap.scanned_uploads, snap.infected_refused, snap.over_limit_refused, snap.chunked_decoded },
            );
        }
    }

    while (!shutdown_requested.load(.acquire)) {
        if (comptime builtin.os.tag != .windows) {
            switch (pollFdReadable(server.socket.handle, 200)) {
                .timeout => continue,
                .err => {
                    if (shutdown_requested.load(.acquire)) break;
                    continue;
                },
                .ready => {},
            }
        }
        const client = server.accept(io) catch |err| switch (err) {
            error.Canceled => return err,
            else => {
                if (shutdown_requested.load(.acquire)) break;
                // Back off on ALL repeated accept errors (FD exhaustion, ENOMEM, etc.)
                // to prevent 100% CPU busy-spins.
                (std.Io.Clock.Duration{
                    .clock = .awake,
                    .raw = .fromMilliseconds(20),
                }).sleep(io) catch {};
                continue;
            },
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

    fn rawFd(self: Client) ?std.posix.fd_t {
        if (comptime builtin.os.tag == .windows) return null;
        return switch (self) {
            .plain => |stream| stream.socket.handle,
            .secure => null, // TLS may already hold buffered decrypted/encrypted bytes
        };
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
    /// Reusable 64 KiB streaming scratch buffer (eliminates per-exchange heap
    /// allocations during response/spool streaming).
    io_buf: [BUF_SIZE]u8 = undefined,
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

    // The real client IP/port comes directly from the accepted socket address,
    // before any TLS wrap (cross-platform; no POSIX-only getpeername needed).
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

    // Never fall back to "127.0.0.1" on unknown peer (prevents localhost WAF allowlist bypass).
    const client_address = if (peer) |p| p.address else "0.0.0.0";
    const client_port: u16 = if (peer) |p| p.port else 0;

    var bufs_opt: ?*ConnBufs = gpa.create(ConnBufs) catch return;
    defer if (bufs_opt) |b| gpa.destroy(b);

    var carryover = body_spool.Carryover{ .buf = &bufs_opt.?.carryover_buf };
    var upstream_opt: ?net.Stream = null;
    defer if (upstream_opt) |up| up.close(io);

    while (true) {
        const bufs = bufs_opt.?;
        switch (handleExchange(
            io,
            client,
            &upstream_opt,
            peer,
            client_address,
            client_port,
            &bufs.head_buf,
            &bufs.header_storage,
            &bufs.body_buf,
            &bufs.io_buf,
            &carryover,
        )) {
            .keep_alive => continue,
            .close => return,
            .stream => {
                // Free the HTTP inspection buffers before entering a potentially
                // long-lived WebSocket / stream tunnel so idle upgrades don't
                // pin 300+ KiB per connection.
                gpa.destroy(bufs);
                bufs_opt = null;
                const up = upstream_opt orelse return;
                pumpBoth(gpa, io, client, up);
                return;
            },
        }
    }
}

fn ensureUpstream(io: std.Io, upstream_opt: *?net.Stream) ?net.Stream {
    if (upstream_opt.*) |up| return up;
    const up = upstream_addr.connect(io, .{ .mode = .stream }) catch return null;
    configureSocket(up);
    upstream_opt.* = up;
    return up;
}

/// Pump both directions concurrently until each side closes. Uses
/// `group.concurrent` (never `group.async`) so both directions are guaranteed
/// concurrent scheduling even on 1-vCPU hosts or when busy >= cpu_count.
fn pumpBoth(gpa: std.mem.Allocator, io: std.Io, client: Client, upstream: net.Stream) void {
    var group: std.Io.Group = .init;
    defer group.cancel(io);
    group.concurrent(io, pumpClientToUpstream, .{ gpa, io, client, upstream }) catch {
        client.shutdownSend(io);
        upstream.shutdown(io, .send) catch {};
        return;
    };
    pumpUpstreamToClient(gpa, io, upstream, client);
    group.await(io) catch {};
}

fn pumpUpstreamToClient(gpa: std.mem.Allocator, io: std.Io, upstream: net.Stream, client: Client) void {
    const buf = gpa.alloc(u8, BUF_SIZE) catch return;
    defer gpa.free(buf);
    pumpUpstreamToClientWithBuf(io, upstream, client, buf);
}

fn pumpUpstreamToClientWithBuf(io: std.Io, upstream: net.Stream, client: Client, buf: []u8) void {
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

fn isIdempotentMethod(method: []const u8) bool {
    return std.ascii.eqlIgnoreCase(method, "GET") or
        std.ascii.eqlIgnoreCase(method, "HEAD") or
        std.ascii.eqlIgnoreCase(method, "OPTIONS") or
        std.ascii.eqlIgnoreCase(method, "PUT") or
        std.ascii.eqlIgnoreCase(method, "DELETE") or
        std.ascii.eqlIgnoreCase(method, "TRACE");
}

const ExpectCheck = enum { none, send_100_continue, invalid };

fn checkExpectHeader(head: http.RequestHead) ExpectCheck {
    var saw_continue = false;
    for (head.headers) |h| {
        if (!std.ascii.eqlIgnoreCase(h.name, "expect")) continue;
        const val = std.mem.trim(u8, h.value, " \t");
        if (std.ascii.eqlIgnoreCase(val, "100-continue")) {
            saw_continue = true;
        } else {
            return .invalid;
        }
    }
    return if (saw_continue) .send_100_continue else .none;
}

fn sendBlockedDecision(io: std.Io, client: Client, decision: waf_engine.Decision) void {
    if (decision.drop) return; // DROP action closes TCP immediately without sending a response
    sendErrorStatus(io, client, decision.status);
}

/// Handle one request/response exchange with a fresh WAF transaction. Buffers
/// are borrowed from the caller and reused across exchanges with zero per-request
/// heap allocations.
fn handleExchange(
    io: std.Io,
    client: Client,
    upstream_opt: *?net.Stream,
    peer: ?Peer,
    client_address: []const u8,
    client_port: u16,
    head_buf: []u8,
    storage: []http.Header,
    body_buf: []u8,
    io_buf: []u8,
    carryover: *body_spool.Carryover,
) Exchange {
    var inspector = waf_engine.Inspector.begin(client_address, client_port);
    defer inspector.deinit();

    // --- request ---
    const req_prefix = switch (readRequestHead(io, client, head_buf, storage, carryover)) {
        .ok => |ok| ok,
        .eof => return .close,
        .timeout => {
            sendErrorStatus(io, client, 408);
            return .close;
        },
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
    const req_is_http10 = std.mem.eql(u8, req_head.version, "HTTP/1.0");

    // Validate `Expect` header before reading the body so clients waiting on
    // `Expect: 100-continue` never deadlock, and unknown expectations fail fast
    // with 417 Expectation Failed (RFC 9110 §10.1.1).
    const expect_check = checkExpectHeader(req_head);
    if (expect_check == .invalid) {
        sendErrorStatus(io, client, 417);
        return .close;
    }
    if (expect_check == .send_100_continue) {
        const pre_trailing = if (req_prefix.bytes.len > req_head.head_len) req_prefix.bytes[req_head.head_len..] else &[_]u8{};
        switch (body_spool.classifyFraming(req_head, pre_trailing.len)) {
            .invalid, .close_delimited => {
                sendBadRequest(io, client);
                return .close;
            },
            .content_length => |cl| {
                if (cl > spool_config.max_body_bytes and spool_config.over_limit_policy == .reject) {
                    _ = spool_metrics.over_limit_refused.fetchAdd(1, .monotonic);
                    sendPayloadTooLarge(io, client);
                    return .close;
                }
                if (!req_is_http10 and pre_trailing.len < cl) {
                    if (!client.writeAll(io, "HTTP/1.1 100 Continue\r\n\r\n")) return .close;
                }
            },
            .chunked => {
                if (!req_is_http10) {
                    if (!client.writeAll(io, "HTTP/1.1 100 Continue\r\n\r\n")) return .close;
                }
            },
            .none => {},
        }
    }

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
            // Single authoritative EICAR scan for spooled uploads (in-memory
            // bodies are scanned once here as well using zero disk I/O).
            const infected = if (sb.decodedLen() > 0)
                body_spool.scanBodyWithBuf(io, sb, &spool_metrics, io_buf) catch {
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
                .spooled => inspector.inspectSpooledRequest(io, req_head, sb),
            };
            if (decision.blocked) {
                sendBlockedDecision(io, client, decision);
                return .close;
            }
        } else {
            const decision = inspector.inspectRequest(req_head, &.{});
            if (decision.blocked) {
                sendBlockedDecision(io, client, decision);
                return .close;
            }
        }
    } else {
        const decision = inspector.inspectRequest(req_head, &.{});
        if (decision.blocked) {
            sendBlockedDecision(io, client, decision);
            return .close;
        }
    }

    // Snapshot what we need from the request head before its buffers are reused.
    // HTTP/1.0 connections always close after one exchange to prevent keep-alive desync.
    const req_wants_close = req_is_http10 or wantsCloseHeaders(req_head.headers, req_head.version);
    const req_is_head = std.ascii.eqlIgnoreCase(req_head.method, "HEAD");
    const req_is_upgrade = isWebSocketUpgrade(req_head);
    const req_is_idempotent = isIdempotentMethod(req_head.method);
    // Force `Connection: close` upstream when entering `--over-limit stream` so
    // an oversized request cannot leave an uninspected persistent keep-alive tunnel.
    const force_upstream_close = req_streams or req_is_http10;

    // Lazily connect to upstream only AFTER WAF/malware inspection approves.
    // If we reused an idle keep-alive upstream socket and it closed before
    // responding to an idempotent request, reconnect and retry once cleanly.
    var resp_prefix: RespHeadOk = undefined;
    var resp_initial_filled: usize = 0;
    var upstream: net.Stream = undefined;

    var attempt: u8 = 0;
    while (true) : (attempt += 1) {
        const reused_upstream = (upstream_opt.* != null);
        upstream = ensureUpstream(io, upstream_opt) orelse {
            sendBadGateway(io, client);
            return .close;
        };

        const send_ok = blk: {
            var write_buf: [WRITE_BUF_SIZE]u8 = undefined;
            var out = upstream.writer(io, &write_buf);
            if (spooled_opt) |*sb| {
                forwardRequestOpts(
                    &out.interface,
                    req_prefix.bytes[0..req_head.head_len],
                    req_head,
                    peer,
                    tls_active,
                    .{ .allow_websocket_upgrade = req_is_upgrade, .force_close = force_upstream_close },
                ) catch break :blk false;
                sb.writeWireToWithBuf(&out.interface, io_buf) catch break :blk false;
            } else {
                forwardRequestOpts(
                    &out.interface,
                    req_prefix.bytes,
                    req_head,
                    peer,
                    tls_active,
                    .{ .allow_websocket_upgrade = req_is_upgrade, .force_close = force_upstream_close },
                ) catch break :blk false;
            }
            out.interface.flush() catch break :blk false;
            break :blk true;
        };

        if (!send_ok) {
            if (reused_upstream and attempt == 0 and req_is_idempotent and !req_streams) {
                upstream.close(io);
                upstream_opt.* = null;
                continue;
            }
            sendBadGateway(io, client);
            return .close;
        }
        if (req_streams) return .stream; // opt-in over-limit stream: pump the rest (Connection: close forced)

        // --- response (reuses head_buf / storage / body_buf) ---
        const first_resp = readResponseHeadWithPrefix(io, upstream, head_buf, 0, storage);
        switch (first_resp) {
            .ok => |ok| {
                resp_prefix = ok;
                break;
            },
            .eof => {
                if (reused_upstream and attempt == 0 and req_is_idempotent) {
                    upstream.close(io);
                    upstream_opt.* = null;
                    continue;
                }
                sendBadGateway(io, client);
                return .close;
            },
            .malformed, .headers_too_large => {
                sendBadGateway(io, client);
                return .close;
            },
        }
    }

    // Loop over interim 1xx responses (100 Continue, 103 Early Hints, etc.).
    var interim_count: usize = 0;
    while (true) {
        if (resp_prefix.head.status == 101) {
            // Only allow 101 Switching Protocols when the client explicitly
            // requested a valid WebSocket upgrade AND upstream confirmed Upgrade: websocket.
            const up_is_ws = if (resp_prefix.head.header("upgrade")) |u|
                std.ascii.eqlIgnoreCase(std.mem.trim(u8, u, " \t"), "websocket")
            else
                false;
            if (!req_is_upgrade or !up_is_ws) {
                sendBadGateway(io, client);
                return .close;
            }
            const decision = inspector.inspectResponse(resp_prefix.head, &.{});
            if (decision.blocked) {
                sendBlockedDecision(io, client, decision);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes)) return .close;
            return .stream;
        }
        if (resp_prefix.head.status >= 100 and resp_prefix.head.status < 200) {
            // RFC 9112 §6.3: 1xx responses MUST NOT carry Content-Length or Transfer-Encoding.
            if (resp_prefix.head.header("content-length") != null or resp_prefix.head.header("transfer-encoding") != null) {
                sendBadGateway(io, client);
                return .close;
            }
            interim_count += 1;
            if (interim_count > MAX_INTERIM_RESPONSES) {
                sendBadGateway(io, client);
                return .close;
            }
            const head_len = resp_prefix.head.head_len;
            // RFC 9110 §15.2: never forward 1xx interim responses to HTTP/1.0 clients.
            if (!req_is_http10) {
                if (!client.writeAll(io, resp_prefix.bytes[0..head_len])) return .close;
            }
            resp_initial_filled = 0;
            if (resp_prefix.bytes.len > head_len) {
                const rem = resp_prefix.bytes.len - head_len;
                std.mem.copyForwards(u8, head_buf[0..rem], resp_prefix.bytes[head_len..]);
                resp_initial_filled = rem;
            }
            resp_prefix = switch (readResponseHeadWithPrefix(io, upstream, head_buf, resp_initial_filled, storage)) {
                .ok => |ok| ok,
                .eof, .malformed, .headers_too_large => {
                    sendBadGateway(io, client);
                    return .close;
                },
            };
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
            const has_excess = resp_prefix.bytes.len > resp_head.head_len;
            const decision = inspector.inspectResponse(resp_head, &.{});
            if (decision.blocked) {
                sendBlockedDecision(io, client, decision);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes[0..resp_head.head_len])) return .close;
            // Never reuse an upstream socket that sent trailing bytes past a bodyless response.
            if (has_excess or req_wants_close or resp_wants_close) return .close;
            return .keep_alive;
        },
        .content_length => |cl| {
            const prefix_body_len = resp_prefix.bytes.len - resp_head.head_len;
            if (@as(u64, prefix_body_len) > cl) {
                // Upstream sent excess bytes past Content-Length — reject to prevent response smuggling.
                sendBadGateway(io, client);
                return .close;
            }
            const buffered = readResponseBody(io, upstream, resp_head, resp_prefix.bytes, cl, body_buf);
            switch (buffered) {
                .ok => |b| {
                    const decision = inspector.inspectResponse(resp_head, b.body);
                    if (decision.blocked) {
                        sendBlockedDecision(io, client, decision);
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
                        sendBlockedDecision(io, client, decision);
                        return .close;
                    }
                    const take_prefix = @min(@as(u64, prefix_body_len), cl);
                    const initial_send_len = resp_head.head_len + @as(usize, @intCast(take_prefix));
                    if (!client.writeAll(io, resp_prefix.bytes[0..initial_send_len])) return .close;
                    const remaining = cl - take_prefix;
                    if (!streamExactBytesWithBuf(io, upstream, client, remaining, io_buf)) return .close;
                    if (req_wants_close or resp_wants_close) return .close;
                    return .keep_alive;
                },
            }
        },
        .chunked => {
            // Buffer small chunked responses (up to BODY_CAP) so WAF Phase-4
            // response-body rules inspect decoded chunked payloads too; large
            // chunked responses transition seamlessly to zero-alloc streaming.
            const initial_body = resp_prefix.bytes[resp_head.head_len..];
            const chunk_res = handleChunkedResponse(
                io,
                upstream,
                client,
                &inspector,
                resp_head,
                resp_prefix.bytes[0..resp_head.head_len],
                initial_body,
                body_buf,
                io_buf,
            );
            switch (chunk_res) {
                .ok => {
                    if (req_wants_close or resp_wants_close) return .close;
                    return .keep_alive;
                },
                .ok_close, .err => return .close,
            }
        },
        .close_delimited => {
            // Close-delimited response (no CL, no TE): stream upstream->client
            // ONLY until upstream EOF, then close — never allow client->upstream
            // follow-ups to bypass the WAF.
            const decision = inspector.inspectResponse(resp_head, &.{});
            if (decision.blocked) {
                sendBlockedDecision(io, client, decision);
                return .close;
            }
            if (!client.writeAll(io, resp_prefix.bytes)) return .close;
            pumpUpstreamToClientWithBuf(io, upstream, client, io_buf);
            return .close;
        },
    }
}

/// Stream exactly `remaining` bytes from `upstream` to `client` using `buf`.
fn streamExactBytesWithBuf(io: std.Io, upstream: net.Stream, client: Client, remaining_in: u64, buf: []u8) bool {
    var remaining = remaining_in;
    if (remaining == 0) return true;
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

const ChunkStreamResult = enum {
    /// Complete chunked response forwarded cleanly; upstream socket is synchronized.
    ok,
    /// Complete chunked response forwarded, but trailing excess bytes appeared
    /// after `0\r\n\r\n` — close connection instead of reusing upstream.
    ok_close,
    /// Error / blocked / malformed chunked response.
    err,
};

/// Buffer small chunked responses (up to BODY_CAP) for WAF Phase-4 inspection,
/// or fall through to coalesced streaming when a chunked response exceeds
/// BODY_CAP (or in non-WAF builds where BODY_CAP == 0).
fn handleChunkedResponse(
    io: std.Io,
    upstream: net.Stream,
    client: Client,
    inspector: *waf_engine.Inspector,
    resp_head: http.ResponseHead,
    head_bytes: []const u8,
    initial: []const u8,
    body_buf: []u8,
    io_buf: []u8,
) ChunkStreamResult {
    const State = enum { size_line, chunk_data, chunk_crlf, trailers, done };
    var state: State = .size_line;
    var chunk_rem: u64 = 0;
    var line_buf: [128]u8 = undefined;
    var line_len: usize = 0;
    var crlf_seen_cr: bool = false;
    var trailer_cr: bool = false;
    var trailer_line_buf: [2048]u8 = undefined;
    var trailer_line_len: usize = 0;
    var trailer_total: usize = 0;

    // Partition `body_buf` into decoded + wire halves when WAF Phase-4 buffering is active.
    const can_buffer = BODY_CAP > 0 and body_buf.len >= 2 * BODY_CAP;
    var buffering = can_buffer;
    const dec_buf: []u8 = if (can_buffer) body_buf[0..BODY_CAP] else &.{};
    const wire_buf: []u8 = if (can_buffer) body_buf[BODY_CAP..] else &.{};
    var dec_len: usize = 0;
    var wire_len: usize = 0;

    if (!buffering) {
        const decision = inspector.inspectResponse(resp_head, &.{});
        if (decision.blocked) {
            sendBlockedDecision(io, client, decision);
            return .err;
        }
        if (!client.writeAll(io, head_bytes)) return .err;
    }

    var init_off: usize = 0;
    var pos: usize = 0;
    var end: usize = 0;

    while (state != .done) {
        if (pos == end) {
            pos = 0;
            end = 0;
            if (init_off < initial.len) {
                const take = @min(io_buf.len, initial.len - init_off);
                @memcpy(io_buf[0..take], initial[init_off .. init_off + take]);
                init_off += take;
                end = take;
            } else {
                var vec: [1][]u8 = .{io_buf};
                const n = upstream.read(io, &vec) catch return .err;
                if (n == 0) return .err;
                end = n;
            }
        }

        // Process as many state transitions as possible inside this single read
        // buffer and emit ONE coalesced write at the end of the buffer pass.
        const batch_start = pos;
        while (pos < end and state != .done) {
            switch (state) {
                .size_line => {
                    while (pos < end) {
                        const b = io_buf[pos];
                        pos += 1;
                        if (b == '\n') {
                            if (line_len == 0 or line_buf[line_len - 1] != '\r') return .err;
                            const raw = line_buf[0 .. line_len - 1];
                            if (std.mem.indexOfScalar(u8, raw, '\r') != null) return .err;
                            const maybe_semi = std.mem.indexOfScalar(u8, raw, ';');
                            const hex_str = if (maybe_semi) |semi| blk: {
                                if (!body_spool.isValidChunkExt(raw[semi..])) return .err;
                                break :blk std.mem.trimEnd(u8, raw[0..semi], " \t");
                            } else raw;
                            if (hex_str.len == 0) return .err;
                            for (hex_str) |c| if (!std.ascii.isHex(c)) return .err;
                            const sz = std.fmt.parseInt(u64, hex_str, 16) catch return .err;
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
                        if (line_len >= line_buf.len) return .err;
                        line_buf[line_len] = b;
                        line_len += 1;
                    }
                },
                .chunk_data => {
                    const avail = end - pos;
                    const take: usize = @intCast(@min(@as(u64, avail), chunk_rem));
                    if (buffering) {
                        if (take <= dec_buf.len - dec_len) {
                            @memcpy(dec_buf[dec_len .. dec_len + take], io_buf[pos .. pos + take]);
                            dec_len += take;
                        } else {
                            // Exceeded BODY_CAP: inspect headers now, flush buffered head+wire,
                            // and switch to direct coalesced streaming.
                            const decision = inspector.inspectResponse(resp_head, &.{});
                            if (decision.blocked) {
                                sendBlockedDecision(io, client, decision);
                                return .err;
                            }
                            if (!client.writeAll(io, head_bytes)) return .err;
                            if (wire_len > 0 and !client.writeAll(io, wire_buf[0..wire_len])) return .err;
                            wire_len = 0;
                            buffering = false;
                        }
                    }
                    pos += take;
                    chunk_rem -= take;
                    if (chunk_rem == 0) {
                        crlf_seen_cr = false;
                        state = .chunk_crlf;
                    }
                },
                .chunk_crlf => {
                    while (pos < end) {
                        const b = io_buf[pos];
                        pos += 1;
                        if (!crlf_seen_cr) {
                            if (b != '\r') return .err;
                            crlf_seen_cr = true;
                        } else {
                            if (b != '\n') return .err;
                            crlf_seen_cr = false;
                            state = .size_line;
                            break;
                        }
                    }
                },
                .trailers => {
                    while (pos < end) {
                        const b = io_buf[pos];
                        pos += 1;
                        trailer_total += 1;
                        if (trailer_total > body_spool.max_trailer_bytes) return .err;
                        if (trailer_cr) {
                            if (b != '\n') return .err;
                            if (trailer_line_len == 0) {
                                state = .done;
                                break;
                            }
                            if (!body_spool.isValidTrailerLine(trailer_line_buf[0..trailer_line_len])) return .err;
                            trailer_line_len = 0;
                            trailer_cr = false;
                            continue;
                        }
                        if (b == '\r') {
                            trailer_cr = true;
                            continue;
                        }
                        if (b == '\n' or b == 0x7F or (b < 0x20 and b != '\t')) return .err;
                        if (trailer_line_len >= trailer_line_buf.len) return .err;
                        trailer_line_buf[trailer_line_len] = b;
                        trailer_line_len += 1;
                    }
                },
                .done => break,
            }
        }

        const batch_wire = io_buf[batch_start..pos];
        if (batch_wire.len > 0) {
            if (buffering) {
                if (batch_wire.len <= wire_buf.len - wire_len) {
                    @memcpy(wire_buf[wire_len .. wire_len + batch_wire.len], batch_wire);
                    wire_len += batch_wire.len;
                } else {
                    const decision = inspector.inspectResponse(resp_head, &.{});
                    if (decision.blocked) {
                        sendBlockedDecision(io, client, decision);
                        return .err;
                    }
                    if (!client.writeAll(io, head_bytes)) return .err;
                    if (wire_len > 0 and !client.writeAll(io, wire_buf[0..wire_len])) return .err;
                    wire_len = 0;
                    buffering = false;
                    if (!client.writeAll(io, batch_wire)) return .err;
                }
            } else {
                if (!client.writeAll(io, batch_wire)) return .err;
            }
        }
    }

    if (buffering) {
        const decision = inspector.inspectResponse(resp_head, dec_buf[0..dec_len]);
        if (decision.blocked) {
            sendBlockedDecision(io, client, decision);
            return .err;
        }
        if (!client.writeAll(io, head_bytes)) return .err;
        if (wire_len > 0 and !client.writeAll(io, wire_buf[0..wire_len])) return .err;
    }

    // If upstream sent trailing bytes after the terminating `0\r\n\r\n`, do NOT
    // keep the upstream socket alive (prevents response smuggling / desync).
    if (pos < end or init_off < initial.len) return .ok_close;
    return .ok;
}

/// Strictly allowlist RFC 6455 WebSocket upgrades only (`GET`, `HTTP/1.1`,
/// `Connection: upgrade`, `Upgrade: websocket`, `Sec-WebSocket-Key` present).
/// Rejects `h2c`, `TLS/1.0`, and arbitrary `Upgrade` values that could smuggle
/// traffic past the WAF.
fn isWebSocketUpgrade(head: http.RequestHead) bool {
    if (!std.ascii.eqlIgnoreCase(head.method, "GET")) return false;
    if (!std.mem.eql(u8, head.version, "HTTP/1.1")) return false;
    if (!hasConnectionToken(head.headers, "upgrade")) return false;
    if (head.header("sec-websocket-key") == null) return false;
    const up = head.header("upgrade") orelse return false;
    return std.ascii.eqlIgnoreCase(std.mem.trim(u8, up, " \t"), "websocket");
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
    timeout,
    malformed,
    headers_too_large,
};

/// Read from `client` (starting with any pipelined `carryover` bytes) until the
/// HTTP request head is complete, using an incremental `\r\n\r\n` scan with
/// non-panicking `poll` deadlines for idle keep-alive and Slowloris protection.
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
        timed_out: bool = false,
        has_started: bool = false,
        fn read(ctx: *anyopaque, out: []u8) usize {
            const self: *@This() = @ptrCast(@alignCast(ctx));
            if (self.client.rawFd()) |fd| {
                const wait_ms = if (self.has_started) HEAD_READ_TIMEOUT_MS else IDLE_KEEPALIVE_TIMEOUT_MS;
                switch (pollFdReadable(fd, wait_ms)) {
                    .ready => {},
                    .timeout => {
                        self.timed_out = true;
                        return 0;
                    },
                    .err => return 0,
                }
            }
            const n = self.client.readSome(self.io, out);
            if (n > 0) self.has_started = true;
            return n;
        }
    };
    var reader_ctx = ClientReader{ .io = io, .client = client, .has_started = carryover.len > 0 };
    const res = readRequestHeadFromSource(
        .{ .context = &reader_ctx, .readFn = ClientReader.read },
        buf,
        storage,
        carryover,
    );
    if (reader_ctx.timed_out) {
        return if (res == .eof) .eof else .timeout;
    }
    return res;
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
                } else |err| switch (err) {
                    error.TooManyHeaders => return .headers_too_large,
                    error.Malformed => return .malformed,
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
    if (raw.len > 1 and raw[0] == '0') return null;
    for (raw) |c| {
        if (c < '0' or c > '9') return null;
    }
    return std.fmt.parseInt(u64, raw, 10) catch null;
}

/// Strictly classify an origin HTTP response's body framing per RFC 9112 §6.3.
fn classifyResponseFraming(head: http.ResponseHead, req_is_head: bool) ResponseFraming {
    var te_count: usize = 0;
    var te_ends_chunked = false;
    var cl_count: usize = 0;
    var first_cl: ?u64 = null;

    for (head.headers) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "transfer-encoding")) {
            te_count += 1;
            // Support multi-coding response TE (e.g. "gzip, chunked"): final coding must be "chunked".
            var parts = std.mem.splitScalar(u8, h.value, ',');
            var last_tok: []const u8 = "";
            while (parts.next()) |raw_part| {
                const tok = std.mem.trim(u8, raw_part, " \t");
                if (tok.len == 0) return .invalid;
                last_tok = tok;
            }
            if (last_tok.len == 0) return .invalid;
            te_ends_chunked = std.ascii.eqlIgnoreCase(last_tok, "chunked");
        } else if (std.ascii.eqlIgnoreCase(h.name, "content-length")) {
            cl_count += 1;
            // Reject duplicate Content-Length headers even when equal (CL.CL desync).
            if (cl_count > 1) return .invalid;
            const parsed = parseStrictDecimalU64(std.mem.trim(u8, h.value, " \t")) orelse return .invalid;
            first_cl = parsed;
        }
    }

    // RFC 9112 §6.3: 204 and 1xx responses MUST NOT contain Content-Length or Transfer-Encoding.
    if (head.status == 204 or (head.status >= 100 and head.status < 200)) {
        if (cl_count > 0 or te_count > 0) return .invalid;
        return .none;
    }
    if (req_is_head or head.status == 304) {
        if (te_count > 0 and cl_count > 0) return .invalid;
        return .none;
    }

    if (te_count > 0 and cl_count > 0) return .invalid;
    if (te_count > 0) {
        if (!te_ends_chunked) return .invalid;
        return .chunked;
    }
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

/// Buffer a Content-Length response body up to `BODY_CAP` (overflow-safe) so the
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
    const max_body_cap: usize = if (BODY_CAP > 0) @min(BODY_CAP, buf.len - head.head_len) else buf.len - head.head_len;
    if (content_length > max_body_cap) return .too_large;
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

const ForwardOpts = struct {
    allow_websocket_upgrade: bool = false,
    force_close: bool = false,
};

/// Forward the buffered request to the origin with `X-Forwarded-For` and
/// `X-Forwarded-Proto` set to what this proxy observed, stripping client-spoofed
/// forwarding headers and RFC 9110 §7.6.1 hop-by-hop headers.
fn forwardRequest(out: anytype, forward: []const u8, head: ?http.RequestHead, peer: ?Peer, is_tls: bool) !void {
    return forwardRequestOpts(out, forward, head, peer, is_tls, .{});
}

fn forwardRequestOpts(out: anytype, forward: []const u8, head: ?http.RequestHead, peer: ?Peer, is_tls: bool, opts: ForwardOpts) !void {
    if (head) |h| {
        if (h.head_len >= 4 and h.head_len <= forward.len) {
            try writeHeadWithoutHopByHopAndForwardingHeaders(out, forward[0..h.head_len], h, opts);
            if (opts.force_close) {
                try out.writeAll("Connection: close\r\n");
            }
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

/// Header names a client must not be able to dictate, plus RFC 9110 §7.6.1
/// standard hop-by-hop headers that a reverse proxy must strip.
const stripped_request_headers = [_][]const u8{
    "x-forwarded-for",
    "x-forwarded-proto",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-real-ip",
    "forwarded",
    "proxy-connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "expect",
};

fn isNominatedByConnection(headers: []const http.Header, name: []const u8) bool {
    // Never strip core framing/routing headers even if a hostile client names them in Connection.
    if (std.ascii.eqlIgnoreCase(name, "host") or
        std.ascii.eqlIgnoreCase(name, "content-length") or
        std.ascii.eqlIgnoreCase(name, "transfer-encoding") or
        std.ascii.eqlIgnoreCase(name, "connection"))
    {
        return false;
    }
    for (headers) |h| {
        if (!std.ascii.eqlIgnoreCase(h.name, "connection")) continue;
        if (containsTokenIgnoreCase(h.value, name)) return true;
    }
    return false;
}

/// Copy `head` (request line + headers, through its terminating blank line)
/// to `out`, omitting forwarding headers, RFC 9110 hop-by-hop headers,
/// `Connection`-nominated headers, non-WebSocket `Upgrade`, and `Expect`.
fn writeHeadWithoutHopByHopAndForwardingHeaders(out: anytype, head: []const u8, parsed: http.RequestHead, opts: ForwardOpts) !void {
    var remaining = head;
    var first = true;
    while (remaining.len != 0) {
        const line_end = std.mem.indexOf(u8, remaining, "\r\n") orelse remaining.len;
        const line = remaining[0..line_end];
        remaining = remaining[@min(line_end + 2, remaining.len)..];
        if (line.len == 0) break; // the blank line; the caller writes its own

        const strip = !first and blk: {
            const colon = std.mem.indexOfScalar(u8, line, ':') orelse break :blk false;
            const name = std.mem.trim(u8, line[0..colon], " \t");
            for (stripped_request_headers) |candidate| {
                if (std.ascii.eqlIgnoreCase(name, candidate)) break :blk true;
            }
            if (std.ascii.eqlIgnoreCase(name, "te")) {
                const val = std.mem.trim(u8, line[colon + 1 ..], " \t");
                if (!std.ascii.eqlIgnoreCase(val, "trailers")) break :blk true;
            }
            if (std.ascii.eqlIgnoreCase(name, "upgrade")) {
                if (!opts.allow_websocket_upgrade) break :blk true;
            }
            if (std.ascii.eqlIgnoreCase(name, "connection")) {
                if (opts.force_close) break :blk true;
            }
            if (isNominatedByConnection(parsed.headers, name)) {
                if (!(opts.allow_websocket_upgrade and std.ascii.eqlIgnoreCase(name, "upgrade"))) {
                    break :blk true;
                }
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

/// Format the connected peer's address and port directly from `stream.socket.address`
/// (cross-platform: works on macOS, Linux, and Windows without POSIX `getpeername`).
/// Unmaps IPv4-mapped IPv6 (`::ffff:a.b.c.d`) back to dotted-quad IPv4.
fn peerAddress(stream: net.Stream, buf: []u8) ?Peer {
    return formatIpAddress(stream.socket.address, buf);
}

fn formatIpAddress(addr: net.IpAddress, buf: []u8) ?Peer {
    switch (addr) {
        .ip4 => |ip4| {
            return .{
                .address = formatIp4(buf, ip4.bytes) orelse return null,
                .port = ip4.port,
            };
        },
        .ip6 => |ip6| {
            if (std.mem.eql(u8, ip6.bytes[0..12], &[_]u8{ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff })) {
                const octets: [4]u8 = ip6.bytes[12..16].*;
                return .{
                    .address = formatIp4(buf, octets) orelse return null,
                    .port = ip6.port,
                };
            }
            const unresolved: net.Ip6Address.Unresolved = .{ .bytes = ip6.bytes, .interface_name = null };
            const address = std.fmt.bufPrint(buf, "{f}", .{unresolved}) catch return null;
            return .{ .address = address, .port = ip6.port };
        },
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
        417 => "Expectation Failed",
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

    // 204 with Content-Length is invalid; duplicate CL and leading-zero CL are invalid; multi-coding TE ending in chunked is valid.
    const bad_204 = (try http.parseResponse("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(bad_204, false) == .invalid);
    const dup_cl = (try http.parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(dup_cl, false) == .invalid);
    const zero_cl = (try http.parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 05\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(zero_cl, false) == .invalid);
    const gzip_chunked = (try http.parseResponse("HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n", &storage)).?;
    try std.testing.expect(classifyResponseFraming(gzip_chunked, false) == .chunked);
}

test "hop-by-hop headers, Connection-nominated headers, non-WebSocket Upgrade, and Expect are stripped" {
    const req =
        "GET / HTTP/1.1\r\n" ++
        "Host: example.com\r\n" ++
        "Connection: keep-alive, X-Hop-Secret, Upgrade\r\n" ++
        "X-Hop-Secret: should-vanish\r\n" ++
        "Upgrade: h2c\r\n" ++
        "Expect: 100-continue\r\n" ++
        "Proxy-Connection: keep-alive\r\n" ++
        "X-Keep: yes\r\n" ++
        "\r\n";
    var storage: [16]http.Header = undefined;
    const head = (try http.parse(req, &storage)).?;
    try std.testing.expect(!isWebSocketUpgrade(head));

    var buffer: [1024]u8 = undefined;
    var writer = std.Io.Writer.fixed(&buffer);
    try forwardRequestOpts(&writer, req, head, .{ .address = "198.51.100.7", .port = 40000 }, false, .{ .force_close = true });
    const out = writer.buffered();
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, out, "X-Hop-Secret"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, out, "h2c"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, out, "Expect:"));
    try std.testing.expectEqual(@as(?usize, null), std.mem.indexOf(u8, out, "Proxy-Connection:"));
    try std.testing.expect(std.mem.indexOf(u8, out, "Connection: close\r\n") != null);
    try std.testing.expect(std.mem.indexOf(u8, out, "X-Keep: yes\r\n") != null);
}

test "TooManyHeaders maps to headers_too_large (431) and formatIpAddress unmaps IPv4-mapped IPv6" {
    const req = "GET / HTTP/1.1\r\nHost: a\r\nA: 1\r\nB: 2\r\n\r\n";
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
    var src = OneShot{ .data = req };
    var head_buf: [256]u8 = undefined;
    var tiny_storage: [2]http.Header = undefined;
    var co_buf: [64]u8 = undefined;
    var carryover = body_spool.Carryover{ .buf = &co_buf };
    const res = readRequestHeadFromSource(
        .{ .context = &src, .readFn = OneShot.read },
        &head_buf,
        &tiny_storage,
        &carryover,
    );
    try std.testing.expect(res == .headers_too_large);

    var ip_buf: [64]u8 = undefined;
    const mapped = try net.IpAddress.parse("::ffff:203.0.113.42", 12345);
    const peer = formatIpAddress(mapped, &ip_buf).?;
    try std.testing.expectEqualStrings("203.0.113.42", peer.address);
    try std.testing.expectEqual(@as(u16, 12345), peer.port);
}

test "loopback integration: handleExchange supports Expect 100-continue, 417, chunked responses, unsolicited 101 rejection, and stale upstream retry" {
    const io = std.testing.io;
    const gpa = std.testing.allocator;

    // Spin up a loopback origin that handles:
    //  1) POST /upload -> echoes body in chunked encoding
    //  2) GET /unsolicited-101 -> returns 101 Switching Protocols on a normal GET (must become 502)
    //  3) GET /stale -> closes connection immediately on first accept, serves 200 OK on second
    var origin_addr = try net.IpAddress.parse("127.0.0.1", 0);
    var origin = try origin_addr.listen(io, .{ .reuse_address = true });
    defer origin.deinit(io);
    upstream_addr = origin.socket.address;

    const OriginTask = struct {
        fn run(s_io: std.Io, srv: *net.Server) void {
            var handled: usize = 0;
            while (handled < 3) : (handled += 1) {
                const conn = srv.accept(s_io) catch return;
                defer conn.close(s_io);
                var rbuf: [4096]u8 = undefined;
                var vec: [1][]u8 = .{&rbuf};
                const n = conn.read(s_io, &vec) catch continue;
                if (n == 0) continue;
                const req = rbuf[0..n];
                var out = conn.writer(s_io, &.{});
                if (std.mem.indexOf(u8, req, "POST /upload") != null) {
                    const resp =
                        "HTTP/1.1 200 OK\r\n" ++
                        "Transfer-Encoding: chunked\r\n" ++
                        "Connection: keep-alive\r\n" ++
                        "\r\n" ++
                        "2\r\nok\r\n0\r\n\r\n";
                    out.interface.writeAll(resp) catch {};
                    // Close immediately after responding so the next keep-alive request
                    // exercises the stale-upstream reconnect & retry path.
                } else if (std.mem.indexOf(u8, req, "GET /stale") != null) {
                    const resp =
                        "HTTP/1.1 200 OK\r\n" ++
                        "Content-Length: 7\r\n" ++
                        "Connection: close\r\n" ++
                        "\r\n" ++
                        "retried";
                    out.interface.writeAll(resp) catch {};
                } else if (std.mem.indexOf(u8, req, "GET /unsolicited-101") != null) {
                    const resp =
                        "HTTP/1.1 101 Switching Protocols\r\n" ++
                        "Upgrade: h2c\r\n" ++
                        "Connection: Upgrade\r\n" ++
                        "\r\n";
                    out.interface.writeAll(resp) catch {};
                }
            }
        }
    };

    var proxy_addr = try net.IpAddress.parse("127.0.0.1", 0);
    var proxy_srv = try proxy_addr.listen(io, .{ .reuse_address = true });
    defer proxy_srv.deinit(io);

    const ProxyTask = struct {
        fn run(s_gpa: std.mem.Allocator, s_io: std.Io, srv: *net.Server) void {
            var conns: usize = 0;
            while (conns < 3) : (conns += 1) {
                const c = srv.accept(s_io) catch return;
                defer c.close(s_io);
                const bufs = s_gpa.create(ConnBufs) catch return;
                defer s_gpa.destroy(bufs);
                var co = body_spool.Carryover{ .buf = &bufs.carryover_buf };
                var up_opt: ?net.Stream = null;
                defer if (up_opt) |u| u.close(s_io);
                while (true) {
                    switch (handleExchange(
                        s_io,
                        .{ .plain = c },
                        &up_opt,
                        .{ .address = "127.0.0.1", .port = 9999 },
                        "127.0.0.1",
                        9999,
                        &bufs.head_buf,
                        &bufs.header_storage,
                        &bufs.body_buf,
                        &bufs.io_buf,
                        &co,
                    )) {
                        .keep_alive => continue,
                        .close, .stream => break,
                    }
                }
            }
        }
    };

    var group: std.Io.Group = .init;
    defer group.cancel(io);
    try group.concurrent(io, OriginTask.run, .{ io, &origin });
    try group.concurrent(io, ProxyTask.run, .{ gpa, io, &proxy_srv });

    // Conn 1: Expect: 100-continue POST -> chunked response, then keep-alive GET /stale (retries after origin closed idle socket!)
    {
        const cli = try proxy_srv.socket.address.connect(io, .{ .mode = .stream });
        defer cli.close(io);
        var w = cli.writer(io, &.{});
        try w.interface.writeAll(
            "POST /upload HTTP/1.1\r\n" ++
                "Host: example.test\r\n" ++
                "Expect: 100-continue\r\n" ++
                "Content-Length: 5\r\n" ++
                "\r\n",
        );
        var buf: [1024]u8 = undefined;
        var vec: [1][]u8 = .{&buf};
        const n1 = try cli.read(io, &vec);
        try std.testing.expect(std.mem.indexOf(u8, buf[0..n1], "100 Continue") != null);

        try w.interface.writeAll("hello");
        var resp1: [1024]u8 = undefined;
        var r1_len: usize = 0;
        while (std.mem.indexOf(u8, resp1[0..r1_len], "0\r\n\r\n") == null) {
            var v: [1][]u8 = .{resp1[r1_len..]};
            const got = try cli.read(io, &v);
            if (got == 0) break;
            r1_len += got;
        }
        try std.testing.expect(std.mem.indexOf(u8, resp1[0..r1_len], "2\r\nok\r\n0\r\n\r\n") != null);

        // Give origin a moment to close the idle socket so our keep-alive retry path triggers.
        (std.Io.Clock.Duration{ .clock = .awake, .raw = .fromMilliseconds(20) }).sleep(io) catch {};
        try w.interface.writeAll("GET /stale HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
        var resp2: [1024]u8 = undefined;
        var r2_len: usize = 0;
        while (r2_len < resp2.len) {
            var v: [1][]u8 = .{resp2[r2_len..]};
            const got = cli.read(io, &v) catch break;
            if (got == 0) break;
            r2_len += got;
        }
        try std.testing.expect(std.mem.indexOf(u8, resp2[0..r2_len], "retried") != null);
    }

    // Conn 2: Unknown Expect -> 417 Expectation Failed
    {
        const cli = try proxy_srv.socket.address.connect(io, .{ .mode = .stream });
        defer cli.close(io);
        var w = cli.writer(io, &.{});
        try w.interface.writeAll("POST /x HTTP/1.1\r\nHost: example.test\r\nExpect: bogus\r\nContent-Length: 1\r\n\r\n");
        var buf: [512]u8 = undefined;
        var vec: [1][]u8 = .{&buf};
        const n = try cli.read(io, &vec);
        try std.testing.expect(std.mem.indexOf(u8, buf[0..n], "417 Expectation Failed") != null);
    }

    // Conn 3: Unsolicited 101 Switching Protocols -> rejected as 502 Bad Gateway
    {
        const cli = try proxy_srv.socket.address.connect(io, .{ .mode = .stream });
        defer cli.close(io);
        var w = cli.writer(io, &.{});
        try w.interface.writeAll("GET /unsolicited-101 HTTP/1.1\r\nHost: example.test\r\n\r\n");
        var buf: [512]u8 = undefined;
        var vec: [1][]u8 = .{&buf};
        const n = try cli.read(io, &vec);
        try std.testing.expect(std.mem.indexOf(u8, buf[0..n], "502 Bad Gateway") != null);
    }

    group.await(io) catch {};
}

test "loopback integration: pumpBoth proxies concurrent bidirectional streams without deadlocking" {
    const io = std.testing.io;
    const gpa = std.testing.allocator;

    var echo_addr = try net.IpAddress.parse("127.0.0.1", 0);
    var echo_srv = try echo_addr.listen(io, .{ .reuse_address = true });
    defer echo_srv.deinit(io);
    upstream_addr = echo_srv.socket.address;

    var proxy_addr = try net.IpAddress.parse("127.0.0.1", 0);
    var proxy_srv = try proxy_addr.listen(io, .{ .reuse_address = true });
    defer proxy_srv.deinit(io);

    const EchoTask = struct {
        fn run(s_io: std.Io, srv: *net.Server) void {
            var i: usize = 0;
            while (i < 4) : (i += 1) {
                const c = srv.accept(s_io) catch return;
                defer c.close(s_io);
                var buf: [256]u8 = undefined;
                var vec: [1][]u8 = .{&buf};
                const n = c.read(s_io, &vec) catch continue;
                var w = c.writer(s_io, &.{});
                w.interface.writeAll(buf[0..n]) catch {};
                c.shutdown(s_io, .send) catch {};
            }
        }
    };

    const PumpTask = struct {
        fn run(s_gpa: std.mem.Allocator, s_io: std.Io, srv: *net.Server) void {
            var i: usize = 0;
            while (i < 4) : (i += 1) {
                const c = srv.accept(s_io) catch return;
                defer c.close(s_io);
                const up = upstream_addr.connect(s_io, .{ .mode = .stream }) catch continue;
                defer up.close(s_io);
                pumpBoth(s_gpa, s_io, .{ .plain = c }, up);
            }
        }
    };

    var group: std.Io.Group = .init;
    defer group.cancel(io);
    try group.concurrent(io, EchoTask.run, .{ io, &echo_srv });
    try group.concurrent(io, PumpTask.run, .{ gpa, io, &proxy_srv });

    var i: usize = 0;
    while (i < 4) : (i += 1) {
        const cli = try proxy_srv.socket.address.connect(io, .{ .mode = .stream });
        defer cli.close(io);
        var w = cli.writer(io, &.{});
        try w.interface.writeAll("ping-pong");
        try cli.shutdown(io, .send);
        var buf: [64]u8 = undefined;
        var vec: [1][]u8 = .{&buf};
        const n = try cli.read(io, &vec);
        try std.testing.expectEqualStrings("ping-pong", buf[0..n]);
    }

    group.await(io) catch {};
}
