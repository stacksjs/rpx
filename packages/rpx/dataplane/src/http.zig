//! Minimal, allocation-free HTTP/1.1 request-head parsing.
//!
//! The dataplane is a byte pump, but to route by host, add `X-Forwarded-*`, and
//! run requests through a WAF it must understand the request head. `parse`
//! reads the request line and headers out of a byte buffer, borrowing every
//! slice from the input (no copies) and writing header pointers into a
//! caller-provided array (no allocation). It returns `null` when the head is
//! not yet complete, so a reader can call it again after buffering more bytes.

const std = @import("std");

pub const Header = struct {
    name: []const u8,
    value: []const u8,
};

pub const Error = error{ Malformed, TooManyHeaders };

pub const RequestHead = struct {
    method: []const u8,
    target: []const u8,
    version: []const u8,
    /// Borrowed from the caller's storage; valid as long as the input buffer is.
    headers: []const Header,
    /// Total byte length of the head, through the terminating CRLF CRLF. The
    /// request body (if any) begins at `input[head_len..]`.
    head_len: usize,

    /// First header value matching `name` case-insensitively, or null.
    pub fn header(self: RequestHead, name: []const u8) ?[]const u8 {
        for (self.headers) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, name)) return h.value;
        }
        return null;
    }
};

fn isTchar(b: u8) bool {
    return switch (b) {
        '0'...'9', 'A'...'Z', 'a'...'z' => true,
        '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~' => true,
        else => false,
    };
}

fn isToken(s: []const u8) bool {
    if (s.len == 0) return false;
    for (s) |b| {
        if (!isTchar(b)) return false;
    }
    return true;
}

fn isValidTarget(method: []const u8, s: []const u8) bool {
    if (s.len == 0) return false;
    // Reverse proxy: reject CONNECT tunnels completely.
    if (std.ascii.eqlIgnoreCase(method, "CONNECT")) return false;
    for (s) |b| {
        // Visible ASCII only (RFC 9110/9112): rejects spaces, CTLs, NUL, bare CR/LF.
        if (b < 0x21 or b > 0x7E) return false;
    }
    // RFC 9112 §3.2: reverse proxy accepts origin-form ("/...") or
    // asterisk-form ("*") strictly for OPTIONS. Rejects absolute-form
    // ("http://...") and authority-form ("host:port") that cause Host/target desync.
    if (std.mem.eql(u8, s, "*")) {
        return std.ascii.eqlIgnoreCase(method, "OPTIONS");
    }
    return s[0] == '/';
}

/// Strictly validate an RFC 9110 §7.2 Host header value:
/// `uri-host [ ":" port ]` — rejects empty values, whitespace, userinfo (`@`),
/// path/query/fragment delimiters (`/`, `\`, `?`, `#`), commas, and invalid ports.
pub fn isValidHostHeader(value: []const u8) bool {
    if (value.len == 0) return false;
    var host_part: []const u8 = value;
    var port_part: ?[]const u8 = null;

    if (value[0] == '[') {
        const close_bracket = std.mem.indexOfScalar(u8, value, ']') orelse return false;
        const inner = value[1..close_bracket];
        if (inner.len == 0) return false;
        for (inner) |b| {
            const ok = std.ascii.isHex(b) or b == ':' or b == '.';
            if (!ok) return false;
        }
        if (close_bracket + 1 < value.len) {
            if (value[close_bracket + 1] != ':') return false;
            port_part = value[close_bracket + 2 ..];
        }
        host_part = inner;
    } else {
        if (std.mem.indexOfScalar(u8, value, ':')) |colon| {
            // Multiple colons outside [...] is invalid.
            if (std.mem.indexOfScalarPos(u8, value, colon + 1, ':') != null) return false;
            host_part = value[0..colon];
            port_part = value[colon + 1 ..];
        }
        if (host_part.len == 0) return false;
        for (host_part) |b| {
            const ok = std.ascii.isAlphanumeric(b) or b == '.' or b == '-' or b == '_';
            if (!ok) return false;
        }
    }

    if (port_part) |p| {
        if (p.len == 0 or p.len > 5) return false;
        if (p.len > 1 and p[0] == '0') return false;
        for (p) |b| {
            if (b < '0' or b > '9') return false;
        }
        const port_num = std.fmt.parseInt(u16, p, 10) catch return false;
        if (port_num == 0) return false;
    }
    return true;
}

fn isValidVersion(s: []const u8) bool {
    return std.mem.eql(u8, s, "HTTP/1.1") or std.mem.eql(u8, s, "HTTP/1.0");
}

fn isValidFieldValue(s: []const u8) bool {
    for (s) |b| {
        // Reject NUL, bare CR/LF, and ASCII CTLs other than HTAB (0x09) and SP (0x20).
        if (b == 0x7F or (b < 0x20 and b != '\t')) return false;
    }
    return true;
}

