import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.*;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.concurrent.*;
import java.util.jar.JarFile;

/** Private, single-slot renderer. Each request owns a bounded Java/Graphviz process group. */
class PlantUMLRenderer {
    static final int MAX_SOURCE = 2 * 1024 * 1024;
    static final int MAX_IMAGE = 8 * 1024 * 1024;
    static final Semaphore slot = new Semaphore(1);
    record Result(int status, byte[] body, String contentType) {}
    static Result failure(int status, String message) {
        return new Result(status, message.getBytes(StandardCharsets.UTF_8), "text/plain; charset=utf-8");
    }

    public static void main(String[] args) throws Exception {
        Path library = Path.of("/tmp/plantuml-renderer.jar");
        try (JarFile war = new JarFile("/plantuml.war")) {
            var entries = war.stream().filter(e -> e.getName().matches("WEB-INF/lib/plantuml-[0-9.]+\\.jar")).toList();
            if (entries.size() != 1) throw new IOException("Expected one pinned PlantUML library");
            try (InputStream input = war.getInputStream(entries.get(0))) {
                Files.copy(input, library, StandardCopyOption.REPLACE_EXISTING);
            }
        }
        HttpServer server = HttpServer.create(new InetSocketAddress(8080), 16);
        server.createContext("/png", exchange -> render(exchange, library));
        server.createContext("/health", exchange -> respond(exchange, failure(200, "ready")));
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
    }

    static void render(HttpExchange exchange, Path library) throws IOException {
        if (!exchange.getRequestURI().getPath().equals("/png") || !exchange.getRequestMethod().equals("POST")) {
            respond(exchange, failure(404, "not found"));
            return;
        }
        if (!slot.tryAcquire()) {
            exchange.getResponseHeaders().set("Retry-After", "2");
            respond(exchange, failure(503, "renderer busy"));
            return;
        }
        Result result;
        try {
            byte[] source = exchange.getRequestBody().readNBytes(MAX_SOURCE + 1);
            result = source.length > MAX_SOURCE ? failure(413, "source too large")
                : source.length == 0 ? failure(400, "empty source") : compute(source, library);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            result = failure(503, "renderer interrupted");
        } catch (IOException failure) {
            // Source, subprocess stderr and credentials never enter logs.
            result = failure(502, "render failed");
        } finally {
            // compute has reaped its process group before capacity is released.
            slot.release();
        }
        respond(exchange, result);
    }

    static Result compute(byte[] source, Path library) throws IOException, InterruptedException {
        // GNU timeout owns a process group, including Graphviz, independently
        // of the HTTP client's lifetime. The API deadline is one second longer.
        Process process = new ProcessBuilder("/usr/bin/timeout", "--signal=KILL", "9s",
            "/opt/java/openjdk/bin/java", "-Xmx256m", "-Djava.awt.headless=true",
            "-DPLANTUML_SECURITY_PROFILE=SANDBOX", "-jar", library.toString(),
            "-pipe", "-tpng", "-charset", "UTF-8")
            .redirectError(ProcessBuilder.Redirect.DISCARD).start();
        try {
            try (OutputStream input = process.getOutputStream()) { input.write(source); }
            byte[] image = process.getInputStream().readNBytes(MAX_IMAGE + 1);
            if (image.length > MAX_IMAGE) return failure(413, "image too large");
            int code = process.waitFor();
            if (code == 137 || code == 124) return failure(504, "render deadline exceeded");
            if (code != 0) return failure(400, "invalid source");
            if (image.length < 8 || image[0] != (byte)0x89 || image[1] != 'P' || image[2] != 'N' || image[3] != 'G')
                return failure(502, "invalid renderer output");
            return new Result(200, image, "image/png");
        } finally {
            // Reap descendants even after an early JVM exit or output limit.
            try {
                new ProcessBuilder("/bin/kill", "-KILL", "--", "-" + process.pid())
                    .redirectOutput(ProcessBuilder.Redirect.DISCARD)
                    .redirectError(ProcessBuilder.Redirect.DISCARD).start().waitFor();
                process.waitFor();
            } finally { process.getInputStream().close(); }
        }
    }

    static void respond(HttpExchange exchange, Result result) throws IOException {
        try {
            exchange.getResponseHeaders().set("Content-Type", result.contentType());
            exchange.sendResponseHeaders(result.status(), result.body().length);
            exchange.getResponseBody().write(result.body());
        } finally { exchange.close(); }
    }
}
