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

/// C ABI callback registered as `@inspectFile` via `zig_waf_register_operator`.
/// Scans an in-memory payload or on-disk spool path with bounded 64 KiB
/// streaming memory (never loading large uploads into RAM).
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
    // If input looks like a spooled file path (e.g. FILES_TMPNAMES), stream-scan it.
    if (slice.len > 1 and slice.len < 256 and slice[0] == '/' and std.mem.indexOfScalar(u8, slice, '\n') == null) {
        if (io_handle) |io| {
            const hit = body_spool.scanFileForEicar(io, slice) catch return c.ZIG_WAF_OPERATOR_NO_MATCH;
            if (hit) return c.ZIG_WAF_OPERATOR_MATCH;
        }
    }
    return c.ZIG_WAF_OPERATOR_NO_MATCH;
}

/// Compile `rules` (a SecLang config) and stand up the WAF with `@inspectFile`
/// registered over the C ABI, resolving any `@pmFromFile` / `@ipMatchFromFile`
/// data files against `data_dir` (the rules file's directory).
pub fn init(io: std.Io, rules: []const u8, data_dir: []const u8) bool {
    io_handle = io;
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

    pub fn begin(client_address: []const u8, client_port: u16) Inspector {
        const waf = handle orelse return .{ .tx = null };
        var tx: ?*c.zig_waf_transaction_t = null;
        if (c.zig_waf_transaction_create(waf, &tx) != c.ZIG_WAF_OK) return .{ .tx = null };
        const server = "127.0.0.1";
        _ = c.zig_waf_transaction_process_connection(tx, client_address.ptr, client_address.len, client_port, server, server.len, 80);
        return .{ .tx = tx };
    }

    pub fn deinit(self: *Inspector) void {
        if (self.tx) |tx| c.zig_waf_transaction_destroy(tx);
        self.tx = null;
    }

    /// Run `head` and in-memory `body` through request-headers (phase 1) and
    /// request-body (phase 2). Returns true if an enforced intervention fired.
    pub fn inspectRequest(self: *Inspector, head: http.RequestHead, body: []const u8) bool {
        const tx = self.tx orelse return false;
        if (c.zig_waf_transaction_process_uri(tx, head.target.ptr, head.target.len, head.method.ptr, head.method.len, head.version.ptr, head.version.len) != c.ZIG_WAF_OK)
            return false;
        for (head.headers) |field| {
            _ = c.zig_waf_transaction_add_request_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len);
        }

        _ = c.zig_waf_transaction_process_request_headers(tx);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_HEADERS);
        if (blocked(tx)) return true;

        if (body.len != 0) {
            _ = c.zig_waf_transaction_write_request_body(tx, body.ptr, body.len);
        }
        _ = c.zig_waf_transaction_process_request_body(tx);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_BODY);
        return blocked(tx);
    }

    /// Run `head` through phase 1, and inspect a spooled on-disk body path
    /// through `@inspectFile` without loading the full upload into RAM.
    pub fn inspectSpooledRequest(self: *Inspector, head: http.RequestHead, spool_path: []const u8) bool {
        const tx = self.tx orelse return false;
        if (c.zig_waf_transaction_process_uri(tx, head.target.ptr, head.target.len, head.method.ptr, head.method.len, head.version.ptr, head.version.len) != c.ZIG_WAF_OK)
            return false;
        for (head.headers) |field| {
            _ = c.zig_waf_transaction_add_request_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len);
        }
        _ = c.zig_waf_transaction_process_request_headers(tx);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_HEADERS);
        if (blocked(tx)) return true;

        // Pass the spool path into phase 2 so `@inspectFile` rules inspect the
        // file in bounded streaming chunks without buffering 50 MB in RAM.
        if (spool_path.len != 0) {
            _ = c.zig_waf_transaction_write_request_body(tx, spool_path.ptr, spool_path.len);
        }
        _ = c.zig_waf_transaction_process_request_body(tx);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_REQUEST_BODY);
        return blocked(tx);
    }

    pub fn inspectResponse(self: *Inspector, head: http.ResponseHead, body: []const u8) bool {
        const tx = self.tx orelse return false;
        for (head.headers) |field| {
            _ = c.zig_waf_transaction_add_response_header(tx, field.name.ptr, field.name.len, field.value.ptr, field.value.len);
        }
        _ = c.zig_waf_transaction_process_response_headers(tx, head.status, head.version.ptr, head.version.len);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_RESPONSE_HEADERS);
        if (blocked(tx)) return true;

        if (body.len != 0) {
            _ = c.zig_waf_transaction_write_response_body(tx, body.ptr, body.len);
        }
        _ = c.zig_waf_transaction_process_response_body(tx);
        _ = c.zig_waf_transaction_evaluate_phase(tx, c.ZIG_WAF_PHASE_RESPONSE_BODY);
        return blocked(tx);
    }
};

fn blocked(tx: ?*c.zig_waf_transaction_t) bool {
    var decision: c.zig_waf_intervention_t = std.mem.zeroes(c.zig_waf_intervention_t);
    decision.struct_size = @sizeOf(c.zig_waf_intervention_t);
    decision.abi_version = c.ZIG_WAF_ABI_VERSION;
    return c.zig_waf_transaction_intervention(tx, &decision) == c.ZIG_WAF_OK and decision.enforced != 0;
}
