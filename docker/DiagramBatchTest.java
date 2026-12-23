import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

class DiagramBatchTest {
    static int checks;
    static void check(boolean value) { checks++; if (!value) throw new AssertionError("batch codec assertion"); }
    static void reject(byte[] bytes, List<String> headers, String language) throws Exception {
        try { DiagramBatch.decode(bytes, headers, language); throw new AssertionError("accepted invalid batch"); }
        catch (IOException expected) { check(expected.getMessage().equals("batch_protocol")); }
    }
    public static void main(String[] args) throws Exception {
        for (String language : List.of("mermaid", "plantuml")) {
            Path root = Path.of(args[0], language);
            byte[] bytes = Files.readAllBytes(root.resolve("frames.bin"));
            List<String> headers = Files.readAllLines(root.resolve("headers.txt"));
            var input = DiagramBatch.decode(bytes, headers, language);
            check(input.totalItems() == 4);
            for (var item : input.items()) {
                check(Arrays.equals(item.source().getBytes(StandardCharsets.UTF_8), Files.readAllBytes(root.resolve(item.index() + ".bin"))));
                check(item.length() == item.source().getBytes(StandardCharsets.UTF_8).length);
            }
            if (language.equals("mermaid")) {
                check(input.items().size() == 3);
                check(input.items().get(0).source().charAt(0) == '\uFEFF');
                check(input.items().get(0).sourceHash().equals(input.items().get(1).sourceHash()));
                check(input.items().get(2).source().equals(""));
            }
            try { input.items().clear(); throw new AssertionError("mutable input"); }
            catch (UnsupportedOperationException expected) { checks++; }
            byte[] original = bytes.clone();
            Arrays.fill(bytes, (byte) 0);
            check(!input.items().get(0).source().equals(""));
            bytes = original;
            for (int n : new int[]{0, 1, 7, bytes.length - 1}) reject(Arrays.copyOf(bytes, n), headers, language);
            reject(Arrays.copyOf(bytes, bytes.length + 1), headers, language);
            reject(new byte[2097153], headers, language);
            for (int index : new int[]{0, 5, -1}) {
                byte[] changed = bytes.clone(); ByteBuffer.wrap(changed).putInt(index); reject(changed, headers, language);
            }
            byte[] changed = bytes.clone(); ByteBuffer.wrap(changed).putInt(4, -1); reject(changed, headers, language);
            changed = bytes.clone(); changed[8] = (byte) 0xff; reject(changed, headers, language);
            changed = bytes.clone(); changed[9] ^= 1; reject(changed, headers, language);
            var duplicate = new ArrayList<>(headers); duplicate.addAll(List.of("x-multica-parser", input.parser())); reject(bytes, duplicate, language);
            duplicate = new ArrayList<>(headers); duplicate.addAll(List.of("content-type", "application/octet-stream")); reject(bytes, duplicate, language);
            duplicate = new ArrayList<>(headers); duplicate.addAll(List.of("x-multica-extra", "unknown")); reject(bytes, duplicate, language);
            reject(bytes, headers.subList(0, headers.size() - 2), language);
            reject(bytes, headers, "unknown");
            reject(bytes, headers, language.equals("mermaid") ? "plantuml" : "mermaid");
            for (String key : List.of("total-items", "assigned-items")) for (String value : List.of("0", "01", "4.0", "262145", "4294967296")) {
                var h = new ArrayList<>(headers); h.set(h.indexOf("X-Multica-" + key) + 1, value); reject(bytes, h, language);
            }
            for (String key : List.of("protocol", "contract", "parser", "candidate-hash", "batch-hash", "subset-hash")) {
                var h = new ArrayList<>(headers); h.set(h.indexOf("X-Multica-" + key) + 1, "old"); reject(bytes, h, language);
            }
            var h = new ArrayList<>(headers); h.set(h.indexOf("X-Multica-subset-hash") + 1, "0".repeat(64)); reject(bytes, h, language);
        }
        System.out.println("Passed " + checks + " Java batch codec assertions");
    }
}
