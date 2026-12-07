//! zig-waf request/response inspection over the C connector ABI, with
//! `@inspectFile` upload scanning registered via `zig_waf_register_operator`
//! (Guardian P9.07 / P9.08 / P9.11).
//!
//! Compiled into the dataplane only when the build is configured with `-Dwaf`
//! (which also links `libzig-waf.a`, `liblmdb.a`, and `zig_waf.h`).

const std = @import("std");
const http = @import("http");
const body_spool = @import("body_spool");
const c = @import("waf_c");

/// The shared, rules-loaded WAF; built once in `init`.
var handle: ?*c.zig_waf_t = null;
var plugins_handle: ?*c.zig_waf_plugins_t = null;
var io_handle: ?std.Io = null;
var configured_spool_dir: []const u8 = "/tmp";
var configured_max_body_bytes: u64 = body_spool.default_max_body_bytes;
var server_host: []const u8 = "127.0.0.1";
var server_port: u16 = 80;

pub const Decision = struct {
    blocked: bool = false,
    status: u16 = 403,
};

fn isAllowedSpoolPath(path: []const u8) bool {
    if (path.len == 0 or path.len >= 256) return false;
    if (std.mem.indexOfAny(u8, path, "\x00\r\n") != null) return false;
    const base = std.mem.trimEnd(u8, configured_spool_dir, "/");
    if (base.len == 0) return false;
    if (!std.mem.startsWith(u8, path, base)) return false;
    if (path.len <= base.len + 1 or path[base.len] != '/') return false;
    const filename = path[base.len + 1 ..];
    // Strictly a single regular spool file created by rpx directly inside spool_dir.
    if (std.mem.indexOfScalar(u8, filename, '/') != null) return false;
    if (std.mem.indexOf(u8, filename, "..") != null) return false;
    return std.mem.startsWith(u8, filename, "rpx-spool-");
}

/// C ABI callback registered as `@inspectFile` via `zig_waf_register_operator`.
/// Scans an in-memory payload or verified rpx spool file path with bounded
/// 64 KiB streaming memory. Never opens arbitrary user-supplied paths (such as
/// `/dev/zero` or `/etc/passwd`).
fn inspectFileCallback(
    _: ?*anyopaque,
    _: [*c]const u8,
    _: usize,
    input: [*c]const u8,
    input_len: usize,
) callconv(.c) c.zig_waf_operator_outcome_t {
    if (input == null or input_len == 0) return c.ZIG_WAF_OPERATOR_NO_MATCH;
    const slice = input[0..input_len];
    // Fast in-memory check (e.g. REQUEST_BODY or inline upload payload).
    if (std.mem.indexOf(u8, slice, body_spool.eicar_signature) != null) {
        return c.ZIG_WAF_OPERATOR_MATCH;
    }
    // Only open a file if it is strictly a verified rpx spool file inside
    // `configured_spool_dir`, never arbitrary attacker-controlled paths.
    if (isAllowedSpoolPath(slice)) {
        if (io_handle) |io| {
            const hit = body_spool.scanFileForEicarBounded(io, slice, configured_max_body_bytes) catch {
                if (@hasDecl(c, "ZIG_WAF_OPERATOR_UNAVAILABLE")) {
                    return c.ZIG_WAF_OPERATOR_UNAVAILABLE;
                }
                return c.ZIG_WAF_OPERATOR_MATCH;
            };
            if (hit) return c.ZIG_WAF_OPERATOR_MATCH;
        }
    }
    return c.ZIG_WAF_OPERATOR_NO_MATCH;
}

