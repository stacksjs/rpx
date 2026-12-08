//! Bounded request-body spooling, RFC 9112 chunked transfer decoding, and
//! streaming upload inspection for the rpx Zig dataplane (Guardian P9.11).
//!
//! Bodies up to `in_memory_cap` (128 KiB by default) stay in the caller's
//! reused stack buffer with zero heap allocations and zero filesystem I/O.
//! Bodies exceeding `in_memory_cap` spill seamlessly to temporary files in
//! `spool_dir` up to `max_body_bytes` (64 MiB default) using a fixed 64 KiB
//! working buffer, keeping dataplane RSS flat even under 100+ concurrent 50 MB
//! uploads. Clean spooled bodies forward byte-identical to the upstream, and
//! temporary files are always unlinked on `deinit`.

const std = @import("std");
const builtin = @import("builtin");
const http = @import("http");

pub const default_in_memory_cap: usize = 128 * 1024;
pub const default_max_body_bytes: u64 = 64 * 1024 * 1024;
pub const chunk_io_buf_size: usize = 64 * 1024;
const fallback_stack_io_buf_size: usize = 8 * 1024;

pub fn defaultSpoolDir() []const u8 {
    return if (builtin.os.tag == .windows) "." else "/tmp";
}

/// Standard EICAR antivirus test string (68 bytes).
pub const eicar_signature = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

pub const OverLimitPolicy = enum {
    /// Refuse requests whose body exceeds `max_body_bytes` with 413 Payload Too Large.
    reject,
    /// Opt-in per-site override: stream oversized bodies past the cap.
    stream,
};

pub const Config = struct {
    in_memory_cap: usize = default_in_memory_cap,
    max_body_bytes: u64 = default_max_body_bytes,
    spool_dir: []const u8 = defaultSpoolDir(),
    /// Optional pre-opened directory handle for `spool_dir` to avoid repeated
    /// path resolution and parent-directory symlink races on every spool file.
    spool_dir_handle: ?std.Io.Dir = null,
    over_limit_policy: OverLimitPolicy = .reject,
};

pub const Metrics = struct {
    spooled_requests: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    spooled_bytes: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    scanned_uploads: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    infected_refused: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    over_limit_refused: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    chunked_decoded: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    close_framed_refused: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),

    pub const Snapshot = struct {
        spooled_requests: u64,
        spooled_bytes: u64,
        scanned_uploads: u64,
        infected_refused: u64,
        over_limit_refused: u64,
        chunked_decoded: u64,
        close_framed_refused: u64,
    };

    pub fn snapshot(self: *const Metrics) Snapshot {
        return .{
            .spooled_requests = self.spooled_requests.load(.monotonic),
            .spooled_bytes = self.spooled_bytes.load(.monotonic),
            .scanned_uploads = self.scanned_uploads.load(.monotonic),
            .infected_refused = self.infected_refused.load(.monotonic),
            .over_limit_refused = self.over_limit_refused.load(.monotonic),
            .chunked_decoded = self.chunked_decoded.load(.monotonic),
            .close_framed_refused = self.close_framed_refused.load(.monotonic),
        };
    }
};

var spool_seq: std.atomic.Value(u64) = std.atomic.Value(u64).init(1);

pub const Framing = union(enum) {
    none,
    content_length: u64,
    chunked,
    close_delimited,
    invalid,
};

pub const max_trailer_bytes: usize = 16 * 1024;
const spool_write_buf_size: usize = 4 * 1024;

pub const Carryover = struct {
    buf: []u8,
    len: usize = 0,

    pub fn append(self: *Carryover, bytes: []const u8) bool {
        if (bytes.len == 0) return true;
        if (bytes.len > self.buf.len - self.len) return false;
        @memcpy(self.buf[self.len .. self.len + bytes.len], bytes);
        self.len += bytes.len;
        return true;
    }
};

fn parseStrictDecimalU64(raw: []const u8) ?u64 {
    if (raw.len == 0) return null;
    // Reject leading zeros on multi-digit Content-Length ("010") to prevent
    // octal vs decimal desynchronization across proxies/origins.
    if (raw.len > 1 and raw[0] == '0') return null;
    for (raw) |c| {
        if (c < '0' or c > '9') return null;
    }
    return std.fmt.parseInt(u64, raw, 10) catch null;
}

/// Classify an HTTP/1.1 request's body framing per RFC 9112.
/// Rejects ambiguous Transfer-Encoding + Content-Length combinations (smuggling),
/// duplicate Transfer-Encoding or Content-Length headers, leading-zero Content-Length,
/// HTTP/1.0 + Transfer-Encoding, unknown transfer codings, invalid Host values,
/// and HTTP/1.1 requests without a single valid Host header.
pub fn classifyFraming(head: http.RequestHead, trailing_len: usize) Framing {
    _ = trailing_len;

    var host_count: usize = 0;
    var te_count: usize = 0;
    var cl_count: usize = 0;
    var first_cl: ?u64 = null;

    for (head.headers) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "host")) {
            host_count += 1;
            if (host_count > 1) return .invalid;
            if (!http.isValidHostHeader(h.value)) return .invalid;
        } else if (std.ascii.eqlIgnoreCase(h.name, "transfer-encoding")) {
            te_count += 1;
            // Reject duplicate Transfer-Encoding headers (TE.TE smuggling).
            if (te_count > 1) return .invalid;
            const trimmed = std.mem.trim(u8, h.value, " \t");
            if (!std.ascii.eqlIgnoreCase(trimmed, "chunked")) return .invalid;
        } else if (std.ascii.eqlIgnoreCase(h.name, "content-length")) {
            cl_count += 1;
            // Reject ALL duplicate Content-Length headers (CL.CL desync).
            if (cl_count > 1) return .invalid;
            const parsed = parseStrictDecimalU64(std.mem.trim(u8, h.value, " \t")) orelse return .invalid;
            first_cl = parsed;
        }
    }

    const is_http11 = std.mem.eql(u8, head.version, "HTTP/1.1");
    // RFC 9112 §3.2: HTTP/1.1 requests MUST include exactly one valid Host header.
    if (is_http11 and host_count != 1) return .invalid;
    // RFC 9112 §6.1: Transfer-Encoding is not defined for HTTP/1.0.
    if (te_count > 0 and !is_http11) return .invalid;

    // RFC 9112 §6.3: Transfer-Encoding + Content-Length is request smuggling.
    if (te_count > 0 and cl_count > 0) return .invalid;
    if (te_count > 0) return .chunked;

    if (cl_count > 0) {
        const len = first_cl orelse return .invalid;
        if (len == 0) return .none;
        return .{ .content_length = len };
    }

    // RFC 9112 §6.3: A request without Content-Length or Transfer-Encoding has
    // a 0-length body; any trailing bytes belong to a pipelined next request.
    return .none;
}

/// Abstract byte source so `readRequestBody` works identically over live sockets,
/// TLS sessions, and deterministic in-memory unit tests.
pub const ByteSource = struct {
    context: *anyopaque,
    readFn: *const fn (context: *anyopaque, buf: []u8) usize,

    pub fn read(self: ByteSource, buf: []u8) usize {
        return self.readFn(self.context, buf);
    }
};