fn hasBareCrOrLf(line: []const u8) bool {
    return std.mem.indexOfAny(u8, line, "\r\n") != null;
}

/// Parse an HTTP/1.1 request head from `input`, storing headers in `storage`.
/// Returns null if the head is incomplete (caller should read more and retry),
/// or an error if it is malformed.
pub fn parse(input: []const u8, storage: []Header) Error!?RequestHead {
    const marker = std.mem.indexOf(u8, input, "\r\n\r\n") orelse return null;
    const head_len = marker + 4;
    const head = input[0..marker];

    var lines = std.mem.splitSequence(u8, head, "\r\n");
    const request_line = lines.next() orelse return error.Malformed;
    if (hasBareCrOrLf(request_line)) return error.Malformed;

    // request-line: METHOD SP request-target SP HTTP-version
    var tokens = std.mem.splitScalar(u8, request_line, ' ');
    const method = tokens.next() orelse return error.Malformed;
    const target = tokens.next() orelse return error.Malformed;
    const version = tokens.next() orelse return error.Malformed;
    if (tokens.next() != null) return error.Malformed; // spurious extra token
    if (!isToken(method)) return error.Malformed;
    if (!isValidTarget(method, target)) return error.Malformed;
    if (!isValidVersion(version)) return error.Malformed;

    var count: usize = 0;
    while (lines.next()) |line| {
        if (line.len == 0) return error.Malformed; // reject empty lines inside header block
        if (hasBareCrOrLf(line)) return error.Malformed;
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse return error.Malformed;
        const name = line[0..colon];
        // Strict RFC 9110 1*tchar: rejects empty names, whitespace before ':', and obs-fold.
        if (!isToken(name)) return error.Malformed;
        const raw_value = line[colon + 1 ..];
        if (!isValidFieldValue(raw_value)) return error.Malformed;
        if (count == storage.len) return error.TooManyHeaders;
        storage[count] = .{
            .name = name,
            // Trim optional whitespace around the field value (RFC 9110 OWS).
            .value = std.mem.trim(u8, raw_value, " \t"),
        };
        count += 1;
    }

    return .{
        .method = method,
        .target = target,
        .version = version,
        .headers = storage[0..count],
        .head_len = head_len,
    };
}

pub const ResponseHead = struct {
    version: []const u8,
    status: u16,
    /// Reason phrase (may be empty); borrowed from the input.
    reason: []const u8,
    /// Borrowed from the caller's storage; valid as long as the input buffer is.
    headers: []const Header,
    /// Byte length of the head through the terminating CRLF CRLF; the response
    /// body (if any) begins at `input[head_len..]`.
    head_len: usize,

    /// First header value matching `name` case-insensitively, or null.
    pub fn header(self: ResponseHead, name: []const u8) ?[]const u8 {
        for (self.headers) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, name)) return h.value;
        }
        return null;
    }
};

/// Parse an HTTP/1.1 response head from `input`, storing headers in `storage`.
/// Returns null if the head is incomplete, or an error if it is malformed. Used
/// to run the origin's response through the WAF's response phases before it is
/// forwarded to the client.
pub fn parseResponse(input: []const u8, storage: []Header) Error!?ResponseHead {
    const marker = std.mem.indexOf(u8, input, "\r\n\r\n") orelse return null;
    const head_len = marker + 4;
    const head = input[0..marker];

    var lines = std.mem.splitSequence(u8, head, "\r\n");
    const status_line = lines.next() orelse return error.Malformed;
    if (hasBareCrOrLf(status_line)) return error.Malformed;

    // status-line: HTTP-version SP status-code [SP reason-phrase]
    var tokens = std.mem.splitScalar(u8, status_line, ' ');
    const version = tokens.next() orelse return error.Malformed;
    const code = tokens.next() orelse return error.Malformed;
    const reason = tokens.rest(); // remainder, may be empty or contain spaces
    if (!isValidVersion(version)) return error.Malformed;
    if (code.len != 3) return error.Malformed;
    for (code) |ch| {
        if (ch < '0' or ch > '9') return error.Malformed;
    }
    const status = std.fmt.parseInt(u16, code, 10) catch return error.Malformed;
    if (status < 100 or status > 599) return error.Malformed;
    if (!isValidFieldValue(reason)) return error.Malformed;

    var count: usize = 0;
    while (lines.next()) |line| {
        if (line.len == 0) return error.Malformed;
        if (hasBareCrOrLf(line)) return error.Malformed;
        const colon = std.mem.indexOfScalar(u8, line, ':') orelse return error.Malformed;
        const name = line[0..colon];
        if (!isToken(name)) return error.Malformed;
        const raw_value = line[colon + 1 ..];
        if (!isValidFieldValue(raw_value)) return error.Malformed;
        if (count == storage.len) return error.TooManyHeaders;
        storage[count] = .{
            .name = name,
            .value = std.mem.trim(u8, raw_value, " \t"),
        };
        count += 1;
    }

    return .{
        .version = version,
        .status = status,
        .reason = reason,
        .headers = storage[0..count],
        .head_len = head_len,
    };
}