/// Compile `rules` (a SecLang config) and stand up the WAF with `@inspectFile`
/// registered over the C ABI, resolving any `@pmFromFile` / `@ipMatchFromFile`
/// data files against `data_dir` (the rules file's directory).
pub fn init(
    io: std.Io,
    rules: []const u8,
    data_dir: []const u8,
    spool_dir: []const u8,
    max_body_bytes: u64,
    bind_host: []const u8,
    listen_port: u16,
) bool {
    io_handle = io;
    configured_spool_dir = spool_dir;
    configured_max_body_bytes = max_body_bytes;
    server_host = bind_host;
    server_port = listen_port;

    var plugins: ?*c.zig_waf_plugins_t = null;
    if (c.zig_waf_plugins_create(&plugins) != c.ZIG_WAF_OK) return false;
    const op_name = "inspectFile";
    if (c.zig_waf_register_operator(plugins, op_name.ptr, op_name.len, null, inspectFileCallback) != c.ZIG_WAF_OK) {
        c.zig_waf_plugins_destroy(plugins);
        return false;
    }

    var config: c.zig_waf_config_t = std.mem.zeroes(c.zig_waf_config_t);
    config.struct_size = @sizeOf(c.zig_waf_config_t);
    config.abi_version = c.ZIG_WAF_ABI_VERSION;
    config.mode = c.ZIG_WAF_MODE_ENABLED;
    config.max_request_target_bytes = 64 * 1024;
    config.max_header_count = 256;
    config.max_header_bytes = 64 * 1024;
    config.max_request_body_bytes = 1024 * 1024;
    config.max_response_body_bytes = 1024 * 1024;
    config.plugins = plugins;

    var created: ?*c.zig_waf_t = null;
    const status = c.zig_waf_create_with_rules_at(&config, rules.ptr, rules.len, data_dir.ptr, data_dir.len, &created);
    if (status != c.ZIG_WAF_OK) {
        c.zig_waf_plugins_destroy(plugins);
        return false;
    }
    plugins_handle = plugins;
    handle = created;
    return true;
}