pub const SpooledInfo = struct {
    decoded_path_buf: [256]u8 = undefined,
    decoded_path_len: usize = 0,
    wire_path_buf: [256]u8 = undefined,
    wire_path_len: usize = 0,
    decoded_len: u64 = 0,
    wire_len: u64 = 0,
    wire_is_separate: bool = false,

    pub fn decodedPath(self: *const SpooledInfo) []const u8 {
        return self.decoded_path_buf[0..self.decoded_path_len];
    }

    pub fn wirePath(self: *const SpooledInfo) []const u8 {
        if (self.wire_is_separate) return self.wire_path_buf[0..self.wire_path_len];
        return self.decoded_path_buf[0..self.decoded_path_len];
    }
};

pub const BodyStorage = union(enum) {
    /// Small body buffered in the caller's slice (no temp file).
    in_memory: struct {
        decoded: []const u8,
        wire: []const u8,
    },
    /// Large body spooled to disk (always unlinked in `deinit`).
    spooled: SpooledInfo,
};

pub const SpooledBody = struct {
    io: std.Io,
    spool_dir: ?std.Io.Dir = null,
    storage: BodyStorage,
    was_chunked: bool = false,

    pub fn decodedLen(self: *const SpooledBody) u64 {
        return switch (self.storage) {
            .in_memory => |m| m.decoded.len,
            .spooled => |s| s.decoded_len,
        };
    }

    pub fn isSpooled(self: *const SpooledBody) bool {
        return self.storage == .spooled;
    }

    fn baseDir(self: *const SpooledBody) std.Io.Dir {
        return self.spool_dir orelse std.Io.Dir.cwd();
    }

    pub fn openDecodedFile(self: *const SpooledBody, io: std.Io) !std.Io.File {
        const s = switch (self.storage) {
            .spooled => |*info| info,
            .in_memory => return error.NotSpooled,
        };
        const file = try openRegularNoFollow(io, self.baseDir(), s.decodedPath());
        return file;
    }

    pub fn deinit(self: *SpooledBody) void {
        const dir = self.baseDir();
        switch (self.storage) {
            .in_memory => {},
            .spooled => |*s| {
                if (s.decoded_path_len > 0) {
                    dir.deleteFile(self.io, s.decodedPath()) catch {};
                    s.decoded_path_len = 0;
                }
                if (s.wire_is_separate and s.wire_path_len > 0) {
                    dir.deleteFile(self.io, s.wirePath()) catch {};
                    s.wire_path_len = 0;
                }
            },
        }
    }

    /// Stream the exact original wire body bytes into `out_writer` using a
    /// caller-provided scratch buffer (or a small 8 KiB stack buffer) so clean
    /// uploads are forwarded byte-identical with flat memory and tiny stacks.
    pub fn writeWireTo(self: *const SpooledBody, out_writer: anytype) !void {
        var stack_buf: [fallback_stack_io_buf_size]u8 = undefined;
        return self.writeWireToWithBuf(out_writer, &stack_buf);
    }

    pub fn writeWireToWithBuf(self: *const SpooledBody, out_writer: anytype, scratch: []u8) !void {
        switch (self.storage) {
            .in_memory => |m| {
                if (m.wire.len > 0) try out_writer.writeAll(m.wire);
            },
            .spooled => |*s| {
                const file = try openRegularNoFollow(self.io, self.baseDir(), s.wirePath());
                defer file.close(self.io);
                var reader = file.reader(self.io, &.{});
                while (true) {
                    var vec: [1][]u8 = .{scratch};
                    const n = reader.interface.readVec(&vec) catch |err| switch (err) {
                        error.EndOfStream => break,
                        else => return err,
                    };
                    if (n == 0) break;
                    try out_writer.writeAll(scratch[0..n]);
                }
            },
        }
    }
};

fn openRegularNoFollow(io: std.Io, dir: std.Io.Dir, sub_path: []const u8) !std.Io.File {
    const file = if (@hasField(std.Io.Dir.OpenFileOptions, "follow_symlinks"))
        try dir.openFile(io, sub_path, .{ .follow_symlinks = false })
    else
        try dir.openFile(io, sub_path, .{});
    errdefer file.close(io);
    const st = try file.stat(io);
    if (st.kind != .file) return error.NotRegularFile;
    return file;
}

pub const ReadOutcome = union(enum) {
    /// Body was completely buffered (in-memory or spooled to disk) and is ready
    /// for WAF + `@inspectFile` inspection.
    ready: SpooledBody,
    /// Body exceeded `max_body_bytes` under `.reject` policy (reply 413).
    over_limit,
    /// Body exceeded `max_body_bytes` under `.stream` override (forward transparently).
    /// When non-null, carries wire bytes already consumed from the socket (chunked
    /// over-limit) that the caller MUST forward before pumping the remaining stream.
    passthrough_stream: ?SpooledBody,
    /// Malformed chunked encoding or smuggling framing (reply 400).
    bad_request,
    /// Underlying I/O error while reading or creating spool file.
    io_error,
};

fn spoolPermissions() std.Io.File.Permissions {
    if (@hasDecl(std.Io.File.Permissions, "fromMode")) {
        return std.Io.File.Permissions.fromMode(0o600);
    }
    return .default_file;
}

fn createSpoolFile(io: std.Io, cfg: Config, tag: []const u8, path_buf: *[256]u8) !struct { file: std.Io.File, path_len: usize } {
    var rand_bytes: [16]u8 = undefined;
    io.random(&rand_bytes);
    const hex_chars = "0123456789abcdef";
    var hex_buf: [32]u8 = undefined;
    for (rand_bytes, 0..) |b, idx| {
        hex_buf[idx * 2] = hex_chars[b >> 4];
        hex_buf[idx * 2 + 1] = hex_chars[b & 0x0f];
    }
    const seq = spool_seq.fetchAdd(1, .monotonic);
    const dir = cfg.spool_dir_handle orelse std.Io.Dir.cwd();
    const path = if (cfg.spool_dir_handle != null)
        std.fmt.bufPrint(path_buf, "rpx-spool-{s}-{s}-{d}.tmp", .{ tag, hex_buf[0..], seq }) catch
            return error.NameTooLong
    else
        std.fmt.bufPrint(path_buf, "{s}/rpx-spool-{s}-{s}-{d}.tmp", .{ cfg.spool_dir, tag, hex_buf[0..], seq }) catch
            return error.NameTooLong;
    // O_CREAT | O_EXCL with 0600 prevents symlink attacks, collisions, and
    // cross-user leakage in shared temp directories like /tmp.
    const file = try dir.createFile(io, path, .{
        .exclusive = true,
        .truncate = false,
        .read = true,
        .permissions = spoolPermissions(),
    });
    return .{ .file = file, .path_len = path.len };
}

fn writeChunk(writer: *std.Io.File.Writer, bytes: []const u8) !void {
    if (bytes.len == 0) return;
    try writer.interface.writeAll(bytes);
}

