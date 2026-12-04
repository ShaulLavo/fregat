const std = @import("std");

pub inline fn equal(comptime count: usize, first: *const [count]f32, second: *const [count]f32) bool {
    // Upload ranges compare representations, including NaN payloads and signed zero.
    const left: @Vector(count, u32) = @bitCast(first.*);
    const right: @Vector(count, u32) = @bitCast(second.*);
    return @reduce(.And, left == right);
}

test "record equality preserves every bit in the cell and glyph layouts" {
    inline for (.{ 16, 24 }) |count| {
        var first: [count]u32 = @splat(0);
        var second = first;
        try std.testing.expect(equal(count, @ptrCast(&first), @ptrCast(&second)));
        for (0..count) |lane| {
            for (0..32) |bit| {
                second[lane] = @as(u32, 1) << @intCast(bit);
                try std.testing.expect(!equal(count, @ptrCast(&first), @ptrCast(&second)));
                second[lane] = 0;
            }
        }
        first[0] = 0x7fc01234;
        second = first;
        try std.testing.expect(equal(count, @ptrCast(&first), @ptrCast(&second)));
        second[0] ^= 1;
        try std.testing.expect(!equal(count, @ptrCast(&first), @ptrCast(&second)));
    }
}

test "record equality agrees with byte equality on arbitrary initialized records" {
    var random = std.Random.DefaultPrng.init(0x3a1700);
    inline for (.{ 16, 24 }) |count| {
        for (0..1000) |iteration| {
            var first: [count]u32 = undefined;
            random.random().bytes(std.mem.asBytes(&first));
            var second = first;
            if (iteration % 2 == 0) second[iteration % count] ^= 0x80000001;
            const expected = std.mem.eql(u8, std.mem.asBytes(&first), std.mem.asBytes(&second));
            try std.testing.expectEqual(expected, equal(count, @ptrCast(&first), @ptrCast(&second)));
        }
    }
}