/// A per-connection inspection context owning one WAF transaction across
/// request (phases 1-2) and response (phases 3-4) evaluation.
pub const Inspector = struct {
    tx: ?*c.zig_waf_transaction_t,
    failed: bool = false,

    pub fn begin(client_address: []const u8, client_port: u16) Inspector {
        const waf = handle orelse return .{ .tx = null, .failed = true };
        var tx: ?*c.zig_waf_transaction_t = null;
        if (c.zig_waf_transaction_create(waf, &tx) != c.ZIG_WAF_OK) return .{ .tx = null, .failed = true };
        if (c.zig_waf_transaction_process_connection(
            tx,
            client_address.ptr,
            client_address.len,
            client_port,
            server_host.ptr,
            server_host.len,
            server_port,
        ) != c.ZIG_WAF_OK) {
            c.zig_waf_transaction_destroy(tx);
            return .{ .tx = null, .failed = true };
        }
        return .{ .tx = tx, .failed = false };
    }

    pub fn deinit(self: *Inspector) void {
        if (self.tx) |tx| {
            // Run Phase-5 logging before destroying the transaction so audit logs fire.
            if (@hasDecl(c, "ZIG_WAF_PHASE_LOGGING")) {
                _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_LOGGING);
            }
            c.zig_waf_transaction_destroy(tx);
        }
        self.tx = null;
    }

    /// Run `head` and in-memory `body` through request-headers (phase 1) and
    /// request-body (phase 2). Fails closed on engine errors.
    pub fn inspectRequest(self: *Inspector, head: http.RequestHead, body: []const u8) Decision {
        if (self.failed) return .{ .blocked = true, .status = 500 };
        const tx = self.tx orelse return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_process_uri(tx, head.target.ptr, head.target.len, head.method.ptr, head.method.len, head.version.ptr, head.version.len) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 400 };
        for (head.headers) |field| {
            if (c.zig_waf_transaction_add_request_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len) != c.ZIG_WAF_OK)
                return .{ .blocked = true, .status = 400 };
        }

        if (c.zig_waf_transaction_process_request_headers(tx) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_HEADERS) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        const p1 = decisionOf(tx);
        if (p1.blocked) return p1;

        if (body.len != 0) {
            if (c.zig_waf_transaction_write_request_body(tx, body.ptr, body.len) != c.ZIG_WAF_OK)
                return .{ .blocked = true, .status = 500 };
        }
        if (c.zig_waf_transaction_process_request_body(tx) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_BODY) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        return decisionOf(tx);
    }

    /// Run `head` through phase 1 and stream the decoded prefix (up to
    /// `body_spool.default_in_memory_cap`) of a spooled upload into phase 2 so
    /// body-processor rules inspect actual payload bytes instead of a file path.
    /// Full-file malware scanning is performed by `body_spool.scanBody`.
    pub fn inspectSpooledRequest(self: *Inspector, io: std.Io, head: http.RequestHead, spool_path: []const u8) Decision {
        if (self.failed) return .{ .blocked = true, .status = 500 };
        const tx = self.tx orelse return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_process_uri(tx, head.target.ptr, head.target.len, head.method.ptr, head.method.len, head.version.ptr, head.version.len) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 400 };
        for (head.headers) |field| {
            if (c.zig_waf_transaction_add_request_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len) != c.ZIG_WAF_OK)
                return .{ .blocked = true, .status = 400 };
        }
        if (c.zig_waf_transaction_process_request_headers(tx) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_HEADERS) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        const p1 = decisionOf(tx);
        if (p1.blocked) return p1;

        if (spool_path.len != 0) {
            const file = std.Io.Dir.cwd().openFile(io, spool_path, .{}) catch return .{ .blocked = true, .status = 500 };
            defer file.close(io);
            var buf: [16 * 1024]u8 = undefined;
            var reader = file.reader(io, &.{});
            var remaining: usize = body_spool.default_in_memory_cap;
            while (remaining > 0) {
                const want = @min(buf.len, remaining);
                var vec: [1][]u8 = .{buf[0..want]};
                const n = reader.interface.readVec(&vec) catch |err| switch (err) {
                    error.EndOfStream => break,
                    else => return .{ .blocked = true, .status = 500 },
                };
                if (n == 0) break;
                if (c.zig_waf_transaction_write_request_body(tx, buf[0..n].ptr, n) != c.ZIG_WAF_OK)
                    return .{ .blocked = true, .status = 500 };
                remaining -= n;
            }
        }
        if (c.zig_waf_transaction_process_request_body(tx) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_BODY) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 500 };
        return decisionOf(tx);
    }

    pub fn inspectResponse(self: *Inspector, head: http.ResponseHead, body: []const u8) Decision {
        if (self.failed) return .{ .blocked = true, .status = 500 };
        const tx = self.tx orelse return .{ .blocked = true, .status = 500 };
        for (head.headers) |field| {
            if (c.zig_waf_transaction_add_response_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len) != c.ZIG_WAF_OK)
                return .{ .blocked = true, .status = 502 };
        }
        if (c.zig_waf_transaction_process_response_headers(tx, head.status, head.version.ptr, head.version.len) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 502 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_RESPONSE_HEADERS) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 502 };
        const p3 = decisionOf(tx);
        if (p3.blocked) return p3;

        if (body.len != 0) {
            if (c.zig_waf_transaction_write_response_body(tx, body.ptr, body.len) != c.ZIG_WAF_OK)
                return .{ .blocked = true, .status = 502 };
        }
        if (c.zig_waf_transaction_process_response_body(tx) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 502 };
        if (c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_RESPONSE_BODY) != c.ZIG_WAF_OK)
            return .{ .blocked = true, .status = 502 };
        return decisionOf(tx);
    }
};

fn decisionOf(tx: ?*c.zig_waf_transaction_t) Decision {
    var decision: c.zig_waf_intervention_t = std.mem.zeroes(c.zig_waf_intervention_t);
    decision.struct_size = @sizeOf(c.zig_waf_intervention_t);
    decision.abi_version = c.ZIG_WAF_ABI_VERSION;
    if (c.zig_waf_transaction_intervention(tx, &decision) != c.ZIG_WAF_OK) {
        return .{ .blocked = true, .status = 500 };
    }
    if (decision.enforced == 0) return .{ .blocked = false };
    const status: u16 = if (decision.status >= 100 and decision.status <= 599)
        @intCast(decision.status)
    else
        403;
    return .{ .blocked = true, .status = status };
}
