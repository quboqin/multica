import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** Input binding only; decoding frames is not evidence of model execution. */
final class DiagramBatch {
    static final String PROTOCOL = "document-source-batch-v1";
    static final String CONTRACT = "diagram-elements-v1";
    static final String MERMAID = "mermaid@11.14.0";
    static final String PLANTUML = "plantuml@1.2026.10+semantic-model.32";
    static final int MAX_INPUT = 2097152;
    static final List<String> FIELDS = List.of("protocol", "contract", "parser", "candidate-hash",
        "batch-hash", "subset-hash", "total-items", "assigned-items");

    record Item(int index, int length, String source, String sourceHash) {}
    record Input(String parser, String candidateHash, String batchHash, String subsetHash,
                 int totalItems, List<Item> items) {
        Input { items = List.copyOf(items); }
    }

    private static IOException invalid() { return new IOException("batch_protocol"); }
    private static int count(String value) throws IOException {
        if (!value.matches("[1-9][0-9]{0,5}")) throw invalid();
        int result = Integer.parseInt(value);
        if (result > MAX_INPUT / 8) throw invalid();
        return result;
    }
    private static byte[] sha(byte[] bytes) throws IOException {
        try { return MessageDigest.getInstance("SHA-256").digest(bytes); }
        catch (java.security.NoSuchAlgorithmException unavailable) { throw invalid(); }
    }
    private static void string(DataOutputStream out, String value) throws IOException {
        byte[] bytes = value.getBytes(StandardCharsets.UTF_8);
        out.writeInt(bytes.length);
        out.write(bytes);
    }

    // Keep the raw list: a normalized header map can hide duplicate fields.
    static Input decode(byte[] bytes, List<String> rawHeaders, String language) throws IOException {
        if (bytes == null || bytes.length > MAX_INPUT || rawHeaders == null || rawHeaders.size() % 2 != 0
            || !("mermaid".equals(language) || "plantuml".equals(language))) throw invalid();
        String parser = language.equals("mermaid") ? MERMAID : PLANTUML;
        int tag = language.equals("mermaid") ? 1 : 2;
        Map<String, String> headers = new LinkedHashMap<>();
        boolean contentType = false;
        long headerBytes = 0;
        for (int i = 0; i < rawHeaders.size(); i += 2) {
            String name = rawHeaders.get(i), value = rawHeaders.get(i + 1);
            if (name == null || value == null) throw invalid();
            String key = name.toLowerCase(Locale.ROOT);
            if (key.equals("content-type")) {
                if (contentType || !value.equals("application/octet-stream")) throw invalid();
                contentType = true;
            }
            if (!key.startsWith("x-multica-")) continue;
            headerBytes += name.getBytes(StandardCharsets.UTF_8).length + value.getBytes(StandardCharsets.UTF_8).length + 4L;
            String field = key.substring(10);
            if (headerBytes > 2048 || !FIELDS.contains(field) || headers.putIfAbsent(field, value) != null) throw invalid();
        }
        if (!contentType || headers.size() != FIELDS.size() || !PROTOCOL.equals(headers.get("protocol"))
            || !CONTRACT.equals(headers.get("contract")) || !parser.equals(headers.get("parser"))) throw invalid();
        for (String key : List.of("candidate-hash", "batch-hash", "subset-hash"))
            if (!headers.get(key).matches("[0-9a-f]{64}")) throw invalid();
        int total = count(headers.get("total-items")), assigned = count(headers.get("assigned-items"));
        if (assigned > total || assigned > bytes.length / 8) throw invalid();
        ByteArrayOutputStream binding = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(binding);
        string(out, "multica/document-source-batch/v1/subset");
        out.write(HexFormat.of().parseHex(headers.get("batch-hash")));
        out.writeByte(tag);
        out.writeInt(assigned);
        ByteBuffer frames = ByteBuffer.wrap(bytes);
        List<Item> items = new ArrayList<>(assigned);
        int previous = 0;
        for (int i = 0; i < assigned; i++) {
            if (frames.remaining() < 8) throw invalid();
            long index = Integer.toUnsignedLong(frames.getInt()), length = Integer.toUnsignedLong(frames.getInt());
            if (index <= previous || index > total || length > frames.remaining()) throw invalid();
            byte[] sourceBytes = new byte[(int) length];
            frames.get(sourceBytes);
            String source;
            try {
                source = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(sourceBytes)).toString();
            } catch (java.nio.charset.CharacterCodingException malformed) { throw invalid(); }
            byte[] digest = sha(sourceBytes);
            out.writeInt((int) index);
            out.writeInt((int) length);
            out.write(digest);
            items.add(new Item((int) index, (int) length, source, HexFormat.of().formatHex(digest)));
            previous = (int) index;
        }
        if (frames.hasRemaining() || !HexFormat.of().formatHex(sha(binding.toByteArray())).equals(headers.get("subset-hash"))) throw invalid();
        return new Input(parser, headers.get("candidate-hash"), headers.get("batch-hash"), headers.get("subset-hash"), total, items);
    }
}
