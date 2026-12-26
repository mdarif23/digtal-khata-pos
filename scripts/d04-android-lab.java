// javac -d <external-classes> scripts/d02-android-lab.java scripts/d04-android-lab.java
// java -cp <external-classes> D04Android <build-tools> <fresh-lab-folder> <D01-v1.apk> <D01-v2.apk> [--emulator]
// ARM64 fixtures only. This never contacts a device, installs software or publishes files.
import java.io.*;
import java.nio.file.*;
import java.security.SecureRandom;
import java.util.*;
import java.util.zip.*;

class D04Android extends AndroidLab {
    static final String FIRST = "10620717FBCA5F3809CE8C1925387378DBD356AD83618236ADA2041880EAFC5F";
    static final String MANIFEST = "AndroidManifest.xml";
    static final String FIRST_MANIFEST = "5F71C60E122ED3BF492710BDB50D80BD1778FFDA607B114D5204E775E621636A";

    // A forward-versioned rollback fixture, not a source rebuild. The pinned first
    // binary XML has android:versionCode as the first integer attribute of <manifest>.
    static final String SECOND_MANIFEST = "8211E8ACE20D85ABFE2A49762FCC573C19AC457DA071665FED79AD280408FCCC";
    static boolean emulator;
    static String assemble(int code) throws Exception {
        String changed = null;
        String stem = "fixture" + code;
        try (var in = new ZipFile(dir.resolve(code == 2 ? "second.apk" : "first.apk").toFile());
             var out = new ZipOutputStream(Files.newOutputStream(dir.resolve(stem + ".zip"), StandardOpenOption.CREATE_NEW))) {
            for (var items = in.entries(); items.hasMoreElements();) {
                var entry = items.nextElement();
                var dest = new ZipEntry(entry.getName());
                dest.setTime(entry.getTime());
                dest.setMethod(entry.getMethod());
                byte[] data;
                try (var stream = in.getInputStream(entry)) { data = stream.readAllBytes(); }
                if (entry.getName().equals(MANIFEST)) {
                    require(hash(new ByteArrayInputStream(data)).equals(code == 2 ? SECOND_MANIFEST : FIRST_MANIFEST)
                        && data[8080] == (code == 2 ? 2 : 1), "Unexpected D01 XML");
                    data[8080] = (byte)code;
                    if (emulator) {
                        // Only for these two exact pinned binary manifests. Extract ARM libraries
                        // on translated x86_64 and isolate the app ID, permission and providers.
                        Arrays.fill(data, 9776, 9780, (byte)0xff);
                        for (int suffix : new int[]{4272, 4328, 4466, 4738, 4828}) {
                            require(data[suffix] == '1', "Unexpected package suffix");
                            data[suffix] = '4';
                        }
                    }
                    changed = hash(new ByteArrayInputStream(data));
                }
                if (entry.getMethod() == ZipEntry.STORED) {
                    var crc = new CRC32();
                    crc.update(data);
                    dest.setCrc(crc.getValue());
                    dest.setSize(data.length);
                }
                out.putNextEntry(dest);
                out.write(data);
                out.closeEntry();
            }
        }
        require(changed != null, "Missing manifest");
        run(null, "zipalign", "-P", "16", "4", stem + ".zip", stem + ".apk");
        return changed;
    }

    static void checkMetadata(String file, int code) throws Exception {
        var reader = new ProcessBuilder(sdk.resolve("aapt.exe").toString(), "dump", "badging", file)
            .directory(dir.toFile()).redirectErrorStream(true).start();
        var info = new String(reader.getInputStream().readAllBytes());
        String id = emulator ? "com.ezpos.mobile.pilot.d04" : "com.ezpos.mobile.pilot.d01";
        require(reader.waitFor() == 0 && info.startsWith("package: name='" + id + "' versionCode='"
            + code + "' versionName='0.10.0'") && info.lines().anyMatch("native-code: 'arm64-v8a'"::equals)
            && !info.contains("application-debuggable"), "Unexpected package " + file);
        run(null, "zipalign", "-c", "-P", "16", "4", file);
    }

    public static void main(String[] args) throws Exception {
        emulator = args.length == 5 && args[4].equals("--emulator");
        require(args.length == 4 || emulator, "Expected SDK tools, new folder and D01 builds 1 and 2 [--emulator]");
        sdk = Path.of(args[0]).toRealPath();
        var dest = Path.of(args[1]).toAbsolutePath();
        require(!dest.getParent().toRealPath().startsWith(Path.of("").toRealPath()), "Use an external lab folder");
        dir = Files.createDirectory(dest).toRealPath();
        var first = Files.copy(Path.of(args[2]), dir.resolve("first.apk"));
        var second = Files.copy(Path.of(args[3]), dir.resolve("second.apk"));
        require(sha(first).equals(FIRST) && sha(second).equals(APK), "Unreviewed D01 APKs");
        var previous = contents(first, null);
        var newer = contents(second, null);
        var restored = new TreeMap<>(previous);
        if (emulator) {
            previous.put(MANIFEST, assemble(1));
            newer.put(MANIFEST, assemble(2));
        }
        restored.put(MANIFEST, assemble(3));
        var expected = List.of(previous, newer, restored);
        var inputs = List.of(emulator ? "fixture1.apk" : "first.apk", emulator ? "fixture2.apk" : "second.apk", "fixture3.apk");
        for (int i = 0; i < 3; i++) {
            checkMetadata(inputs.get(i), i + 1);
            require(contents(dir.resolve(inputs.get(i)), null).equals(expected.get(i)), "Input mismatch");
        }
        var key = dir.resolve(UUID.randomUUID() + ".p12");
        var secret = new byte[32];
        new SecureRandom().nextBytes(secret);
        String pass = HEX.formatHex(secret);
        var report = new StringBuilder("D04 LAB ONLY. One disposable signer. No publication.\n");
        try {
            run(pass, "keytool", "-genkeypair", "-keystore", key.toString(), "-storetype", "PKCS12",
                "-storepass:env", PASS, "-alias", "d04", "-keyalg", "RSA", "-keysize", "3072",
                "-sigalg", "SHA256withRSA", "-validity", "2", "-dname", "CN=ezPos D04 LAB ONLY");
            run(pass, "keytool", "-exportcert", "-keystore", key.toString(), "-storepass:env", PASS,
                "-alias", "d04", "-file", "lab.cer");
            var pin = sha(dir.resolve("lab.cer"));
            report.append("lab.cer ").append(pin).append("\n");
            for (int i = 0; i < 3; i++) {
                String file = "v" + (i + 1) + ".apk";
                run(pass, "apksigner", "sign", "--ks", key.toString(), "--ks-pass", "env:" + PASS,
                    "--ks-key-alias", "d04", "--v1-signing-enabled", "false", "--v2-signing-enabled", "true",
                    "--v3-signing-enabled", "true", "--v4-signing-enabled", "false", "--out", file, inputs.get(i));
                apkSigner(file, pin);
                checkMetadata(file, i + 1);
                require(contents(dir.resolve(file), null).equals(expected.get(i)), "Unexpected payload " + file);
                report.append(file).append(" ").append(sha(dir.resolve(file))).append("\n");
            }
        } finally {
            Files.deleteIfExists(key);
        }
        Files.writeString(dir.resolve("sha256.txt"), report, StandardOpenOption.CREATE_NEW);
        System.out.print(report);
    }
}