/// Read, optionally decode chunked transfer encoding, and spool a request body
/// with bounded memory.
pub fn readRequestBody(
    io: std.Io,
    source: ByteSource,
    head: http.RequestHead,
    prefix_bytes: []const u8,
    in_mem_buf: []u8,
    cfg: Config,
    metrics: *Metrics,
) ReadOutcome {
    return readRequestBodyWithCarryover(io, source, head, prefix_bytes, in_mem_buf, cfg, metrics, null);
}

/// Same as `readRequestBody`, additionally preserving any unconsumed pipelined
/// bytes (bytes belonging to a subsequent keep-alive request) into `carryover`.
pub fn readRequestBodyWithCarryover(
    io: std.Io,
    source: ByteSource,
    head: http.RequestHead,
    prefix_bytes: []const u8,
    in_mem_buf: []u8,
    cfg: Config,
    metrics: *Metrics,
    carryover: ?*Carryover,
) ReadOutcome {
    const trailing = if (prefix_bytes.len > head.head_len) prefix_bytes[head.head_len..] else &[_]u8{};
    const framing = classifyFraming(head, trailing.len);

    switch (framing) {
        .none => {
            if (carryover) |co| {
                if (!co.append(trailing)) return .bad_request;
            }
            return .{ .ready = .{
                .io = io,
                .storage = .{ .in_memory = .{ .decoded = &.{}, .wire = &.{} } },
                .was_chunked = false,
            } };
        },
        .invalid => return .bad_request,
        .close_delimited => {
            _ = metrics.close_framed_refused.fetchAdd(1, .monotonic);
            return .bad_request;
        },
        .content_length => |cl| {
            if (cl > cfg.max_body_bytes) {
                if (cfg.over_limit_policy == .reject) {
                    _ = metrics.over_limit_refused.fetchAdd(1, .monotonic);
                    return .over_limit;
                }
                return .{ .passthrough_stream = null };
            }
            const cap = @min(cfg.in_memory_cap, in_mem_buf.len);
            if (cl <= cap) {
                const target: usize = @intCast(cl);
                const copy_len = @min(trailing.len, target);
                @memcpy(in_mem_buf[0..copy_len], trailing[0..copy_len]);
                if (trailing.len > target) {
                    if (carryover) |co| {
                        if (!co.append(trailing[target..])) return .bad_request;
                    }
                }
                var filled: usize = copy_len;
                while (filled < target) {
                    const n = source.read(in_mem_buf[filled..target]);
                    if (n == 0) return .bad_request; // premature EOF
                    filled += n;
                }
                return .{ .ready = .{
                    .io = io,
                    .storage = .{ .in_memory = .{
                        .decoded = in_mem_buf[0..filled],
                        .wire = in_mem_buf[0..filled],
                    } },
                    .was_chunked = false,
                } };
            }

            // Spill to temporary file using caller's in_mem_buf (or small 8 KiB
            // stack fallback) so worker stack frames stay tiny on musl/Alpine.
            const base_dir = cfg.spool_dir_handle orelse std.Io.Dir.cwd();
            var spooled_info: SpooledInfo = .{};
            const created = createSpoolFile(io, cfg, "body", &spooled_info.decoded_path_buf) catch return .io_error;
            spooled_info.decoded_path_len = created.path_len;
            var file = created.file;
            var file_write_buf: [spool_write_buf_size]u8 = undefined;
            var file_writer = file.writer(io, &file_write_buf);

            var remaining: u64 = cl;
            if (trailing.len > 0) {
                const take: usize = @intCast(@min(@as(u64, trailing.len), remaining));
                if (trailing.len > take) {
                    if (carryover) |co| {
                        if (!co.append(trailing[take..])) {
                            file.close(io);
                            base_dir.deleteFile(io, spooled_info.decodedPath()) catch {};
                            return .bad_request;
                        }
                    }
                }
                writeChunk(&file_writer, trailing[0..take]) catch {
                    file.close(io);
                    base_dir.deleteFile(io, spooled_info.decodedPath()) catch {};
                    return .io_error;
                };
                remaining -= take;
                spooled_info.decoded_len += take;
                spooled_info.wire_len += take;
            }

            var stack_io_buf: [fallback_stack_io_buf_size]u8 = undefined;
            const io_buf: []u8 = if (in_mem_buf.len >= fallback_stack_io_buf_size)
                in_mem_buf[0..@min(in_mem_buf.len, chunk_io_buf_size)]
            else
                &stack_io_buf;
            while (remaining > 0) {
                const want: usize = @intCast(@min(@as(u64, io_buf.len), remaining));
                const n = source.read(io_buf[0..want]);
                if (n == 0) {
                    // Reject truncated body rather than forwarding mismatched Content-Length.
                    file.close(io);
                    base_dir.deleteFile(io, spooled_info.decodedPath()) catch {};
                    return .bad_request;
                }
                writeChunk(&file_writer, io_buf[0..n]) catch {
                    file.close(io);
                    base_dir.deleteFile(io, spooled_info.decodedPath()) catch {};
                    return .io_error;
                };
                remaining -= n;
                spooled_info.decoded_len += n;
                spooled_info.wire_len += n;
            }
            file_writer.interface.flush() catch {
                file.close(io);
                base_dir.deleteFile(io, spooled_info.decodedPath()) catch {};
                return .io_error;
            };
            file.close(io);

            _ = metrics.spooled_requests.fetchAdd(1, .monotonic);
            _ = metrics.spooled_bytes.fetchAdd(spooled_info.decoded_len, .monotonic);
            return .{ .ready = .{
                .io = io,
                .spool_dir = cfg.spool_dir_handle,
                .storage = .{ .spooled = spooled_info },
                .was_chunked = false,
            } };
        },
        .chunked => {
            return readChunkedBody(io, source, trailing, in_mem_buf, cfg, metrics, carryover);
        },
    }
}

fn isValidChunkHex(s: []const u8) bool {
    if (s.len == 0) return false;
    for (s) |c| {
        if (!std.ascii.isHex(c)) return false;
    }
    return true;
}

/// Validate RFC 9112 §7.1.1 chunk-ext (`; ...`) has no CTLs/NUL/CR/LF.
pub fn isValidChunkExt(ext: []const u8) bool {
    for (ext) |b| {
        if (b == 0x7F or (b < 0x20 and b != '\t')) return false;
    }
    return true;
}

/// Validate an RFC 9112 §7.1.2 chunk trailer header line (`1*tchar ":" field-value`).
pub fn isValidTrailerLine(line: []const u8) bool {
    const colon = std.mem.indexOfScalar(u8, line, ':') orelse return false;
    if (colon == 0) return false;
    for (line[0..colon]) |b| {
        const ok = switch (b) {
            '0'...'9', 'A'...'Z', 'a'...'z' => true,
            '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~' => true,
            else => false,
        };
        if (!ok) return false;
    }
    for (line[colon + 1 ..]) |b| {
        if (b == 0x7F or (b < 0x20 and b != '\t')) return false;
    }
    return true;
}

