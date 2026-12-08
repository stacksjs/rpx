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
var server_host: []const u8 = "127.0.0.1";
var server_port: u16 = 80;

const waf_max_request_body_bytes: usize = 1024 * 1024;

pub const Decision = struct {
    blocked: bool = false,
    status: u16 = 403,
    drop: bool = false,
};

/// C ABI callback registered as `@inspectFile` via `zig_waf_register_operator`.
/// Pure in-memory scan — NEVER opens attacker-supplied filesystem paths (full-file
/// malware scanning of spooled uploads is performed once per request by
/// `body_spool.scanBody` using the pre-opened spool directory handle).
fn inspectFileCallback(
    _: ?*anyopaque,
    _: [*c]const u8,
    _: usize,
    input: [*c]const u8,
    input_len: usize,
) callconv(.c) c.zig_waf_operator_outcome_t {
    if (input == null or input_len == 0) return c.ZIG_WAF_OPERATOR_NO_MATCH;
    const slice = input[0..input_len];
    if (std.mem.indexOf(u8, slice, body_spool.eicar_signature) != null) {
        return c.ZIG_WAF_OPERATOR_MATCH;
    }
    return c.ZIG_WAF_OPERATOR_NO_MATCH;
}

/// Compile `rules` (a SecLang config) and stand up the WAF with `@inspectFile`
/// registered over the C ABI, resolving any `@pmFromFile` / `@ipMatchFromFile`
/// data files against `data_dir` (the rules file's directory).
pub fn init(
    _: std.Io,
    rules: []const u8,
    data_dir: []const u8,
    _: []const u8,
    _: u64,
    bind_host: []const u8,
    listen_port: u16,
) bool {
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
    config.max_request_body_bytes = waf_max_request_body_bytes;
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

/// Destroy the WAF engine and flush persistent collections (LMDB) on shutdown.
pub fn deinit() void {
    if (handle) |h| {
        if (@hasDecl(c, "zig_waf_destroy")) {
            c.zig_waf_destroy(h);
        }
        handle = null;
    }
    if (plugins_handle) |p| {
        c.zig_waf_plugins_destroy(p);
        plugins_handle = null;
    }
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
            // Advance transaction lifecycle into Phase-5 logging before
            // evaluating logging rules and destroying the transaction.
            if (@hasDecl(c, "zig_waf_transaction_process_logging")) {
                _ = c.zig_waf_transaction_process_logging(tx);
            }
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

    /// Run `head` through phase 1 and stream up to `waf_max_request_body_bytes`
    /// (1 MiB) of a spooled upload into phase 2 when it fits within the WAF body
    /// limit (avoiding mid-boundary truncation false positives on multi-megabyte
    /// multipart uploads, while still running Phase 1 + full `body_spool.scanBody`).
    pub fn inspectSpooledRequest(self: *Inspector, io: std.Io, head: http.RequestHead, spool: *const body_spool.SpooledBody) Decision {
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

        const spooled_info = switch (spool.storage) {
            .spooled => |*s| s,
            .in_memory => |m| return self.inspectRequest(head, m.decoded),
        };
        const total_len = spooled_info.decoded_len;
        const is_multipart = if (head.header("content-type")) |ct|
            std.ascii.indexOfIgnoreCase(ct, "multipart/") != null
        else
            false;

        // Stream full body into Phase 2 whenever it fits within `waf_max_request_body_bytes`
        // (1 MiB). For oversized non-multipart bodies stream up to 1 MiB; for oversized
        // multipart bodies skip feeding a broken truncated prefix to avoid false-positive
        // malformed-multipart rejections (malware scan already covered the full upload).
        if (total_len > 0 and (!is_multipart or total_len <= waf_max_request_body_bytes)) {
            const file = spool.openDecodedFile(io) catch return .{ .blocked = true, .status = 500 };
            defer file.close(io);
            var buf: [8 * 1024]u8 = undefined;
            var reader = file.reader(io, &.{});
            var remaining: usize = @intCast(@min(total_len, @as(u64, waf_max_request_body_bytes)));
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
    // Fail closed if any registered plugin operator returned UNAVAILABLE.
    if (@hasField(c.zig_waf_intervention_t, "plugin_unavailable_count")) {
        if (decision.plugin_unavailable_count > 0) {
            return .{ .blocked = true, .status = 503 };
        }
    }
    if (decision.enforced == 0) return .{ .blocked = false };
    const is_drop = if (@hasField(c.zig_waf_intervention_t, "action") and @hasDecl(c, "ZIG_WAF_ACTION_DROP"))
        decision.action == c.ZIG_WAF_ACTION_DROP
    else
        false;
    const status: u16 = if (decision.status >= 100 and decision.status <= 599)
        @intCast(decision.status)
    else
        403;
    return .{ .blocked = true, .status = status, .drop = is_drop };
}
