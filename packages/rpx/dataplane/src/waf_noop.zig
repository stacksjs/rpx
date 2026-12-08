//! The no-WAF stand-in used when the build is not configured with `-Dwaf`.
//! Same interface as `waf_engine.zig`, but every call is a no-op so the
//! dataplane is a plain proxy with zero zig-waf dependency.

const std = @import("std");
const http = @import("http");
const body_spool = @import("body_spool");

pub const Decision = struct {
    blocked: bool = false,
    status: u16 = 403,
    drop: bool = false,
};

pub fn init(_: std.Io, _: []const u8, _: []const u8, _: []const u8, _: u64, _: []const u8, _: u16) bool {
    return false;
}

pub fn deinit() void {}

/// Mirror of `waf_engine.Inspector` with inert methods.
pub const Inspector = struct {
    pub fn begin(_: []const u8, _: u16) Inspector {
        return .{};
    }

    pub fn deinit(_: *Inspector) void {}

    pub fn inspectRequest(_: *Inspector, _: http.RequestHead, _: []const u8) Decision {
        return .{};
    }

    pub fn inspectSpooledRequest(_: *Inspector, _: std.Io, _: http.RequestHead, _: *const body_spool.SpooledBody) Decision {
        return .{};
    }

    pub fn inspectResponse(_: *Inspector, _: http.ResponseHead, _: []const u8) Decision {
        return .{};
    }
};