/// Incrementally decode RFC 9112 chunked transfer encoding. Small bodies within
/// `in_memory_cap` stay in `in_mem_buf` (zero filesystem I/O and full WAF
/// Phase-2 body processor coverage); larger bodies spill seamlessly to temp
/// files while recording exact consumed wire bytes (never trailing pipelined
/// bytes) with bounded small stack usage (<= 16 KiB).
fn readChunkedBody(
    io: std.Io,
    source: ByteSource,
    initial: []const u8,
    in_mem_buf: []u8,
    cfg: Config,
    metrics: *Metrics,
    carryover: ?*Carryover,
) ReadOutcome {
    const base_dir = cfg.spool_dir_handle orelse std.Io.Dir.cwd();
    const mem_dec_cap = @min(cfg.in_memory_cap, in_mem_buf.len / 2);
    const mem_dec = in_mem_buf[0..mem_dec_cap];
    const mem_wire = in_mem_buf[mem_dec_cap..];
    var mem_dec_len: usize = 0;
    var mem_wire_len: usize = 0;

    var spilled = false;
    var spooled_info: SpooledInfo = .{ .wire_is_separate = true };
    var dec_file: ?std.Io.File = null;
    var wire_file: ?std.Io.File = null;
    var dec_io_buf: [spool_write_buf_size]u8 = undefined;
    var wire_io_buf: [spool_write_buf_size]u8 = undefined;
    var dec_writer: std.Io.File.Writer = undefined;
    var wire_writer: std.Io.File.Writer = undefined;

    const cleanupSpool = struct {
        fn remove(i: std.Io, dir: std.Io.Dir, df: *?std.Io.File, wf: *?std.Io.File, info: *SpooledInfo) void {
            if (df.*) |f| {
                f.close(i);
                df.* = null;
            }
            if (wf.*) |f| {
                f.close(i);
                wf.* = null;
            }
            if (info.decoded_path_len > 0) {
                dir.deleteFile(i, info.decodedPath()) catch {};
                info.decoded_path_len = 0;
            }
            if (info.wire_path_len > 0) {
                dir.deleteFile(i, info.wirePath()) catch {};
                info.wire_path_len = 0;
            }
        }
    }.remove;

    const ensureSpilled = struct {
        fn run(
            i: std.Io,
            s_cfg: Config,
            dir: std.Io.Dir,
            is_spilled: *bool,
            info: *SpooledInfo,
            df: *?std.Io.File,
            wf: *?std.Io.File,
            dw: *std.Io.File.Writer,
            ww: *std.Io.File.Writer,
            d_buf: *[spool_write_buf_size]u8,
            w_buf: *[spool_write_buf_size]u8,
            cur_dec: []const u8,
            cur_wire: []const u8,
        ) bool {
            if (is_spilled.*) return true;
            const dec_created = createSpoolFile(i, s_cfg, "cdec", &info.decoded_path_buf) catch return false;
            info.decoded_path_len = dec_created.path_len;
            const wire_created = createSpoolFile(i, s_cfg, "cwire", &info.wire_path_buf) catch {
                dec_created.file.close(i);
                dir.deleteFile(i, info.decodedPath()) catch {};
                info.decoded_path_len = 0;
                return false;
            };
            info.wire_path_len = wire_created.path_len;
            df.* = dec_created.file;
            wf.* = wire_created.file;
            dw.* = dec_created.file.writer(i, d_buf);
            ww.* = wire_created.file.writer(i, w_buf);
            writeChunk(dw, cur_dec) catch {
                cleanupSpool(i, dir, df, wf, info);
                return false;
            };
            writeChunk(ww, cur_wire) catch {
                cleanupSpool(i, dir, df, wf, info);
                return false;
            };
            is_spilled.* = true;
            return true;
        }
    }.run;

    const wire_cap: u64 = (cfg.max_body_bytes +| (cfg.max_body_bytes / 16)) +| 65536;

    // 8 KiB stack read buffer keeps total stack frame <= ~18 KiB (safe on 128 KiB musl stacks)
    // and never overflows a 16 KiB carryover buffer on pipelined chunked requests.
    var buf: [fallback_stack_io_buf_size]u8 = undefined;
    var buf_start: usize = 0;
    var buf_end: usize = 0;
    var init_off: usize = 0;

    const State = enum { size_line, chunk_data, chunk_crlf, trailers, done };
    var state: State = .size_line;
    var chunk_rem: u64 = 0;
    var line_buf: [128]u8 = undefined;
    var line_len: usize = 0;
    var crlf_seen_cr: bool = false;
    var trailer_cr: bool = false;
    var trailer_line_buf: [2048]u8 = undefined;
    var trailer_line_len: usize = 0;
    var trailer_total_len: usize = 0;

    // Helper closure for returning a lossless over-limit stream prefix.
    const finishOverLimit = struct {
        fn handle(
            i: std.Io,
            s_cfg: Config,
            dir: std.Io.Dir,
            s_metrics: *Metrics,
            is_spilled: *bool,
            info: *SpooledInfo,
            df: *?std.Io.File,
            wf: *?std.Io.File,
            dw: *std.Io.File.Writer,
            ww: *std.Io.File.Writer,
            d_buf: *[spool_write_buf_size]u8,
            w_buf: *[spool_write_buf_size]u8,
            m_dec: []const u8,
            m_wire: []u8,
            m_wire_len: *usize,
            rem_buf: []const u8,
            rem_init: []const u8,
        ) ReadOutcome {
            if (s_cfg.over_limit_policy == .reject) {
                cleanupSpool(i, dir, df, wf, info);
                _ = s_metrics.over_limit_refused.fetchAdd(1, .monotonic);
                return .over_limit;
            }
            // Losslessly preserve every wire byte already consumed from `initial` + `source`.
            if (!is_spilled.* and rem_buf.len + rem_init.len <= m_wire.len - m_wire_len.*) {
                @memcpy(m_wire[m_wire_len.* .. m_wire_len.* + rem_buf.len], rem_buf);
                m_wire_len.* += rem_buf.len;
                @memcpy(m_wire[m_wire_len.* .. m_wire_len.* + rem_init.len], rem_init);
                m_wire_len.* += rem_init.len;
                return .{ .passthrough_stream = .{
                    .io = i,
                    .spool_dir = s_cfg.spool_dir_handle,
                    .storage = .{ .in_memory = .{ .decoded = &.{}, .wire = m_wire[0..m_wire_len.*] } },
                    .was_chunked = true,
                } };
            }
            if (!ensureSpilled(i, s_cfg, dir, is_spilled, info, df, wf, dw, ww, d_buf, w_buf, m_dec, m_wire[0..m_wire_len.*])) {
                cleanupSpool(i, dir, df, wf, info);
                return .io_error;
            }
            writeChunk(ww, rem_buf) catch {
                cleanupSpool(i, dir, df, wf, info);
                return .io_error;
            };
            writeChunk(ww, rem_init) catch {
                cleanupSpool(i, dir, df, wf, info);
                return .io_error;
            };
            ww.interface.flush() catch {
                cleanupSpool(i, dir, df, wf, info);
                return .io_error;
            };
            // Decoded file is not needed for passthrough; close & delete it, keep wire file.
            if (df.*) |f| {
                f.close(i);
                df.* = null;
            }
            if (info.decoded_path_len > 0) {
                dir.deleteFile(i, info.decodedPath()) catch {};
                info.decoded_path_len = 0;
            }
            if (wf.*) |f| {
                f.close(i);
                wf.* = null;
            }
            info.wire_len +|= rem_buf.len +| rem_init.len;
            return .{ .passthrough_stream = .{
                .io = i,
                .spool_dir = s_cfg.spool_dir_handle,
                .storage = .{ .spooled = info.* },
                .was_chunked = true,
            } };
        }
    }.handle;

    while (state != .done) {
        if (buf_start == buf_end) {
            buf_start = 0;
            buf_end = 0;
            if (init_off < initial.len) {
                const take = @min(buf.len, initial.len - init_off);
                @memcpy(buf[0..take], initial[init_off .. init_off + take]);
                init_off += take;
                buf_end = take;
            } else {
                var read_cap = buf.len;
                if (carryover) |co| {
                    const co_avail = co.buf.len - co.len;
                    if (state != .chunk_data and co_avail > 0) {
                        read_cap = @min(read_cap, co_avail);
                    }
                }
                const n = source.read(buf[0..read_cap]);
                if (n == 0) {
                    cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                    return .bad_request;
                }
                buf_end = n;
            }
        }

        const step_start = buf_start;
        switch (state) {
            .size_line => {
                while (buf_start < buf_end) {
                    const b = buf[buf_start];
                    buf_start += 1;
                    if (b == '\n') {
                        // RFC 9112 §7.1: chunk-size line MUST end in CRLF, no bare CR/LF.
                        if (line_len == 0 or line_buf[line_len - 1] != '\r') {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        const raw = line_buf[0 .. line_len - 1];
                        if (std.mem.indexOfScalar(u8, raw, '\r') != null) {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        const maybe_semi = std.mem.indexOfScalar(u8, raw, ';');
                        // RFC 9112 §7.1.1: BWS is ONLY permitted before ';' (chunk-ext),
                        // never trailing after a bare chunk-size without ';'.
                        const hex_str = if (maybe_semi) |semi| blk: {
                            if (!isValidChunkExt(raw[semi..])) {
                                cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                                return .bad_request;
                            }
                            break :blk std.mem.trimEnd(u8, raw[0..semi], " \t");
                        } else raw;
                        if (!isValidChunkHex(hex_str)) {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        const sz = std.fmt.parseInt(u64, hex_str, 16) catch {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        };
                        line_len = 0;
                        if (sz == 0) {
                            state = .trailers;
                            trailer_line_len = 0;
                            trailer_cr = false;
                        } else {
                            // Overflow-safe decoded size check.
                            if (sz > cfg.max_body_bytes - spooled_info.decoded_len) {
                                return finishOverLimit(
                                    io,
                                    cfg,
                                    base_dir,
                                    metrics,
                                    &spilled,
                                    &spooled_info,
                                    &dec_file,
                                    &wire_file,
                                    &dec_writer,
                                    &wire_writer,
                                    &dec_io_buf,
                                    &wire_io_buf,
                                    mem_dec[0..mem_dec_len],
                                    mem_wire,
                                    &mem_wire_len,
                                    buf[step_start..buf_end],
                                    initial[init_off..],
                                );
                            }
                            chunk_rem = sz;
                            state = .chunk_data;
                        }
                        break;
                    }
                    if (line_len >= line_buf.len) {
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .bad_request;
                    }
                    line_buf[line_len] = b;
                    line_len += 1;
                }
            },
            .chunk_data => {
                const avail = buf_end - buf_start;
                const take: usize = @intCast(@min(@as(u64, avail), chunk_rem));
                const chunk_bytes = buf[buf_start .. buf_start + take];
                if (!spilled and take <= mem_dec.len - mem_dec_len) {
                    @memcpy(mem_dec[mem_dec_len .. mem_dec_len + take], chunk_bytes);
                    mem_dec_len += take;
                } else {
                    if (!ensureSpilled(
                        io,
                        cfg,
                        base_dir,
                        &spilled,
                        &spooled_info,
                        &dec_file,
                        &wire_file,
                        &dec_writer,
                        &wire_writer,
                        &dec_io_buf,
                        &wire_io_buf,
                        mem_dec[0..mem_dec_len],
                        mem_wire[0..mem_wire_len],
                    )) {
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .io_error;
                    }
                    writeChunk(&dec_writer, chunk_bytes) catch {
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .io_error;
                    };
                }
                buf_start += take;
                chunk_rem -= take;
                spooled_info.decoded_len += take;
                if (chunk_rem == 0) {
                    crlf_seen_cr = false;
                    state = .chunk_crlf;
                }
            },
            .chunk_crlf => {
                while (buf_start < buf_end) {
                    const b = buf[buf_start];
                    buf_start += 1;
                    if (!crlf_seen_cr) {
                        if (b != '\r') {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        crlf_seen_cr = true;
                    } else {
                        if (b != '\n') {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        crlf_seen_cr = false;
                        state = .size_line;
                        break;
                    }
                }
            },
            .trailers => {
                while (buf_start < buf_end) {
                    const b = buf[buf_start];
                    buf_start += 1;
                    trailer_total_len += 1;
                    if (trailer_total_len > max_trailer_bytes) {
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .bad_request;
                    }
                    if (trailer_cr) {
                        if (b != '\n') {
                            // Bare CR inside trailers.
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        if (trailer_line_len == 0) {
                            state = .done;
                            break;
                        }
                        // Validate trailer field-line syntax (1*tchar ':' field-value).
                        if (!isValidTrailerLine(trailer_line_buf[0..trailer_line_len])) {
                            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                            return .bad_request;
                        }
                        trailer_line_len = 0;
                        trailer_cr = false;
                        continue;
                    }
                    if (b == '\r') {
                        trailer_cr = true;
                        continue;
                    }
                    if (b == '\n' or b == 0x7F or (b < 0x20 and b != '\t')) {
                        // Bare LF or CTL/NUL in trailer section.
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .bad_request;
                    }
                    if (trailer_line_len >= trailer_line_buf.len) {
                        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                        return .bad_request;
                    }
                    trailer_line_buf[trailer_line_len] = b;
                    trailer_line_len += 1;
                }
            },
            .done => break,
        }

        // Record strictly the exact wire bytes consumed by this step (never
        // pipelined bytes past the terminating chunk trailer).
        const step_wire = buf[step_start..buf_start];
        if (step_wire.len > 0) {
            if (step_wire.len > wire_cap - spooled_info.wire_len) {
                return finishOverLimit(
                    io,
                    cfg,
                    base_dir,
                    metrics,
                    &spilled,
                    &spooled_info,
                    &dec_file,
                    &wire_file,
                    &dec_writer,
                    &wire_writer,
                    &dec_io_buf,
                    &wire_io_buf,
                    mem_dec[0..mem_dec_len],
                    mem_wire,
                    &mem_wire_len,
                    buf[step_start..buf_end],
                    initial[init_off..],
                );
            }
            if (!spilled and step_wire.len <= mem_wire.len - mem_wire_len) {
                @memcpy(mem_wire[mem_wire_len .. mem_wire_len + step_wire.len], step_wire);
                mem_wire_len += step_wire.len;
            } else {
                if (!ensureSpilled(
                    io,
                    cfg,
                    base_dir,
                    &spilled,
                    &spooled_info,
                    &dec_file,
                    &wire_file,
                    &dec_writer,
                    &wire_writer,
                    &dec_io_buf,
                    &wire_io_buf,
                    mem_dec[0..mem_dec_len],
                    mem_wire[0..mem_wire_len],
                )) {
                    cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                    return .io_error;
                }
                writeChunk(&wire_writer, step_wire) catch {
                    cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
                    return .io_error;
                };
            }
            spooled_info.wire_len += step_wire.len;
        }
    }

    // Preserve any unconsumed pipelined bytes into carryover.
    if (carryover) |co| {
        if (!co.append(buf[buf_start..buf_end]) or !co.append(initial[init_off..])) {
            cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
            return .bad_request;
        }
    }

    _ = metrics.chunked_decoded.fetchAdd(1, .monotonic);

    if (!spilled) {
        return .{ .ready = .{
            .io = io,
            .spool_dir = cfg.spool_dir_handle,
            .storage = .{ .in_memory = .{
                .decoded = mem_dec[0..mem_dec_len],
                .wire = mem_wire[0..mem_wire_len],
            } },
            .was_chunked = true,
        } };
    }

    dec_writer.interface.flush() catch {
        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
        return .io_error;
    };
    wire_writer.interface.flush() catch {
        cleanupSpool(io, base_dir, &dec_file, &wire_file, &spooled_info);
        return .io_error;
    };
    if (dec_file) |f| f.close(io);
    if (wire_file) |f| f.close(io);
    _ = metrics.spooled_requests.fetchAdd(1, .monotonic);
    _ = metrics.spooled_bytes.fetchAdd(spooled_info.decoded_len, .monotonic);
    return .{ .ready = .{
        .io = io,
        .spool_dir = cfg.spool_dir_handle,
        .storage = .{ .spooled = spooled_info },
        .was_chunked = true,
    } };
}

/// Stream-scan a regular file on disk for malware signatures (EICAR standard
/// test string) using a bounded sliding-overlap buffer, bounded by `max_bytes`
/// so special files (/dev/zero, FIFOs) can never cause an infinite loop or OOM.
pub fn scanFileForEicarBounded(io: std.Io, path: []const u8, max_bytes: u64) !bool {
    var stack_buf: [fallback_stack_io_buf_size + eicar_signature.len]u8 = undefined;
    return scanFileInDirForEicarBounded(io, std.Io.Dir.cwd(), path, max_bytes, &stack_buf);
}

pub fn scanFileInDirForEicarBounded(io: std.Io, dir: std.Io.Dir, path: []const u8, max_bytes: u64, buf: []u8) !bool {
    const file = try openRegularNoFollow(io, dir, path);
    defer file.close(io);

    const overlap: usize = eicar_signature.len - 1;
    std.debug.assert(buf.len > overlap);
    const read_cap = buf.len - overlap;
    var carry: usize = 0;
    var total_read: u64 = 0;
    var reader = file.reader(io, &.{});
    while (true) {
        var vec: [1][]u8 = .{buf[carry .. carry + read_cap]};
        const n = reader.interface.readVec(&vec) catch |err| switch (err) {
            error.EndOfStream => break,
            else => return err,
        };
        if (n == 0) break;
        total_read += n;
        if (total_read > max_bytes) return error.FileTooLarge;
        const window = buf[0 .. carry + n];
        if (std.mem.indexOf(u8, window, eicar_signature) != null) return true;
        if (window.len >= overlap) {
            std.mem.copyForwards(u8, buf[0..overlap], window[window.len - overlap ..]);
            carry = overlap;
        } else {
            carry = window.len;
        }
    }
    return false;
}

pub fn scanFileForEicar(io: std.Io, path: []const u8) !bool {
    return scanFileForEicarBounded(io, path, default_max_body_bytes);
}

/// Inspect a `SpooledBody` (in-memory or on-disk) with constant working memory.
/// Propagates filesystem errors so callers fail closed rather than silently
/// passing unscanned uploads.
pub fn scanBody(io: std.Io, body: *const SpooledBody, metrics: *Metrics) !bool {
    var stack_buf: [fallback_stack_io_buf_size + eicar_signature.len]u8 = undefined;
    return scanBodyWithBuf(io, body, metrics, &stack_buf);
}

pub fn scanBodyWithBuf(io: std.Io, body: *const SpooledBody, metrics: *Metrics, scratch: []u8) !bool {
    _ = metrics.scanned_uploads.fetchAdd(1, .monotonic);
    const infected = switch (body.storage) {
        .in_memory => |m| std.mem.indexOf(u8, m.decoded, eicar_signature) != null,
        .spooled => |*s| try scanFileInDirForEicarBounded(
            io,
            body.baseDir(),
            s.decodedPath(),
            @max(s.decoded_len, default_max_body_bytes),
            scratch,
        ),
    };
    if (infected) {
        _ = metrics.infected_refused.fetchAdd(1, .monotonic);
    }
    return infected;
}

// --- Tests ---

const SliceSource = struct {
    data: []const u8,
    pos: usize = 0,
    max_chunk: usize = 4096,

    fn read(ctx: *anyopaque, out: []u8) usize {
        const self: *SliceSource = @ptrCast(@alignCast(ctx));
        if (self.pos >= self.data.len) return 0;
        const take = @min(@min(out.len, self.max_chunk), self.data.len - self.pos);
        @memcpy(out[0..take], self.data[self.pos .. self.pos + take]);
        self.pos += take;
        return take;
    }

    fn asSource(self: *SliceSource) ByteSource {
        return .{ .context = self, .readFn = read };
    }
};

/// Streaming generator for a synthetic 50 MB chunked multipart upload (optionally
/// embedding EICAR in the middle) so the 50 MB test itself uses O(1) RAM.
const ChunkedUploadGen = struct {
    total_payload: u64,
    emitted_payload: u64 = 0,
    chunk_size: usize = 32 * 1024,
    embed_eicar: bool = false,
    eicar_emitted: bool = false,
    stage: enum { header, data, crlf, final_zero, done } = .header,
    cur_chunk_rem: usize = 0,
    hdr_buf: [32]u8 = undefined,
    hdr_pos: usize = 0,
    hdr_len: usize = 0,
    crlf_pos: usize = 0,

    fn read(ctx: *anyopaque, out: []u8) usize {
        const self: *ChunkedUploadGen = @ptrCast(@alignCast(ctx));
        var written: usize = 0;
        while (written < out.len and self.stage != .done) {
            switch (self.stage) {
                .header => {
                    if (self.hdr_len == 0) {
                        const rem = self.total_payload - self.emitted_payload;
                        if (rem == 0) {
                            self.stage = .final_zero;
                            self.hdr_pos = 0;
                            continue;
                        }
                        self.cur_chunk_rem = @intCast(@min(@as(u64, self.chunk_size), rem));
                        const s = std.fmt.bufPrint(&self.hdr_buf, "{x}\r\n", .{self.cur_chunk_rem}) catch unreachable;
                        self.hdr_len = s.len;
                        self.hdr_pos = 0;
                    }
                    const take = @min(out.len - written, self.hdr_len - self.hdr_pos);
                    @memcpy(out[written .. written + take], self.hdr_buf[self.hdr_pos .. self.hdr_pos + take]);
                    written += take;
                    self.hdr_pos += take;
                    if (self.hdr_pos == self.hdr_len) {
                        self.hdr_len = 0;
                        self.stage = .data;
                    }
                },
                .data => {
                    const take = @min(out.len - written, self.cur_chunk_rem);
                    const slice = out[written .. written + take];
                    @memset(slice, 'A');
                    if (self.embed_eicar and !self.eicar_emitted and self.emitted_payload >= self.total_payload / 2 and take >= eicar_signature.len) {
                        @memcpy(slice[0..eicar_signature.len], eicar_signature);
                        self.eicar_emitted = true;
                    }
                    written += take;
                    self.cur_chunk_rem -= take;
                    self.emitted_payload += take;
                    if (self.cur_chunk_rem == 0) {
                        self.crlf_pos = 0;
                        self.stage = .crlf;
                    }
                },
                .crlf => {
                    const crlf = "\r\n";
                    const take = @min(out.len - written, crlf.len - self.crlf_pos);
                    @memcpy(out[written .. written + take], crlf[self.crlf_pos .. self.crlf_pos + take]);
                    written += take;
                    self.crlf_pos += take;
                    if (self.crlf_pos == crlf.len) self.stage = .header;
                },
                .final_zero => {
                    const fin = "0\r\n\r\n";
                    const take = @min(out.len - written, fin.len - self.hdr_pos);
                    @memcpy(out[written .. written + take], fin[self.hdr_pos .. self.hdr_pos + take]);
                    written += take;
                    self.hdr_pos += take;
                    if (self.hdr_pos == fin.len) self.stage = .done;
                },
                .done => break,
            }
        }
        return written;
    }

    fn asSource(self: *ChunkedUploadGen) ByteSource {
        return .{ .context = self, .readFn = read };
    }
};

test "50 MB chunked multipart upload with EICAR is decoded, spooled, and refused with bounded memory" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [1024]u8 = undefined;
    var storage: [16]http.Header = undefined;
    const raw_head =
        "POST /upload HTTP/1.1\r\n" ++
        "Host: example.test\r\n" ++
        "Content-Type: multipart/form-data; boundary=BOUND\r\n" ++
        "Transfer-Encoding: chunked\r\n" ++
        "\r\n";
    const head = (try http.parse(raw_head, &storage)).?;

    var gen = ChunkedUploadGen{
        .total_payload = 50 * 1024 * 1024,
        .embed_eicar = true,
    };
    const outcome = readRequestBody(io, gen.asSource(), head, raw_head, &in_mem, .{
        .in_memory_cap = 128 * 1024,
        .max_body_bytes = 64 * 1024 * 1024,
    }, &metrics);

    switch (outcome) {
        .ready => |body_val| {
            var body = body_val;
            defer body.deinit();
            try std.testing.expect(body.isSpooled());
            try std.testing.expect(body.was_chunked);
            try std.testing.expectEqual(@as(u64, 50 * 1024 * 1024), body.decodedLen());
            try std.testing.expect(try scanBody(io, &body, &metrics));
            const snap = metrics.snapshot();
            try std.testing.expectEqual(@as(u64, 1), snap.spooled_requests);
            try std.testing.expectEqual(@as(u64, 1), snap.chunked_decoded);
            try std.testing.expectEqual(@as(u64, 1), snap.scanned_uploads);
            try std.testing.expectEqual(@as(u64, 1), snap.infected_refused);
        },
        else => return error.TestUnexpectedResult,
    }
}

test "clean spooled chunked upload is forwarded byte-identical and temp files are removed" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [64]u8 = undefined;
    var storage: [16]http.Header = undefined;
    const raw_head =
        "POST /upload HTTP/1.1\r\n" ++
        "Host: example.test\r\n" ++
        "Transfer-Encoding: chunked\r\n" ++
        "\r\n";
    const head = (try http.parse(raw_head, &storage)).?;
    const wire = "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";

    var src = SliceSource{ .data = wire, .max_chunk = 3 };
    const outcome = readRequestBody(io, src.asSource(), head, raw_head, &in_mem, .{
        .in_memory_cap = 4,
        .max_body_bytes = 1024,
    }, &metrics);

    var dec_path_copy: [256]u8 = undefined;
    var dec_path_len: usize = 0;

    switch (outcome) {
        .ready => |body_val| {
            var body = body_val;
            {
                defer body.deinit();
                const p = body.storage.spooled.decodedPath();
                @memcpy(dec_path_copy[0..p.len], p);
                dec_path_len = p.len;

                try std.testing.expectEqual(@as(u64, 11), body.decodedLen());
                try std.testing.expect(!try scanBody(io, &body, &metrics));

                var out: std.ArrayList(u8) = .empty;
                defer out.deinit(std.testing.allocator);
                const ListWriter = struct {
                    list: *std.ArrayList(u8),
                    gpa: std.mem.Allocator,
                    pub fn writeAll(self: @This(), bytes: []const u8) !void {
                        try self.list.appendSlice(self.gpa, bytes);
                    }
                };
                try body.writeWireTo(ListWriter{ .list = &out, .gpa = std.testing.allocator });
                try std.testing.expectEqualStrings(wire, out.items);
            }
            // Temp spool file must be unlinked after deinit.
            try std.testing.expectError(error.FileNotFound, std.Io.Dir.cwd().statFile(io, dec_path_copy[0..dec_path_len], .{}));
        },
        else => return error.TestUnexpectedResult,
    }
}

test "over-limit upload is refused with over_limit policy and ambiguous framing returns bad_request" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [64]u8 = undefined;
    var storage: [16]http.Header = undefined;

    // Content-Length > max_body_bytes -> over_limit (413).
    const big_head = "POST /upload HTTP/1.1\r\nHost: a\r\nContent-Length: 2048\r\n\r\n";
    const parsed_big = (try http.parse(big_head, &storage)).?;
    var empty_src = SliceSource{ .data = "" };
    const r1 = readRequestBody(io, empty_src.asSource(), parsed_big, big_head, &in_mem, .{
        .max_body_bytes = 1024,
        .over_limit_policy = .reject,
    }, &metrics);
    try std.testing.expect(r1 == .over_limit);
    try std.testing.expectEqual(@as(u64, 1), metrics.snapshot().over_limit_refused);

    // Ambiguous Transfer-Encoding + Content-Length -> bad_request.
    const smuggle = "POST /upload HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n";
    const parsed_smuggle = (try http.parse(smuggle, &storage)).?;
    const r2 = readRequestBody(io, empty_src.asSource(), parsed_smuggle, smuggle, &in_mem, .{}, &metrics);
    try std.testing.expect(r2 == .bad_request);
}

test "small chunked body stays in memory and pipelined trailing bytes are excluded from wire and saved in carryover" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [4096]u8 = undefined;
    var storage: [16]http.Header = undefined;
    const raw_head =
        "POST /api HTTP/1.1\r\n" ++
        "Host: example.test\r\n" ++
        "Transfer-Encoding: chunked\r\n" ++
        "\r\n";
    const head = (try http.parse(raw_head, &storage)).?;
    const next_req = "GET /admin HTTP/1.1\r\nHost: example.test\r\n\r\n";
    const wire = "5\r\nhello\r\n0\r\n\r\n" ++ next_req;

    var src = SliceSource{ .data = wire, .max_chunk = 128 };
    var co_buf: [256]u8 = undefined;
    var carryover = Carryover{ .buf = &co_buf };
    const outcome = readRequestBodyWithCarryover(io, src.asSource(), head, raw_head, &in_mem, .{
        .in_memory_cap = 1024,
        .max_body_bytes = 4096,
    }, &metrics, &carryover);

    switch (outcome) {
        .ready => |body_val| {
            var body = body_val;
            defer body.deinit();
            try std.testing.expect(!body.isSpooled());
            try std.testing.expect(body.was_chunked);
            try std.testing.expectEqualStrings("hello", body.storage.in_memory.decoded);
            try std.testing.expectEqualStrings("5\r\nhello\r\n0\r\n\r\n", body.storage.in_memory.wire);
            try std.testing.expectEqualStrings(next_req, carryover.buf[0..carryover.len]);
        },
        else => return error.TestUnexpectedResult,
    }
}

test "chunked integer overflow, duplicate TE, signed CL, missing Host, bare LF, and premature EOF are rejected" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [256]u8 = undefined;
    var storage: [16]http.Header = undefined;
    var empty_src = SliceSource{ .data = "" };

    // Duplicate Transfer-Encoding headers (TE.TE smuggling)
    const dup_te = "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(dup_te, &storage)).?, dup_te, &in_mem, .{}, &metrics) == .bad_request);

    // Signed Content-Length (+5)
    const signed_cl = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: +5\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(signed_cl, &storage)).?, signed_cl, &in_mem, .{}, &metrics) == .bad_request);

    // HTTP/1.1 missing Host
    const no_host = "GET / HTTP/1.1\r\nUser-Agent: x\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(no_host, &storage)).?, no_host, &in_mem, .{}, &metrics) == .bad_request);

    // Premature EOF on Content-Length body
    const cl_head = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 10\r\n\r\n";
    var short_src = SliceSource{ .data = "abc" };
    try std.testing.expect(readRequestBody(io, short_src.asSource(), (try http.parse(cl_head, &storage)).?, cl_head, &in_mem, .{}, &metrics) == .bad_request);

    // Chunked integer overflow: 0xffffffffffffffff must NOT wrap past max_body_bytes
    const chunk_head = "POST / HTTP/1.1\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n";
    const parsed_chunk = (try http.parse(chunk_head, &storage)).?;
    var overflow_src = SliceSource{ .data = "ffffffffffffffff\r\n" };
    try std.testing.expect(readRequestBody(io, overflow_src.asSource(), parsed_chunk, chunk_head, &in_mem, .{ .max_body_bytes = 1024 }, &metrics) == .over_limit);

    // Chunked bare LF / signed hex rejected
    var bare_lf_src = SliceSource{ .data = "5\nhello\r\n0\r\n\r\n" };
    try std.testing.expect(readRequestBody(io, bare_lf_src.asSource(), parsed_chunk, chunk_head, &in_mem, .{}, &metrics) == .bad_request);
    var signed_hex_src = SliceSource{ .data = "+5\r\nhello\r\n0\r\n\r\n" };
    try std.testing.expect(readRequestBody(io, signed_hex_src.asSource(), parsed_chunk, chunk_head, &in_mem, .{}, &metrics) == .bad_request);

    // HTTP/1.0 + Transfer-Encoding rejected
    const http10_te = "POST / HTTP/1.0\r\nHost: a\r\nTransfer-Encoding: chunked\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(http10_te, &storage)).?, http10_te, &in_mem, .{}, &metrics) == .bad_request);

    // Duplicate Content-Length (even identical) and leading-zero Content-Length rejected
    const dup_cl = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(dup_cl, &storage)).?, dup_cl, &in_mem, .{}, &metrics) == .bad_request);
    const zero_cl = "POST / HTTP/1.1\r\nHost: a\r\nContent-Length: 010\r\n\r\n";
    try std.testing.expect(readRequestBody(io, empty_src.asSource(), (try http.parse(zero_cl, &storage)).?, zero_cl, &in_mem, .{}, &metrics) == .bad_request);

    // Trailing BWS without ';' on chunk-size and malformed trailer line rejected
    var bws_no_semi = SliceSource{ .data = "5 \r\nhello\r\n0\r\n\r\n" };
    try std.testing.expect(readRequestBody(io, bws_no_semi.asSource(), parsed_chunk, chunk_head, &in_mem, .{}, &metrics) == .bad_request);
    var bad_trailer = SliceSource{ .data = "5\r\nhello\r\n0\r\nNotAHeader\r\n\r\n" };
    try std.testing.expect(readRequestBody(io, bad_trailer.asSource(), parsed_chunk, chunk_head, &in_mem, .{}, &metrics) == .bad_request);
}

