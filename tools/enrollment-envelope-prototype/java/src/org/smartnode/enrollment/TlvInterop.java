package org.smartnode.enrollment;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

public final class TlvInterop {
  private static final byte[] MAGIC = new byte[] { 'S', 'N', 'N', 'E' };
  private static final int VERSION = 1;
  private static final String DOMAIN = "SNN-VALIDATOR-ENROLLMENT";
  private static final int MAX_BYTES = 16 * 1024;

  private static byte[] hex(String s) {
    if (s == null || (s.length() & 1) != 0 || !s.matches("[0-9a-f]*")) throw new IllegalArgumentException("HEX_INVALID");
    byte[] out = new byte[s.length() / 2];
    for (int i = 0; i < out.length; i++) out[i] = (byte) Integer.parseInt(s.substring(i * 2, i * 2 + 2), 16);
    return out;
  }
  private static String hex(byte[] b) {
    StringBuilder s = new StringBuilder(b.length * 2);
    for (byte x : b) s.append(String.format("%02x", x & 255));
    return s.toString();
  }
  private static byte[] ascii(String s) { return s.getBytes(StandardCharsets.US_ASCII); }
  private static byte[] u16(int n) { return ByteBuffer.allocate(2).order(ByteOrder.BIG_ENDIAN).putShort((short)n).array(); }
  private static byte[] u64(long n) { return ByteBuffer.allocate(8).order(ByteOrder.BIG_ENDIAN).putLong(n).array(); }
  private static byte[] tlv(int tag, byte[] value) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    out.write(tag); out.writeBytes(u16(value.length)); out.writeBytes(value); return out.toByteArray();
  }
  private static byte[] concat(byte[]... values) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    for (byte[] v : values) out.writeBytes(v);
    return out.toByteArray();
  }
  private static byte[] fixture() {
    byte[] key = concat(new byte[] {1, 1}, u16(3), hex("010203"), repeated(0x33, 32));
    return concat(MAGIC, new byte[] {(byte) VERSION},
      tlv(1, ascii(DOMAIN)), tlv(2, u16(1)), tlv(3, ascii("snn-test")),
      tlv(4, ascii("testnet")), tlv(5, repeated(0x11, 32)), tlv(6, new byte[] {1}),
      tlv(7, repeated(0x22, 32)), tlv(8, u64(1)), tlv(9, ascii("fixture-v1")),
      tlv(10, new byte[] {1}), tlv(11, key), tlv(12, repeated(0x44, 16)), tlv(13, repeated(0x55, 16)));
  }
  private static byte[] repeated(int value, int count) {
    byte[] out = new byte[count]; Arrays.fill(out, (byte)value); return out;
  }

  // Strict independent parser: exact ascending tags, bounded lengths, and exact input consumption.
  private static byte[] decodeAndReencode(byte[] input) {
    if (input.length > MAX_BYTES || input.length < 5 || !Arrays.equals(Arrays.copyOf(input, 4), MAGIC) || (input[4] & 255) != VERSION)
      throw new IllegalArgumentException("TLV_FRAME_INVALID");
    int offset = 5;
    byte[][] values = new byte[13][];
    for (int expected = 1; expected <= 13; expected++) {
      if (offset + 3 > input.length) throw new IllegalArgumentException("TLV_TRUNCATED");
      int tag = input[offset] & 255;
      int len = ((input[offset + 1] & 255) << 8) | (input[offset + 2] & 255);
      if (tag != expected) throw new IllegalArgumentException("TLV_TAG_ORDER_OR_UNKNOWN");
      offset += 3;
      if (offset + len > input.length) throw new IllegalArgumentException("TLV_TRUNCATED");
      values[expected - 1] = Arrays.copyOfRange(input, offset, offset + len);
      offset += len;
    }
    if (offset != input.length) throw new IllegalArgumentException("TLV_TRAILING_BYTES");
    if (!Arrays.equals(values[0], ascii(DOMAIN)) || !Arrays.equals(values[1], u16(1)) ||
        !Arrays.equals(values[2], ascii("snn-test")) || !Arrays.equals(values[3], ascii("testnet")) ||
        !Arrays.equals(values[4], repeated(0x11, 32)) || !Arrays.equals(values[5], new byte[] {1}) ||
        !Arrays.equals(values[6], repeated(0x22, 32)) || !Arrays.equals(values[7], u64(1)) ||
        !Arrays.equals(values[8], ascii("fixture-v1")) || !Arrays.equals(values[9], new byte[] {1}) ||
        !Arrays.equals(values[10], concat(new byte[] {1, 1}, u16(3), hex("010203"), repeated(0x33, 32))) ||
        !Arrays.equals(values[11], repeated(0x44, 16)) || !Arrays.equals(values[12], repeated(0x55, 16)))
      throw new IllegalArgumentException("TLV_FIXTURE_FIELDS_INVALID");
    return concat(MAGIC, new byte[] {(byte)VERSION},
      tlv(1, values[0]), tlv(2, values[1]), tlv(3, values[2]), tlv(4, values[3]),
      tlv(5, values[4]), tlv(6, values[5]), tlv(7, values[6]), tlv(8, values[7]),
      tlv(9, values[8]), tlv(10, values[9]), tlv(11, values[10]), tlv(12, values[11]), tlv(13, values[12]));
  }
  public static void main(String[] args) {
    try {
      if (args.length == 1 && args[0].equals("encode")) {
        System.out.println(hex(fixture()));
      } else if (args.length == 2 && args[0].equals("decode")) {
        System.out.println(hex(decodeAndReencode(hex(args[1]))));
      } else {
        System.err.println("USAGE"); System.exit(2);
      }
    } catch (RuntimeException e) {
      System.err.println(e.getMessage() == null ? "TLV_INVALID" : e.getMessage());
      System.exit(1);
    }
  }
}
