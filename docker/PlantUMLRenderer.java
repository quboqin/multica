import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.*;
import java.net.InetSocketAddress;
import java.nio.channels.SocketChannel;
import java.util.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.concurrent.*;
import java.util.jar.JarFile;

/** Private, single-slot renderer. Each request owns a bounded Java/Graphviz process group. */
class PlantUMLRenderer {
    static final int MAX_SOURCE = 2 * 1024 * 1024;
    static final Path MODEL = Path.of("/opt/multica/plantuml-model/classes");
    static final int MAX_ANALYSIS = 8 * 1024;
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
        server.createContext("/png", exchange -> render(exchange, library, false));
        if (Files.isRegularFile(MODEL.resolve("PlantUMLElements.class")))
            server.createContext("/analyze", exchange -> render(exchange, library, true));
        server.createContext("/health", exchange -> respond(exchange, failure(200, "ready")));
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
    }

    static void render(HttpExchange exchange, Path library, boolean analysis) throws IOException {
        boolean batch = analysis && exchange.getRequestURI().getPath().equals("/analyze-batch");
        if ((!batch && !exchange.getRequestURI().getPath().equals(analysis ? "/analyze" : "/png")) || !exchange.getRequestMethod().equals("POST")) {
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
            if (batch) {
                exchange.getResponseHeaders().set("Connection", "close");
                result = batch(exchange, library);
            } else {
                byte[] source = exchange.getRequestBody().readNBytes(MAX_SOURCE + 1);
                result = source.length > MAX_SOURCE ? failure(413, "source too large")
                    : source.length == 0 ? failure(400, "empty source") : compute(source, library, analysis, null, null, 0);
            }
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

    // HttpExchange exposes no peer-close signal once the framed body is consumed.
    // Only the pinned HTTP supervisor opens this JDK package, never the parser JVM.
    static SocketChannel peer(HttpExchange exchange) throws IOException {
        Object value = exchange;
        try {
            for (String name : List.of("impl", "connection", "chan")) {
                var field = value.getClass().getDeclaredField(name);
                if (!field.trySetAccessible()) throw new IOException();
                value = field.get(value);
            }
            if (value instanceof SocketChannel socket && socket.isBlocking()) return socket;
        } catch (ReflectiveOperationException | RuntimeException unavailable) {
            throw new IOException();
        }
        throw new IOException();
    }

    static Result batch(HttpExchange exchange, Path library) throws IOException, InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(9);
        SocketChannel channel = peer(exchange);
        List<String> headers = new ArrayList<>();
        for (var header : exchange.getRequestHeaders().entrySet()) {
            String name = header.getKey().toLowerCase(Locale.ROOT);
            if (!name.startsWith("x-multica-") && !name.equals("content-type")) continue;
            if (name.length() > 64 || header.getValue().size() != 1 || header.getValue().getFirst().length() > 128)
                return failure(400, "invalid batch headers");
            headers.add(name);
            headers.add(header.getValue().getFirst());
        }
        if (headers.size() != 18) return failure(400, "invalid batch headers");
        Thread timer = Thread.startVirtualThread(() -> {
            try {
                TimeUnit.NANOSECONDS.sleep(deadline - System.nanoTime());
                channel.shutdownInput();
            } catch (InterruptedException | IOException done) { }
        });
        byte[] bytes;
        try {
            bytes = exchange.getRequestBody().readNBytes(MAX_SOURCE + 1);
        } finally {
            timer.interrupt();
            timer.join();
        }
        if (bytes.length > MAX_SOURCE) return failure(413, "source too large");
        return compute(bytes, library, true, channel, headers, deadline);
    }

    static void killGroup(Process process) throws IOException {
        new ProcessBuilder("/bin/kill", "-KILL", "--", "-" + process.pid())
            .redirectOutput(ProcessBuilder.Redirect.DISCARD)
            .redirectError(ProcessBuilder.Redirect.DISCARD).start().onExit().join();
    }

    static Result compute(byte[] source, Path library, boolean analysis, SocketChannel channel,
                          List<String> headers, long deadline) throws IOException, InterruptedException {
        boolean batch = channel != null;
        long remaining = deadline - System.nanoTime();
        if (batch && remaining <= 0) return failure(504, "render deadline exceeded");
        String duration = batch ? String.format(Locale.ROOT, "%.9fs", remaining / 1e9) : "9s";
        // GNU timeout owns a process group, including Graphviz, independently
        // of the HTTP client's lifetime. The API deadline is one second longer.
        java.util.List<String> command = new java.util.ArrayList<>(java.util.List.of(
            "/usr/bin/timeout", "--signal=KILL", duration, "/opt/java/openjdk/bin/java",
            "-Xmx256m", "-Djava.awt.headless=true", "-DPLANTUML_SECURITY_PROFILE=SANDBOX"));
        if (analysis) command.addAll(java.util.List.of("-cp", MODEL + ":" + library, batch ? "PlantUMLBatch" : "PlantUMLElements"));
        else command.addAll(java.util.List.of("-jar", library.toString(), "-pipe", "-tpng", "-charset", "UTF-8"));
        ProcessBuilder builder = new ProcessBuilder(command).redirectError(ProcessBuilder.Redirect.DISCARD);
        builder.environment().clear();
        builder.environment().put("PATH", "/usr/bin:/bin");
        builder.environment().put("LANG", "C.UTF-8");
        Process process = builder.start();
        Thread monitor = null;
        try {
            if (batch) monitor = Thread.startVirtualThread(() -> {
                // Batch connections are never reused. EOF or pipelined input cancels the job.
                try { channel.read(java.nio.ByteBuffer.allocate(1)); }
                catch (IOException disconnected) { }
                if (process.isAlive()) {
                    try { killGroup(process); }
                    catch (IOException unavailable) { process.destroyForcibly(); }
                }
            });
            try (var input = new DataOutputStream(process.getOutputStream())) {
                if (batch) for (String value : headers) input.writeUTF(value);
                input.write(source);
            }
            int limit = batch ? 4096 : analysis ? MAX_ANALYSIS : MAX_IMAGE;
            byte[] image = process.getInputStream().readNBytes(limit + 1);
            if (image.length > limit) return failure(analysis ? 502 : 413, "output too large");
            int code = process.waitFor();
            if (code == 137 || code == 124) return failure(504, "render deadline exceeded");
            if (batch && code == 2) return failure(400, "invalid batch");
            if (code != 0) return failure(analysis ? 503 : 400, analysis ? "analysis unavailable" : "invalid source");
            if (analysis) {
                if (image.length < 2 || image[0] != '{') return failure(502, "invalid analysis output");
                return new Result(200, image, "application/json");
            }
            if (image.length < 8 || image[0] != (byte)0x89 || image[1] != 'P' || image[2] != 'N' || image[3] != 'G')
                return failure(502, "invalid renderer output");
            return new Result(200, image, "image/png");
        } finally {
            // Reap descendants even after an early JVM exit or output limit.
            try {
                try { killGroup(process); }
                finally { process.onExit().join(); }
                if (monitor != null) {
                    channel.shutdownInput();
                    monitor.join();
                }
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
