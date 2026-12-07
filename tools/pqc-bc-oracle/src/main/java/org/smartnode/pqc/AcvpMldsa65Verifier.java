package org.smartnode.pqc;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Security;
import java.security.Signature;
import java.security.SignatureException;
import java.security.spec.InvalidKeySpecException;
import java.util.HexFormat;

import org.bouncycastle.jcajce.spec.ContextParameterSpec;
import org.bouncycastle.jcajce.spec.MLDSAParameterSpec;
import org.bouncycastle.jcajce.spec.MLDSAPublicKeySpec;
import org.bouncycastle.jce.provider.BouncyCastleProvider;

/**
 * Independent Bouncy Castle verification oracle for raw ML-DSA-65 ACVP keys.
 * Input is tab-separated: tcId, raw public key hex, message hex, context hex, signature hex.
 * Output is tab-separated: tcId, verification result.
 */
public final class AcvpMldsa65Verifier {
    private static final HexFormat HEX = HexFormat.of();

    private AcvpMldsa65Verifier() {}

    public static void main(String[] args) throws Exception {
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) {
            Security.addProvider(new BouncyCastleProvider());
        }

        KeyFactory keyFactory = KeyFactory.getInstance("MLDSA", BouncyCastleProvider.PROVIDER_NAME);
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                if (line.isBlank()) continue;
                String[] fields = line.split("\\t", -1);
                if (fields.length != 5) {
                    throw new IllegalArgumentException("Expected five tab-separated fields");
                }

                byte[] publicKeyBytes = HEX.parseHex(fields[1]);
                byte[] message = HEX.parseHex(fields[2]);
                byte[] context = HEX.parseHex(fields[3]);
                byte[] signatureBytes = HEX.parseHex(fields[4]);
                if (context.length > 255) {
                    throw new IllegalArgumentException("ML-DSA context exceeds 255 bytes");
                }
                if (publicKeyBytes.length != 1952) {
                    throw new IllegalArgumentException("Unexpected ML-DSA-65 public-key length");
                }

                PublicKey publicKey;
                try {
                    publicKey = keyFactory.generatePublic(
                            new MLDSAPublicKeySpec(MLDSAParameterSpec.ml_dsa_65, publicKeyBytes));
                } catch (InvalidKeySpecException e) {
                    throw new IllegalArgumentException("Bouncy Castle rejected an ACVP public key", e);
                }

                Signature verifier = Signature.getInstance("MLDSA", BouncyCastleProvider.PROVIDER_NAME);
                verifier.initVerify(publicKey);
                verifier.setParameter(new ContextParameterSpec(context));
                verifier.update(message);
                boolean valid;
                try {
                    valid = verifier.verify(signatureBytes);
                } catch (SignatureException malformedSignature) {
                    valid = false;
                }
                System.out.println(fields[0] + "\t" + valid);
            }
        }
    }
}
