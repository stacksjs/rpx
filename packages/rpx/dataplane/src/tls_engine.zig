//! Server-side TLS termination via zig-tls (a pure-Zig TLS 1.2/1.3 stack built
//! on std.Io). Compiled into the dataplane only when the build is configured
//! with `-Dtls`. `init` loads the certificate/key pair once; `accept` performs
//! the handshake over an accepted client socket and returns a session whose
//! `readSome`/`writeAll` move plaintext (the raw socket carries ciphertext).

const std = @import("std");
const builtin = @import("builtin");
const net = std.Io.net;
const tls = @import("tls");

pub const enabled = true;

/// The shared, immutable certificate/key pair; loaded once in `init` and read
/// concurrently by every connection's handshake.
var cert_key: ?tls.config.CertKeyPair = null;

/// Load the server certificate and private key from absolute PEM paths.
pub fn init(allocator: std.mem.Allocator, io: std.Io, cert_path: []const u8, key_path: []const u8) bool {
    const loaded = tls.config.CertKeyPair.fromFilePathAbsolute(allocator, io, cert_path, key_path) catch return false;
    cert_key = loaded;
    return true;
}

/// A terminated-TLS session over one client connection. Heap-allocated so the
/// self-referential pointers are stable: `conn` holds `&reader.interface` /
/// `&writer.interface`, and those readers hold `&input_buf` / `&output_buf`.
///
/// All access to `self.conn` (including `read`, `writeAll`, `close`, and
/// `deinit`) is serialized by `conn_mutex` because `zig-tls`'s `Connection.read`
/// can internally send TLS alerts via `self.writer` and update shared state.
/// Before acquiring `conn_mutex` for a read when no ciphertext is already
/// buffered in `self.reader`, `readSome` waits via `poll` on the raw socket so
/// concurrent `writeAll` calls in bidirectional tunnels (`pumpBoth`) never block
/// behind an idle read.
pub const Session = struct {
    allocator: std.mem.Allocator,
    raw_stream: net.Stream,
    conn_mutex: std.Io.Mutex = .init,
    send_closed: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    conn: tls.Connection,
    reader: net.Stream.Reader,
    writer: net.Stream.Writer,
    input_buf: [tls.input_buffer_len]u8,
    output_buf: [tls.output_buffer_len]u8,
    /// Stash for plaintext bytes left over when a TLS record exceeds caller's `buf`.
    plain_stash: [16 * 1024]u8 = undefined,
    plain_start: usize = 0,
    plain_end: usize = 0,

    fn waitReadable(self: *Session) bool {
        if (comptime builtin.os.tag == .windows) return true;
        var fds = [_]std.posix.pollfd{.{
            .fd = self.raw_stream.socket.handle,
            .events = std.posix.POLL.IN,
            .revents = 0,
        }};
        while (true) {
            const rc = std.posix.poll(&fds, 100) catch return false;
            if (rc > 0) return true;
            if (self.send_closed.load(.acquire)) {
                // Still poll once more in case peer sent close_notify/data,
                // otherwise continue waiting for peer FIN (half-close).
                continue;
            }
        }
    }

    /// Read up to `buf.len` plaintext bytes; 0 on clean close or error.
    pub fn readSome(self: *Session, io: std.Io, buf: []u8) usize {
        if (buf.len == 0) return 0;

        // First drain any stashed plaintext from an earlier full-record read.
        self.conn_mutex.lockUncancelable(io);
        if (self.plain_start < self.plain_end) {
            const avail = self.plain_end - self.plain_start;
            const take = @min(avail, buf.len);
            @memcpy(buf[0..take], self.plain_stash[self.plain_start .. self.plain_start + take]);
            self.plain_start += take;
            if (self.plain_start == self.plain_end) {
                self.plain_start = 0;
                self.plain_end = 0;
            }
            self.conn_mutex.unlock(io);
            return take;
        }
        const has_buffered_cipher = self.reader.interface.end > self.reader.interface.seek;
        self.conn_mutex.unlock(io);

        if (!has_buffered_cipher) {
            if (!self.waitReadable()) return 0;
        }

        self.conn_mutex.lockUncancelable(io);
        defer self.conn_mutex.unlock(io);

        // If caller passed a smaller buffer than a max TLS record, read into
        // `plain_stash` so we always drain a complete record cleanly.
        if (buf.len < self.plain_stash.len) {
            const n = self.conn.read(&self.plain_stash) catch return 0;
            if (n == 0) return 0;
            const take = @min(n, buf.len);
            @memcpy(buf[0..take], self.plain_stash[0..take]);
            if (n > take) {
                self.plain_start = take;
                self.plain_end = n;
            }
            return take;
        }
        return self.conn.read(buf) catch 0;
    }

    /// Write all of `bytes` as plaintext (encrypted onto the wire); false on
    /// error. Serialized with `readSome`, `shutdownSend`, and `deinit`.
    pub fn writeAll(self: *Session, io: std.Io, bytes: []const u8) bool {
        self.conn_mutex.lockUncancelable(io);
        defer self.conn_mutex.unlock(io);
        if (self.send_closed.load(.acquire)) return false;
        self.conn.writeAll(bytes) catch return false;
        self.writer.interface.flush() catch return false;
        return true;
    }

    /// Half-close the TLS send direction: send TLS `close_notify`, flush the
    /// encrypted alert onto the wire, and half-close the underlying TCP send
    /// side so bidirectional pumps terminate cleanly instead of deadlocking.
    pub fn shutdownSend(self: *Session, io: std.Io) void {
        self.conn_mutex.lockUncancelable(io);
        defer self.conn_mutex.unlock(io);
        if (self.send_closed.swap(true, .acq_rel)) return;
        self.conn.close() catch {};
        self.writer.interface.flush() catch {};
        self.raw_stream.shutdown(io, .send) catch {};
    }

    pub fn deinit(self: *Session, io: std.Io) void {
        self.conn_mutex.lockUncancelable(io);
        if (!self.send_closed.swap(true, .acq_rel)) {
            self.conn.close() catch {};
            self.writer.interface.flush() catch {};
        }
        if (@hasDecl(tls.Connection, "deinit")) {
            self.conn.deinit();
        }
        self.conn_mutex.unlock(io);
        self.allocator.destroy(self);
    }
};

/// Perform the server-side handshake over `stream`. Returns null when TLS is
/// unconfigured, allocation fails, or the handshake fails (caller drops the
/// connection). The returned session owns the raw stream's read/write path.
pub fn accept(allocator: std.mem.Allocator, io: std.Io, stream: net.Stream) ?*Session {
    const key = if (cert_key) |*value| value else return null;
    const self = allocator.create(Session) catch return null;
    self.allocator = allocator;
    self.raw_stream = stream;
    self.conn_mutex = .init;
    self.send_closed = std.atomic.Value(bool).init(false);
    self.plain_start = 0;
    self.plain_end = 0;
    self.reader = stream.reader(io, &self.input_buf);
    self.writer = stream.writer(io, &self.output_buf);
    self.conn = tls.server(&self.reader.interface, &self.writer.interface, .{
        .auth = key,
    }) catch {
        allocator.destroy(self);
        return null;
    };
    return self;
}
