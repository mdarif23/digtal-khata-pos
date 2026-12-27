// JDK 17 source-file mode. No device access, publishing, or system trust changes.
// java scripts/d02-android-lab.java sign <build-tools> <new-directory> <D01.apk> <D01.aab>
// java scripts/d02-android-lab.java verify <build-tools> <directory> <APK-cert-SHA256> <AAB-cert-SHA256>
import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.time.Instant;
import java.util.*;
import java.util.jar.*;
import java.util.regex.Pattern;

class AndroidLab {
    // Pin the reviewed D01 build 2. Never turn this into a general signing endpoint.
    static final String APK = "F5F4BAC7A02838035226D5702127809807F0D3DB59A5FFDD81A9E6061F618B2A";
    static final String AAB = "87DA4A1E53A8397F05E2C498C2E9BAE83252CECC21B5559BDBDFFBB44E9E8E92";
    static final HexFormat HEX = HexFormat.of().withUpperCase();
    static final String PASS = "EZPOS_D02_EPHEMERAL";
    static final String APK_OUT = "ezPos-D02-lab-arm64.apk", AAB_OUT = "ezPos-D02-lab-upload.aab";
    static Path dir, sdk;

    static void require(boolean ok, String message) {
        if (!ok) throw new SecurityException(message);
    }

    static String hash(InputStream stream) throws Exception {
        var digest = MessageDigest.getInstance("SHA-256");
        try (var in = new DigestInputStream(stream, digest)) {
            in.transferTo(OutputStream.nullOutputStream());
        }
        return HEX.formatHex(digest.digest());
    }

    static String sha(Path path) throws Exception {
        return hash(Files.newInputStream(path));
    }

    static String run(String password, String program, String... args) throws Exception {
        var command = new ArrayList<String>();
        if (program.equals("apksigner")) {
            command.add(Path.of(System.getProperty("java.home"), "bin", "java.exe").toString());
            command.addAll(List.of("-jar", sdk.resolve("lib/apksigner.jar").toString()));
        } else if (program.equals("zipalign")) {
            command.add(sdk.resolve("zipalign.exe").toString());
        } else {
            command.add(Path.of(System.getProperty("java.home"), "bin", program + ".exe").toString());
        }
        command.addAll(List.of(args));
        var builder = new ProcessBuilder(command).directory(dir.toFile()).redirectErrorStream(true);
        var env = builder.environment();
        for (var key : List.of("JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", PASS)) env.remove(key);
        env.put("TEMP", dir.toString());
        env.put("TMP", dir.toString());
        if (password != null) env.put(PASS, password);
        var process = builder.start();
        var output = new String(process.getInputStream().readAllBytes());
        if (process.waitFor() != 0) {
            throw new IOException(program + " failed" + (password == null ? "\n" + output : ""));
        }
        return output;
    }

    static String sign(boolean apk) throws Exception {
        String alias = apk ? "direct" : "upload";
        var key = dir.resolve(UUID.randomUUID() + ".p12");
        var cert = dir.resolve(alias + ".cer");
        var secret = new byte[32];
        new SecureRandom().nextBytes(secret);
        String password = HEX.formatHex(secret);
        try {
            run(password, "keytool", "-genkeypair", "-keystore", key.toString(), "-storetype", "PKCS12",
                "-storepass:env", PASS, "-alias", alias, "-keyalg", "RSA", "-keysize", "3072",
                "-sigalg", "SHA256withRSA", "-validity", "2", "-dname", "CN=ezPos D02 LAB ONLY " + alias);
            run(password, "keytool", "-exportcert", "-keystore", key.toString(), "-storepass:env", PASS,
                "-alias", alias, "-file", cert.toString());
            String pin = sha(cert);
            if (apk) {
                run(password, "apksigner", "sign", "--ks", key.toString(), "--ks-pass", "env:" + PASS,
                    "--ks-key-alias", alias, "--v1-signing-enabled", "false", "--v2-signing-enabled", "true",
                    "--v3-signing-enabled", "true", "--v4-signing-enabled", "false", "--out", APK_OUT, "input.apk");
            } else {
                run(password, "jarsigner", "-keystore", key.toString(), "-storepass:env", PASS,
                    "-sigalg", "SHA256withRSA", "-digestalg", "SHA-256", "-signedjar", AAB_OUT, "input.aab", alias);
            }
            return pin;
        } finally {
            Files.deleteIfExists(key);
        }
    }

    // Fully reading each entry enables JDK JAR signature verification. Check every
    // payload signer and compare every uncompressed byte against the unsigned input.
    static Map<String, String> contents(Path path, String expectedSigner) throws Exception {
        var entries = new TreeMap<String, String>();
        try (var archive = new JarFile(path.toFile(), expectedSigner != null)) {
            var files = archive.entries();
            while (files.hasMoreElements()) {
                var file = files.nextElement();
                var name = file.getName();
                if (file.isDirectory()) continue;
                if (expectedSigner != null && Set.of("META-INF/MANIFEST.MF", "META-INF/UPLOAD.SF",
                        "META-INF/UPLOAD.RSA").contains(name)) continue;
                var digest = hash(archive.getInputStream(file));
                require(entries.put(name, digest) == null, "Duplicate payload entry");
                if (expectedSigner != null) {
                    var signers = file.getCodeSigners();
                    require(signers != null && signers.length == 1, "Unsigned or multiple signers for " + name);
                    var cert = signers[0].getSignerCertPath().getCertificates().get(0);
                    require(expectedSigner.equals(hash(new ByteArrayInputStream(cert.getEncoded()))), "Unexpected AAB signer");
                }
            }
        }
        return entries;
    }