// ---- tests --------------------------------------------------------------

test "parses a well-formed request head" {
    var storage: [16]Header = undefined;
    const input =
        "GET /path?q=1 HTTP/1.1\r\n" ++
        "Host: example.com\r\n" ++
        "User-Agent:  curl/8  \r\n" ++
        "\r\n" ++
        "body-bytes";
    const head = (try parse(input, &storage)).?;
    try std.testing.expectEqualStrings("GET", head.method);
    try std.testing.expectEqualStrings("/path?q=1", head.target);
    try std.testing.expectEqualStrings("HTTP/1.1", head.version);
    try std.testing.expectEqual(@as(usize, 2), head.headers.len);
    try std.testing.expectEqualStrings("example.com", head.header("host").?);
    // Field value OWS is trimmed on both sides.
    try std.testing.expectEqualStrings("curl/8", head.header("User-Agent").?);
    // head_len points just past the blank line; the body follows.
    try std.testing.expectEqualStrings("body-bytes", input[head.head_len..]);
}

test "an incomplete head returns null" {
    var storage: [8]Header = undefined;
    try std.testing.expect((try parse("GET / HTTP/1.1\r\nHost: x\r\n", &storage)) == null);
    try std.testing.expect((try parse("GET / HTTP/1.1\r\n", &storage)) == null);
    try std.testing.expect((try parse("", &storage)) == null);
}

test "malformed request lines are rejected" {
    var storage: [8]Header = undefined;
    try std.testing.expectError(error.Malformed, parse("GET /only-two-parts\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / FTP/1.1\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nbad-header-no-colon\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\n: empty-name\r\n\r\n", &storage));
}

test "too many headers overflow the storage" {
    var storage: [1]Header = undefined;
    try std.testing.expectError(error.TooManyHeaders, parse("GET / HTTP/1.1\r\nA: 1\r\nB: 2\r\n\r\n", &storage));
}

test "a request with no headers parses" {
    var storage: [4]Header = undefined;
    const head = (try parse("DELETE /x HTTP/1.0\r\n\r\n", &storage)).?;
    try std.testing.expectEqualStrings("DELETE", head.method);
    try std.testing.expectEqual(@as(usize, 0), head.headers.len);
}

test "random bytes never crash the parser and yield only borrowed slices" {
    var prng = std.Random.DefaultPrng.init(0x4777_9A55_3F1C);
    const random = prng.random();
    var buffer: [512]u8 = undefined;
    var storage: [64]Header = undefined;
    var iteration: usize = 0;
    while (iteration < 5000) : (iteration += 1) {
        const len = random.uintLessThan(usize, buffer.len + 1);
        for (buffer[0..len]) |*byte| {
            // Bias toward request-line and header-framing bytes.
            byte.* = switch (random.uintLessThan(u8, 10)) {
                0 => ' ',
                1 => ':',
                2 => '\r',
                3 => '\n',
                4 => '/',
                5 => 'G',
                6 => 'H',
                7 => 'T',
                else => random.int(u8),
            };
        }
        // The response parser must be just as crash-proof over the same bytes.
        if (parseResponse(buffer[0..len], &storage) catch null) |response| {
            try std.testing.expect(response.head_len <= len);
            try std.testing.expect(withinBuffer(response.version, buffer[0..len]));
            try std.testing.expect(withinBuffer(response.reason, buffer[0..len]));
            for (response.headers) |field| {
                try std.testing.expect(withinBuffer(field.name, buffer[0..len]));
                try std.testing.expect(withinBuffer(field.value, buffer[0..len]));
            }
        }
        const result = parse(buffer[0..len], &storage) catch continue;
        const head = result orelse continue;
        // Every returned slice must point inside the input buffer, and the head
        // length must be within it.
        try std.testing.expect(head.head_len <= len);
        for (head.headers) |field| {
            try std.testing.expect(withinBuffer(field.name, buffer[0..len]));
            try std.testing.expect(withinBuffer(field.value, buffer[0..len]));
        }
        try std.testing.expect(withinBuffer(head.method, buffer[0..len]));
        try std.testing.expect(withinBuffer(head.target, buffer[0..len]));
    }
}

