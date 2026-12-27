// Isolated D06.4 ARM64 fixtures for an attended Android test. No device APIs.
// Compile with d02-android-lab.java, d04-android-lab.java and d06-android-pair.java.
import java.io.*;
import java.nio.file.*;
import java.security.SecureRandom;
import java.util.*;
import java.util.zip.*;
import static java.nio.charset.StandardCharsets.*;

class D06Handset extends D06Pair {
    static final String V4 = "866919EAA4367BBFBE1DDAA3BF46FD45C5A199CAAC722259670D87E0056249DD";
    static final String ORIGINAL = "com.ezpos.mobile.pilot.d01";
    static final String ID = "com.ezpos.mobile.pilot.d64";
    static final String RES = "resources.arsc";

    static void replace(byte[] data, int at, byte[] old, byte[] next) {
        require(old.length == next.length && Arrays.equals(data, at, at + old.length, old, 0, old.length),
            "Unexpected pinned resource layout");
        System.arraycopy(next, 0, data, at, next.length);
    }

    // Both inputs are our exact unsigned D01 lab packages. Change only the
    // package identity, authorities, private permission, label and rollback code.
    // Keep the DEX class names and the standard ARM64 loading behavior.
    static Map<String,String> build(Path src, int code) throws Exception {
        boolean candidate = code == 4;
        String stem = "stage" + code;
        Map<String,String> expected = contents(src, null);
        try (var in = new ZipFile(src.toFile());
             var out = new ZipOutputStream(Files.newOutputStream(dir.resolve(stem + ".zip"), StandardOpenOption.CREATE_NEW))) {
            for (var files = in.entries(); files.hasMoreElements();) {
                ZipEntry original = files.nextElement();
                String name = original.getName();
                byte[] bytes;
                try (var stream = in.getInputStream(original)) { bytes = stream.readAllBytes(); }
                if (name.equals(MANIFEST)) {
                    for (int offset : new int[]{4222,4278,4416,4688,4778})
                        replace(bytes, offset, ORIGINAL.getBytes(UTF_16LE), ID.getBytes(UTF_16LE));
                    if (code == 5) replace(bytes, 8080, new byte[]{3,0,0,0}, new byte[]{5,0,0,0});
                } else if (name.equals(RES)) {
                    replace(bytes, candidate ? 77177 : 76915, "ezPos D01 Lab".getBytes(UTF_8), "ezPos D64 Lab".getBytes(UTF_8));
                    replace(bytes, candidate ? 483032 : 482772, ORIGINAL.getBytes(UTF_16LE), ID.getBytes(UTF_16LE));
                }
                if (name.equals(MANIFEST) || name.equals(RES))
                    expected.put(name, hash(new ByteArrayInputStream(bytes)));
                ZipEntry dest = new ZipEntry(name);
                dest.setTime(original.getTime());
                dest.setMethod(original.getMethod());
                if (dest.getMethod() == ZipEntry.STORED) {
                    var crc = new CRC32();
                    crc.update(bytes);
                    dest.setCrc(crc.getValue());
                    dest.setSize(bytes.length);
                }
                out.putNextEntry(dest);
                out.write(bytes);
                out.closeEntry();
            }
        }
        run(null, "zipalign", "-P", "16", "4", stem + ".zip", stem + ".apk");
        return expected;
    }

    static void inspect(Path src, String file, int code, Map<String,String> expected) throws Exception {
        Path apk = dir.resolve(file);
        require(contents(apk, null).equals(expected), "Changed APK payload");
        String xml = manifest(src).replace(ORIGINAL, ID)
            .replace(ID + ".MainActivity", ORIGINAL + ".MainActivity")
            .replace(ID + ".MainApplication", ORIGINAL + ".MainApplication");
        if (code == 5) xml = xml.replace("versionCode(0x0101021b)=3", "versionCode(0x0101021b)=5");
        require(xml.equals(manifest(apk)) && xml.contains("extractNativeLibs(0x010104ea)=false"),
            "Unexpected handset manifest");
        var reader = new ProcessBuilder(sdk.resolve("aapt.exe").toString(), "dump", "badging", file)
            .directory(dir.toFile()).redirectErrorStream(true).start();
        String info = new String(reader.getInputStream().readAllBytes(), UTF_8);
        require(reader.waitFor() == 0 && info.startsWith("package: name='" + ID + "' versionCode='" + code
            + "' versionName='0.10.0'") && info.contains("application-label:'ezPos D64 Lab'")
            && info.contains("launchable-activity: name='" + ORIGINAL + ".MainActivity'")
            && info.lines().anyMatch("native-code: 'arm64-v8a'"::equals) && !info.contains("application-debuggable"),
            "Unexpected app metadata");
        run(null, "zipalign", "-c", "-P", "16", "4", file);
    }

    public static void main(String[] args) throws Exception {
        require(args.length == 4, "Expected SDK build tools, new external folder, D04 code 3 and D06.2 code 4 unsigned APKs");
        sdk = Path.of(args[0]).toRealPath();
        var dest = Path.of(args[1]).toAbsolutePath();
        require(!dest.getParent().toRealPath().startsWith(Path.of("").toRealPath()), "Use a private external folder");
        dir = Files.createDirectory(dest).toRealPath();
        var old = Files.copy(Path.of(args[2]), dir.resolve("old.apk"));
        var fresh = Files.copy(Path.of(args[3]), dir.resolve("new.apk"));
        require(sha(old).equals(V3) && sha(fresh).equals(V4), "Unexpected input APK");
        var expected = List.of(build(old, 3), build(fresh, 4), build(old, 5));
        var rollback = new TreeMap<>(expected.get(2));
        rollback.put(MANIFEST, expected.get(0).get(MANIFEST));
        require(rollback.equals(expected.get(0)), "Rollback must restore every non-manifest entry");
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        String pass = HEX.formatHex(random);
        var key = dir.resolve(UUID.randomUUID() + ".p12");
        var result = new StringBuilder("D06.4 LAB ONLY. No publication or automatic updates.\n");
        try {
            run(pass, "keytool", "-genkeypair", "-keystore", key.toString(), "-storetype", "PKCS12",
                "-storepass:env", PASS, "-alias", "d64", "-keyalg", "RSA", "-keysize", "3072",
                "-sigalg", "SHA256withRSA", "-validity", "7", "-dname", "CN=ezPos D64 LAB ONLY");
            run(pass, "keytool", "-exportcert", "-keystore", key.toString(), "-storepass:env", PASS,
                "-alias", "d64", "-file", "lab.cer");
            String pin = sha(dir.resolve("lab.cer"));
            result.append("lab.cer ").append(pin).append("\n");
            for (int code = 3; code <= 5; code++) {
                String file = "d64-" + code + ".apk";
                run(pass, "apksigner", "sign", "--ks", key.toString(), "--ks-pass", "env:" + PASS,
                    "--ks-key-alias", "d64", "--v1-signing-enabled", "false", "--v2-signing-enabled", "true",
                    "--v3-signing-enabled", "true", "--v4-signing-enabled", "false", "--out", file,
                    "stage" + code + ".apk");
                apkSigner(file, pin);
                inspect(code == 4 ? fresh : old, file, code, expected.get(code - 3));
                result.append(file).append(" ").append(sha(dir.resolve(file))).append("\n");
            }
        } finally {
            Files.deleteIfExists(key);
        }
        Files.writeString(dir.resolve("verified.txt"), result, StandardOpenOption.CREATE_NEW);
        System.out.print(result);
    }
}
