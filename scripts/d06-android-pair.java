// Compile alongside d02-android-lab.java and d04-android-lab.java.
// Only for an isolated D06 run. No device commands or retained signing keys.
import java.nio.file.*;
import java.security.SecureRandom;
import java.util.*;

class D06Pair extends D04Android {
    static final String V3 = "68D09C72D9C3146F2B21D6DAA79C7D7FD8F9B545E5D016EEF68B85C4C02E79E4";

    static String manifest(Path apk) throws Exception {
        var tool = new ProcessBuilder(sdk.resolve("aapt2.exe").toString(), "dump", "xmltree",
            apk.toString(), "--file", MANIFEST).redirectErrorStream(true).start();
        String xml = new String(tool.getInputStream().readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        require(tool.waitFor() == 0, "Cannot inspect Android manifest");
        return xml;
    }

    static void checkExtraction(Path standard, Path extracted) throws Exception {
        String before = manifest(standard);
        String flag = "android:extractNativeLibs(0x010104ea)=";
        require(before.contains(flag + "false") && before.indexOf(flag) == before.lastIndexOf(flag)
            && before.replace(flag + "false", flag + "true").equals(manifest(extracted)),
            "Only extractNativeLibs may change in the emulator manifest");
    }

    public static void main(String[] args) throws Exception {
        require(args.length == 6 || args.length == 8,
            "Expected SDK build-tools, new directory, unsigned D04 rollback APK, D06 APK, pinned APK SHA-256, pinned Hermes SHA-256 and optionally the extracted-libraries variant and its SHA-256");
        sdk = Path.of(args[0]).toRealPath();
        var out = Path.of(args[1]).toAbsolutePath();
        require(!out.getParent().toRealPath().startsWith(Path.of("").toRealPath()), "Keep signing outside the checkout");
        dir = Files.createDirectory(out).toRealPath();
        var past = Files.copy(Path.of(args[2]), dir.resolve("input3.apk"));
        var fresh = Files.copy(Path.of(args[3]), dir.resolve("input4.apk"));
        require(sha(past).equals(V3) && sha(fresh).equalsIgnoreCase(args[4]), "Unexpected input APK");
        var inputs = new ArrayList<>(List.of(past, fresh));
        var oldEntries = contents(past, null);
        var newEntries = contents(fresh, null);
        String bundle = "assets/index.android.bundle";
        require(args[5].equalsIgnoreCase(newEntries.get(bundle)) &&
            !args[5].equalsIgnoreCase(oldEntries.get(bundle)), "Check D05 bundle against the verified AAB");
        checkMetadata("input3.apk", 3);
        checkMetadata("input4.apk", 4);
        if (args.length == 8) {
            var variant = Files.copy(Path.of(args[6]), dir.resolve("extracted.apk"));
            require(sha(variant).equalsIgnoreCase(args[7]), "Unexpected emulator APK");
            checkMetadata("extracted.apk", 4);
            checkExtraction(fresh, variant);
            var entries = contents(variant, null);
            require(entries.keySet().equals(newEntries.keySet()), "Unexpected variant contents");
            for (var entry : newEntries.entrySet()) {
                if (!entry.getKey().equals(MANIFEST))
                    require(entry.getValue().equals(entries.get(entry.getKey())), "Changed variant payload " + entry.getKey());
            }
            inputs.add(variant);
        }
        var password = new byte[32];
        new SecureRandom().nextBytes(password);
        String pass = HEX.formatHex(password);
        var key = dir.resolve(UUID.randomUUID() + ".p12");
        var result = new StringBuilder("D06 LAB. Installation rehearsal only. Public distribution prohibited.\n");
        try {
            run(pass, "keytool", "-genkeypair", "-keystore", key.toString(), "-storetype", "PKCS12",
                "-storepass:env", PASS, "-alias", "d06", "-keyalg", "RSA", "-keysize", "3072",
                "-sigalg", "SHA256withRSA", "-validity", "2", "-dname", "CN=ezPos D06 LAB ONLY");
            run(pass, "keytool", "-exportcert", "-keystore", key.toString(), "-storepass:env", PASS,
                "-alias", "d06", "-file", "lab.cer");
            String pin = sha(dir.resolve("lab.cer"));
            result.append("lab.cer ").append(pin).append("\n");
            for (var input : inputs) {
                int code = input.equals(past) ? 3 : 4;
                String file = input.equals(past) ? "lab-3.apk" : input.equals(fresh) ? "lab-4.apk" : "emulator-4.apk";
                run(pass, "apksigner", "sign", "--ks", key.toString(), "--ks-pass", "env:" + PASS,
                    "--ks-key-alias", "d06", "--v1-signing-enabled", "false", "--v2-signing-enabled", "true",
                    "--v3-signing-enabled", "true", "--v4-signing-enabled", "false", "--out", file,
                    input.getFileName().toString());
                apkSigner(file, pin);
                checkMetadata(file, code);
                require(contents(dir.resolve(file), null).equals(contents(input, null)),
                    "Payload changed during signing");
                result.append(file).append(" ").append(sha(dir.resolve(file))).append("\n");
            }
        } finally {
            Files.deleteIfExists(key);
        }
        Files.writeString(dir.resolve("verification.txt"), result, StandardOpenOption.CREATE_NEW);
        System.out.print(result);
    }
}