test "parses a well-formed response head" {
    var storage: [16]Header = undefined;
    const input =
        "HTTP/1.1 200 OK\r\n" ++
        "Content-Type: text/html\r\n" ++
        "Content-Length: 5\r\n" ++
        "\r\n" ++
        "hello";
    const head = (try parseResponse(input, &storage)).?;
    try std.testing.expectEqualStrings("HTTP/1.1", head.version);
    try std.testing.expectEqual(@as(u16, 200), head.status);
    try std.testing.expectEqualStrings("OK", head.reason);
    try std.testing.expectEqual(@as(usize, 2), head.headers.len);
    try std.testing.expectEqualStrings("text/html", head.header("content-type").?);
    try std.testing.expectEqualStrings("hello", input[head.head_len..]);
}

test "response head: incomplete, malformed, and multi-word reason" {
    var storage: [8]Header = undefined;
    try std.testing.expect((try parseResponse("HTTP/1.1 200 OK\r\n", &storage)) == null);
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/1.1 xxx OK\r\n\r\n", &storage)); // non-numeric code
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/1.1 99 OK\r\n\r\n", &storage)); // code not 3 digits
    try std.testing.expectError(error.Malformed, parseResponse("FTP/1.1 200 OK\r\n\r\n", &storage)); // bad version
    // A multi-word reason phrase is preserved verbatim.
    const head = (try parseResponse("HTTP/1.1 404 Not Found\r\n\r\n", &storage)).?;
    try std.testing.expectEqual(@as(u16, 404), head.status);
    try std.testing.expectEqualStrings("Not Found", head.reason);
}

test "strict RFC 9110/9112 smuggling defenses reject bare CR/LF, obs-fold, whitespace before colon, CTLs, and bad versions" {
    var storage: [8]Header = undefined;
    // Bare LF / bare CR inside header value or request line
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nHost: a\nTransfer-Encoding: chunked\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nHost: a\rX-Evil: 1\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET /a\nb HTTP/1.1\r\nHost: a\r\n\r\n", &storage));
    // Whitespace before colon (RFC 9112 §5.1)
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nTransfer-Encoding : chunked\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\n Host: a\r\n\r\n", &storage));
    // Obs-fold continuation line
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nHost: a\r\n b\r\n\r\n", &storage));
    // NUL byte / CTLs in target or header value
    try std.testing.expectError(error.Malformed, parse("GET /\x00admin HTTP/1.1\r\nHost: a\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nHost: a\x00b\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.1\r\nHost: a\x7fb\r\n\r\n", &storage));
    // Invalid HTTP versions
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/9.9\r\nHost: a\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/1.11\r\nHost: a\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET / HTTP/\r\nHost: a\r\n\r\n", &storage));
    // Non-tchar method
    try std.testing.expectError(error.Malformed, parse("GET/1 / HTTP/1.1\r\nHost: a\r\n\r\n", &storage));
    // Signed or malformed response status code / bare LF in response
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/1.1 +20 OK\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/2.0 200 OK\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/1.1 200 OK\r\nX-A: 1\nX-B: 2\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parseResponse("HTTP/1.1 200 OK\r\nBad Name: 1\r\n\r\n", &storage));
    // CONNECT, absolute-form, and non-OPTIONS asterisk-form are rejected; OPTIONS * is allowed.
    try std.testing.expectError(error.Malformed, parse("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET http://evil.com/path HTTP/1.1\r\nHost: good.com\r\n\r\n", &storage));
    try std.testing.expectError(error.Malformed, parse("GET * HTTP/1.1\r\nHost: a\r\n\r\n", &storage));
    const opt_star = (try parse("OPTIONS * HTTP/1.1\r\nHost: example.com\r\n\r\n", &storage)).?;
    try std.testing.expectEqualStrings("*", opt_star.target);

    // Host header validation
    try std.testing.expect(isValidHostHeader("example.com"));
    try std.testing.expect(isValidHostHeader("example.com:8443"));
    try std.testing.expect(isValidHostHeader("[::1]:443"));
    try std.testing.expect(!isValidHostHeader(""));
    try std.testing.expect(!isValidHostHeader("user@example.com"));
    try std.testing.expect(!isValidHostHeader("example.com/path"));
    try std.testing.expect(!isValidHostHeader("a.com, b.com"));
    try std.testing.expect(!isValidHostHeader("example.com:0"));
    try std.testing.expect(!isValidHostHeader("example.com:080"));
    try std.testing.expect(!isValidHostHeader("example.com:99999"));
}

fn withinBuffer(slice: []const u8, buffer: []const u8) bool {
    if (slice.len == 0) return true;
    const start = @intFromPtr(slice.ptr);
    const base = @intFromPtr(buffer.ptr);
    return start >= base and start + slice.len <= base + buffer.len;
}
