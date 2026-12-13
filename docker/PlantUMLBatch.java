// SPDX-License-Identifier: GPL-3.0-or-later
import java.io.*;
import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.FutureTask;

/** One candidate per JVM. Only the protocol and platform classes are shared by diagrams. */
final class PlantUMLBatch {
    private static String[] evaluate(DiagramBatch.Item item) throws Exception {
        URL[] urls = { PlantUMLBatch.class.getProtectionDomain().getCodeSource().getLocation(),
            Path.of("/tmp/plantuml-renderer.jar").toUri().toURL() };
        // Isolate the complete model, including static theme, skin and preprocessor state.
        // Never delegate model lookups to the application loader. Drop thread locals on exit.
        try (var model = new URLClassLoader(urls, ClassLoader.getPlatformClassLoader())) {
            var task = new FutureTask<>(() -> (String[]) model.loadClass("PlantUMLElements")
                .getMethod("batchItem", byte[].class).invoke(null, item.source().getBytes(StandardCharsets.UTF_8)));
            Thread thread = Thread.ofPlatform().inheritInheritableThreadLocals(false).unstarted(task);
            thread.setContextClassLoader(model);
            thread.start();
            thread.join();
            return task.get();
        }
    }

    static String analyze(DiagramBatch.Input batch) throws Exception {
        var records = new ByteArrayOutputStream();
        var data = new DataOutputStream(records);
        int processed = 0, maxIndex = 0;
        long max = -1;
        String error = null;
        for (var item : batch.items()) {
            String[] summary = evaluate(item);
            if (!batch.parser().equals(summary[0]) || !item.sourceHash().equals(summary[1]))
                throw new IOException();
            String status = summary[2];
            if (status.equals("counted")) {
                long count = Long.parseLong(summary[3]);
                if (count < 0) throw new IOException();
                if (count > max) { max = count; maxIndex = item.index(); }
                if (count > 1000) status = "exceeded";
            } else if (!status.equals("invalid") && !status.equals("unsupported")) throw new IOException();

            // Coverage is earned only after classification, thread termination and loader close.
            data.writeInt(item.index());
            data.writeInt(item.length());
            data.write(HexFormat.of().parseHex(item.sourceHash()));
            processed++;
            if (!status.equals("counted")) {
                error = "{\"index\":" + item.index() + ",\"sourceHash\":\"" + item.sourceHash()
                    + "\",\"status\":\"" + status + "\"," + summary[4] + "}";
                break;
            }
        }
        var sha = MessageDigest.getInstance("SHA-256");
        try (var out = new DataOutputStream(new java.security.DigestOutputStream(OutputStream.nullOutputStream(), sha))) {
            byte[] domain = "multica/document-source-batch/v1/coverage".getBytes(StandardCharsets.UTF_8);
            out.writeInt(domain.length);
            out.write(domain);
            out.write(HexFormat.of().parseHex(batch.subsetHash()));
            out.writeInt(processed);
            records.writeTo(out);
        }
        return "{\"protocol\":\"" + DiagramBatch.PROTOCOL + "\",\"contract\":\"" + DiagramBatch.CONTRACT
            + "\",\"parser\":\"" + batch.parser() + "\",\"candidateHash\":\"" + batch.candidateHash()
            + "\",\"batchHash\":\"" + batch.batchHash() + "\",\"subsetHash\":\"" + batch.subsetHash()
            + "\",\"totalItems\":" + batch.totalItems() + ",\"assignedItems\":" + batch.items().size()
            + ",\"processedItems\":" + processed + ",\"coverageHash\":\"" + HexFormat.of().formatHex(sha.digest())
            + "\"," + (error == null ? "\"status\":\"complete\",\"maxCount\":" + max + ",\"maxIndex\":" + maxIndex
                : "\"status\":\"rejected\",\"firstError\":" + error) + "}";
    }

    public static void main(String[] args) {
        try {
            if (!"SANDBOX".equals(System.getProperty("PLANTUML_SECURITY_PROFILE"))) throw new IOException();
            DiagramBatch.Input batch;
            try (var input = new DataInputStream(System.in)) {
                List<String> headers = new ArrayList<>();
                for (int i = 0; i < 2 * (DiagramBatch.FIELDS.size() + 1); i++) headers.add(input.readUTF());
                batch = DiagramBatch.decode(input.readNBytes(DiagramBatch.MAX_INPUT + 1), headers, "plantuml");
            } catch (IOException malformed) {
                System.exit(2);
                return;
            }
            byte[] output = analyze(batch).getBytes(StandardCharsets.UTF_8);
            if (output.length > 4096) throw new IOException();
            System.out.write(output);
            System.out.flush();
        } catch (Throwable failure) {
            // Never expose parser diagnostics, author strings or a partial result.
            System.exit(1);
        }
    }
}
