import java.nio.charset.StandardCharsets;
import java.util.concurrent.*;

// Fixed synthetic cases only. No archive loading, reflection, network or external code.
class SpiderContract {
    static String run(String request) throws Exception {
        return switch (request) {
            case "{\"op\":\"list\"}" -> "{\"ok\":true,\"data\":{\"items\":[{\"id\":\"item-1\",\"title\":\"Sample\"}]}}";
            case "{\"op\":\"detail\",\"id\":\"item-1\"}" -> "{\"ok\":true,\"data\":{\"id\":\"item-1\",\"title\":\"Sample\",\"episodes\":[{\"id\":\"episode-1\",\"title\":\"Episode 1\"},{\"id\":\"episode-2\",\"title\":\"Episode 2\"}]}}";
            case "{\"op\":\"play\",\"id\":\"episode-1\"}" -> "{\"ok\":true,\"data\":{\"itemId\":\"item-1\",\"episodeId\":\"episode-1\",\"lines\":[{\"id\":\"line-1\",\"title\":\"Primary\",\"target\":\"fixture:synthetic\"},{\"id\":\"line-2\",\"title\":\"Backup\",\"target\":\"fixture:backup\"}]}}";
            case "{\"op\":\"timeout\"}" -> { Thread.sleep(10_000); yield ""; }
            default -> "{\"ok\":false,\"error\":{\"code\":\"invalid_request\"}}";
        };
    }
    public static void main(String[] args) throws Exception {
        String input = new String(System.in.readNBytes(256), StandardCharsets.UTF_8).replaceFirst("\\r?\\n\\z", "");
        ExecutorService pool = Executors.newSingleThreadExecutor();
        Future<String> task = pool.submit(() -> run(input));
        try {
            System.out.println(task.get(200, TimeUnit.MILLISECONDS));
        } catch (TimeoutException e) {
            task.cancel(true);
            System.out.println("{\"ok\":false,\"error\":{\"code\":\"timeout\"}}");
        } finally { pool.shutdownNow(); }
    }
}