test "scanFileForEicar refuses non-regular files like /dev/zero" {
    if (builtin.os.tag == .windows) return error.SkipZigTest;
    const io = std.testing.io;
    try std.testing.expectError(error.NotRegularFile, scanFileForEicar(io, "/dev/zero"));
}

test "chunked over-limit stream preserves already-read wire bytes losslessly" {
    const io = std.testing.io;
    var metrics: Metrics = .{};
    var in_mem: [256]u8 = undefined;
    var storage: [16]http.Header = undefined;
    const raw_head =
        "POST /big HTTP/1.1\r\n" ++
        "Host: example.test\r\n" ++
        "Transfer-Encoding: chunked\r\n" ++
        "\r\n";
    const head = (try http.parse(raw_head, &storage)).?;
    const wire = "4\r\nabcd\r\n20\r\n0123456789abcdef0123456789abcdef\r\n0\r\n\r\n";
    var src = SliceSource{ .data = wire, .max_chunk = 16 };
    const outcome = readRequestBody(io, src.asSource(), head, raw_head, &in_mem, .{
        .in_memory_cap = 128,
        .max_body_bytes = 8,
        .over_limit_policy = .stream,
    }, &metrics);
    switch (outcome) {
        .passthrough_stream => |maybe_sb| {
            var sb = maybe_sb orelse return error.TestUnexpectedResult;
            defer sb.deinit();
            var out: std.ArrayList(u8) = .empty;
            defer out.deinit(std.testing.allocator);
            const ListWriter = struct {
                list: *std.ArrayList(u8),
                gpa: std.mem.Allocator,
                pub fn writeAll(self: @This(), bytes: []const u8) !void {
                    try self.list.appendSlice(self.gpa, bytes);
                }
            };
            try sb.writeWireTo(ListWriter{ .list = &out, .gpa = std.testing.allocator });
            // Drain any remaining bytes from `src` to reconstruct the full stream.
            var rem_buf: [64]u8 = undefined;
            while (true) {
                const n = src.asSource().read(&rem_buf);
                if (n == 0) break;
                try out.appendSlice(std.testing.allocator, rem_buf[0..n]);
            }
            try std.testing.expectEqualStrings(wire, out.items);
        },
        else => return error.TestUnexpectedResult,
    }
}
