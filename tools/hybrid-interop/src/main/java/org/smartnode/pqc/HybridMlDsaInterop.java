package org.smartnode.pqc;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.security.Security;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.HexFormat;

import org.bouncycastle.jcajce.spec.ContextParameterSpec;
import org.bouncycastle.jcajce.spec.MLDSAParameterSpec;
import org.bouncycastle.jce.provider.BouncyCastleProvider;

/**
 * Test-only bidirectional ML-DSA-65 interoperability helper.
 *
 * generate <message-hex> <context-hex> prints SPKI public-key hex and signature hex.
 * verify reads tab-separated SPKI hex, message hex, context hex, signature hex;
 * it prints true or false. Never use generated keys outside tests.
 */
public final class HybridMlDsaInterop {
    private static final HexFormat HEX = HexFormat.of();

    private HybridMlDsaInterop() {}

    public static void main(String[] args) throws Exception {
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
            Security.addProvider(new BouncyCastleProvider());
        }
        if (args.length == 3 && "generate".equals(args[0])) {
            generate(HEX.parseHex(args[1]), HEX.parseHex(args[2]));
            return;
        }
        if (args.length == 1 && "verify".equals(args[0])) {
            verifyInput();
            return;
        }
        throw new IllegalArgumentException("Expected generate <messageHex> <contextHex> or verify");
    }

    private static void generate(byte[] message, byte[] context) throws Exception {
        if (context.length > 255) throw new IllegalArgumentException("Context exceeds 255 bytes");
        KeyPairGenerator generator = KeyPairGenerator.getInstance("MLDSA", "BC");
        generator.initialize(MLDSAParameterSpec.ml_dsa_65, new SecureRandom());
        KeyPair pair = generator.generateKeyPair();

        Signature signer = Signature.getInstance("MLDSA", "BC");
        signer.initSign(pair.getPrivate(), new SecureRandom());
        signer.setParameter(new ContextParameterSpec(context));
        signer.update(message);
        byte[] signature = signer.sign();

        System.out.println(HEX.formatHex(pair.getPublic().getEncoded()) + "\t" +
                HEX.formatHex(signature));
    }

    private static void verifyInput() throws Exception {
        KeyFactory keyFactory = KeyFactory.getInstance("MLDSA", "BC");
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                String[] fields = line.split("\\t", -1);
                if (fields.length != 4) throw new IllegalArgumentException("Expected four fields");
                byte[] publicKeyDer = HEX.parseHex(fields[0]);
                byte[] message = HEX.parseHex(fields[1]);
                byte[] context = HEX.parseHex(fields[2]);
                byte[] signatureBytes = HEX.parseHex(fields[3]);
                if (context.length > 255) throw new IllegalArgumentException("Context exceeds 255 bytes");

                Signature verifier = Signature.getInstance("MLDSA", "BC");
                verifier.initVerify(keyFactory.generatePublic(new X509EncodedKeySpec(publicKeyDer)));
                verifier.setParameter(new ContextParameterSpec(context));
                verifier.update(message);
                boolean valid;
                try {
                    valid = verifier.verify(signatureBytes);
                } catch (java.security.SignatureException malformed) {
                    valid = false;
                }
                System.out.println(valid);
            }
        }
    }
}
