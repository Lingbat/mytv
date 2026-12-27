import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.*;
import java.io.*;

// Synthetic capability probe. Never load a user archive or call a remote service.
class SpiderProbe {
    static String classify(byte[] fixture) throws IOException {
        boolean classes = false, dex = false, nativeLib = false;
        try (var z = new ZipInputStream(new ByteArrayInputStream(fixture))) {
            for (ZipEntry e; (e = z.getNextEntry()) != null;) {
                String name = e.getName();
                classes |= name.endsWith(".class");
                dex |= name.matches("classes[0-9]*\\.dex");
                nativeLib |= name.endsWith(".so");
            }
        }
        return (classes ? dex ? "mixed" : "class" : dex ? "dex" : "unknown")
            + (nativeLib ? "+native" : "");
    }
    static void check(String expected, String... entries) throws IOException {
        var bytes = new ByteArrayOutputStream();
        try (var zip = new ZipOutputStream(bytes)) {
            for (String name : entries) zip.putNextEntry(new ZipEntry(name));
        }
        if (!expected.equals(classify(bytes.toByteArray()))) throw new AssertionError(expected);
    }
    // Minimal method-shape check only. No Android emulation or CatVod binary ABI claim.
    static class Demo {
        void init(String config) {}
        String searchContent(String key, boolean quick) { return "sample".equals(key) ? "item" : ""; }
        String detailContent(List<String> ids) { return ids.contains("item") ? "episode" : ""; }
        String playerContent(String flag, String id, List<String> flags) {
            return "episode".equals(id) ? "fixture:synthetic" : "";
        }
    }
    public static void main(String[] args) throws Exception {
        check("class", "demo/Sample.class");
        check("dex", "classes.dex");
        check("mixed", "classes2.dex", "demo/Sample.class");
        check("dex+native", "classes.dex", "lib/arm64-v8a/demo.so");
        check("unknown", "META-INF/MANIFEST.MF");
        var pool = Executors.newFixedThreadPool(2);
        try {
            var tasks = new java.util.ArrayList<java.util.concurrent.Future<String>>();
            for (int i = 0; i < 100; i++) tasks.add(pool.submit(() -> {
                var s = new Demo();
                s.init("");
                var id = s.searchContent("sample", false);
                var episode = s.detailContent(List.of(id));
                return s.playerContent("demo", episode, List.of());
            }));
            for (var task : tasks)
                if (!"fixture:synthetic".equals(task.get(2, TimeUnit.SECONDS))) throw new AssertionError();
        } finally { pool.shutdownNow(); }
        System.out.println("5 archive layouts, 100 synthetic calls across 2 threads passed");
    }
}
