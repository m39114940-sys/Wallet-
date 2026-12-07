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
  private static String readAscii(byte[] value, int min, int max) {
    if (value.length < min || value.length > max) throw new IllegalArgumentException("TLV_FIELD_INVALID");
    for (byte b : value) if ((b & 255) < 0x20 || (b & 255) > 0x7e) throw new IllegalArgumentException("TLV_FIELD_INVALID");
    return new String(value, StandardCharsets.US_ASCII);
  }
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
  private static byte[] repeated(int value, int count) {
    byte[] out = new byte[count]; Arrays.fill(out, (byte)value); return out;
  }
  private static byte[] fixture() {
    byte[] key = concat(new byte[] {1, 1}, u16(3), hex("010203"), repeated(0x33, 32));
    return concat(MAGIC, new byte[] {(byte) VERSION},
      tlv(1, ascii(DOMAIN)), tlv(2, u16(1)), tlv(3, ascii("snn-test")),
      tlv(4, ascii("testnet")), tlv(5, repeated(0x11, 32)), tlv(6, new byte[] {1}),
      tlv(7, repeated(0x22, 32)), tlv(8, u64(1)), tlv(9, ascii("fixture-v1")),
      tlv(10, new byte[] {1}), tlv(11, key), tlv(12, repeated(0x44, 16)), tlv(13, repeated(0x55, 16)));
  }

  // Independent schema validator; accepts any valid ENROLL envelope, not only the committed fixture.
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
    if (!DOMAIN.equals(readAscii(values[0], 1, 64)) || values[1].length != 2 ||
        ByteBuffer.wrap(values[1]).order(ByteOrder.BIG_ENDIAN).getShort() != VERSION ||
        !readAscii(values[2], 1, 128).matches("[A-Za-z0-9._:-]{1,128}") ||
        !readAscii(values[3], 1, 64).matches("[A-Za-z0-9._:-]{1,128}") ||
        values[4].length != 32 || values[5].length != 1 || values[5][0] != 1 ||
        values[6].length != 32 || values[7].length != 8 || allZero(values[7]) ||
        !readAscii(values[8], 1, 32).matches("[A-Za-z0-9._+-]{1,32}") ||
        values[9].length != 1 || (values[9][0] & 255) < 1 || (values[9][0] & 255) > 4 ||
        values[11].length < 1 || values[11].length > 64 ||
        values[12].length < 1 || values[12].length > 128)
      throw new IllegalArgumentException("TLV_FIELD_INVALID");

    int keyCount = values[9][0] & 255;
    int k = 0, previousAlgorithm = 0;
    for (int i = 0; i < keyCount; i++) {
      if (k + 4 > values[10].length) throw new IllegalArgumentException("TLV_KEY_RECORD_INVALID");
      int algorithm = values[10][k++] & 255;
      int encoding = values[10][k++] & 255;
      int keyLength = ((values[10][k] & 255) << 8) | (values[10][k + 1] & 255); k += 2;
      if (algorithm <= previousAlgorithm || algorithm != 1 || encoding != 1 || keyLength < 1 || keyLength > 4096 ||
          k + keyLength + 32 > values[10].length) throw new IllegalArgumentException("TLV_KEY_RECORD_INVALID");
      k += keyLength + 32;
      previousAlgorithm = algorithm;
    }
    if (k != values[10].length) throw new IllegalArgumentException("TLV_KEY_RECORD_INVALID");

    byte[] canonical = concat(MAGIC, new byte[] {(byte)VERSION},
      tlv(1, values[0]), tlv(2, values[1]), tlv(3, values[2]), tlv(4, values[3]),
      tlv(5, values[4]), tlv(6, values[5]), tlv(7, values[6]), tlv(8, values[7]),
      tlv(9, values[8]), tlv(10, values[9]), tlv(11, values[10]), tlv(12, values[11]), tlv(13, values[12]));
    if (!Arrays.equals(canonical, input)) throw new IllegalArgumentException("TLV_NON_CANONICAL");
    return canonical;
  }
  private static boolean allZero(byte[] value) {
    int aggregate = 0;
    for (byte b : value) aggregate |= b;
    return aggregate == 0;
  }
  public static void main(String[] args) {
    try {
      if (args.length == 1 && args[0].equals("encode")) {
        System.out.println(hex(fixture()));
      } else if (args.length >= 2 && args[0].equals("decode-batch")) {
        for (int i = 1; i < args.length; i++) {
          try {
            System.out.println("ACCEPT:" + hex(decodeAndReencode(hex(args[i]))));
          } catch (RuntimeException rejected) {
            String reason = rejected.getMessage() == null ? "TLV_INVALID" : rejected.getMessage();
            System.out.println("REJECT:" + reason.replaceAll("[\\r\\n]", "_"));
          }
        }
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