    static void apkSigner(String name, String pin) throws Exception {
        String result = run(null, "apksigner", "verify", "--verbose", "--print-certs", "-Werr", name);
        var signer = Pattern.compile("Signer #\\d+ certificate SHA-256 digest: ([a-fA-F0-9]{64})").matcher(result);
        require(signer.find() && signer.group(1).equalsIgnoreCase(pin) && !signer.find(), "Unexpected APK signer");
        for (String v : List.of("v2", "v3")) {
            require(result.contains("Verified using " + v + " scheme (APK Signature Scheme " + v + "): true"),
                "Missing APK " + v + " signature");
        }
    }

    static void verify(String direct, String upload) throws Exception {
        require(!direct.equals(upload), "APK and AAB must have different signers");
        var issued = new ArrayList<String>();
        for (var alias : List.of("direct", "upload")) {
            var file = dir.resolve(alias + ".cer");
            require(sha(file).equals(alias.equals("direct") ? direct : upload), "Certificate does not match pin");
            try (var input = Files.newInputStream(file)) {
                var cert = (X509Certificate) CertificateFactory.getInstance("X.509").generateCertificate(input);
                cert.checkValidity();
                issued.add(alias + " certificate expires " + cert.getNotAfter().toInstant());
            }
        }
        var apk = dir.resolve("input.apk");
        var aab = dir.resolve("input.aab");
        require(sha(apk).equals(APK) && sha(aab).equals(AAB), "Unreviewed unsigned inputs");
        apkSigner(APK_OUT, direct);
        run(null, "zipalign", "-c", "-P", "16", "4", APK_OUT);
        var originalApk = contents(apk, null);
        var originalAab = contents(aab, null);
        require(originalApk.equals(contents(dir.resolve(APK_OUT), null)), "APK payload changed");
        require(originalAab.equals(contents(dir.resolve(AAB_OUT), upload)), "AAB payload changed");
        System.out.println("APK v2/v3 and 16 KiB ZIP alignment verified, matching files " + originalApk.size());
        System.out.println("AAB upload signer verified on every payload file, matching files " + originalAab.size());
        issued.forEach(System.out::println);
    }

    static void negativeTests(String direct, String upload) throws Exception {
        try {
            apkSigner(APK_OUT, upload);
            throw new AssertionError("Accepted incorrect APK pin");
        } catch (SecurityException expected) { require(expected.getMessage().equals("Unexpected APK signer"), "APK check"); }
        try {
            contents(dir.resolve(AAB_OUT), direct);
            throw new AssertionError("Accepted incorrect AAB pin");
        } catch (SecurityException expected) { require(expected.getMessage().equals("Unexpected AAB signer"), "AAB check"); }
        try {
            contents(dir.resolve("input.aab"), upload);
            throw new AssertionError("Accepted unsigned AAB");
        } catch (SecurityException expected) { require(expected.getMessage().startsWith("Unsigned"), "Unsigned AAB check"); }
        try {
            apkSigner("input.apk", direct);
            throw new AssertionError("Accepted unsigned APK");
        } catch (IOException expected) { require(expected.getMessage().contains("DOES NOT VERIFY"), "Unsigned APK check"); }
        System.out.println("Rejected both unsigned inputs and both cross-channel signer pins");
    }

    public static void main(String[] args) throws Exception {
        require(args.length == 5, "Expected mode, build-tools, directory and two inputs or certificate pins");
        sdk = Path.of(args[1]).toRealPath();
        var target = Path.of(args[2]).toAbsolutePath();
        if (args[0].equals("verify")) {
            dir = target.toRealPath();
            verify(args[3], args[4]);
            return;
        }
        require(args[0].equals("sign"), "Unknown mode");
        require(!target.getParent().toRealPath().startsWith(Path.of("").toRealPath()), "Use a new external lab directory");
        dir = Files.createDirectory(target).toRealPath();
        var apk = Files.copy(Path.of(args[3]), dir.resolve("input.apk"));
        var aab = Files.copy(Path.of(args[4]), dir.resolve("input.aab"));
        require(sha(apk).equals(APK) && sha(aab).equals(AAB), "Unreviewed D01 input");
        run(null, "zipalign", "-c", "-P", "16", "4", "input.apk");
        String direct = sign(true);
        String upload = sign(false);
        verify(direct, upload);
        negativeTests(direct, upload);
        require(sha(Path.of(args[3])).equals(APK) && sha(Path.of(args[4])).equals(AAB), "D01 originals changed");
        String report = String.join("\n", "D02 disposable lab signatures only. No publication.", Instant.now().toString(),
            "direct.cer " + direct, "upload.cer " + upload, "input.apk " + APK, "input.aab " + AAB,
            APK_OUT + " " + sha(dir.resolve(APK_OUT)), AAB_OUT + " " + sha(dir.resolve(AAB_OUT))) + "\n";
        Files.writeString(dir.resolve("sha256.txt"), report, StandardOpenOption.CREATE_NEW);
        System.out.print(report);
    }
}
